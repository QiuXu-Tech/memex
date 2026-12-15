"""Offline S2 controller fixtures. These observations are never native research evidence."""
import copy
from pathlib import Path
import unittest
from unittest.mock import patch

import test_paper1_native_supplement2 as LEDGER
import test_paper1_runtime_controller as OLD

M, P = OLD.M, LEDGER.P


class S2ControllerTests(LEDGER.NativeSupplement2Tests):
    # Inherited ledger tests remain useful against the exact same fixture.
    spec = OLD.RuntimeControllerTests.spec
    intent = OLD.RuntimeControllerTests.intent
    provider = OLD.RuntimeControllerTests.provider
    envelope_spec = OLD.RuntimeControllerTests.envelope_spec

    def setUp(self):
        super().setUp()
        self.scope = self.s2['grants'][0]['scope_id']
        self.s2profile = P.digest(P.native_profile(M.DEEPSEEK_PROFILE))
        clock = patch.object(M, 'current_utc_date', return_value='2026-11-29')
        clock.start(); self.addCleanup(clock.stop)

    def s2_spec(self):
        value = self.envelope_spec(max_http_dispatches=20, upper_bound_cny='4.00')
        row = value['providers'][0]
        pricing = self.root / row['checked_upper_bound_evidence']['ref']
        facts = M.BATCH['read_json'](pricing); facts['checked_date'] = '2026-11-29'
        pricing.write_text(M.canonical(facts)+'\n')
        row['checked_upper_bound_evidence']['sha256'] = M.hashlib.sha256(pricing.read_bytes()).hexdigest()
        row.update(config_sha256=self.s2profile, scope_usage_envelope=P.scope_usage_envelope(M.relay_source_sha256()))
        return value

    def registration(self, controller, profile=None, name='s2-transport'):
        root = self.root / name; root.mkdir(mode=0o700)
        body = {'schema_version': 1, 'kind': 'p1-deepseek-relay-registration', 'transport_id': name,
            'audit_root': str(root), 'config_sha256': profile or self.s2profile,
            'relay_source_sha256': M.relay_source_sha256()}
        path = root / 'transport.json'; path.write_text(M.canonical(body)+'\n'); path.chmod(0o600)
        self.transport = {**body, 'evidence': {'path': str(path), 'sha256': M.hashlib.sha256(path.read_bytes()).hexdigest()}}
        return controller.register_transport(self.transport)

    def admitted_s2(self):
        self.activate2()
        controller = M.CanonicalPairedController({self.scope: self.s2_spec()}, repo_root=self.root, run=True)
        controller.admit_scope(self.intent(self.scope))
        controller.before_operation(self.intent(self.scope, 'capture_parent', ordinal=1))
        self.registration(controller)
        return controller

    def s2_provider(self, identifier='s2-http-1', **changes):
        return self.provider(identifier, config_sha256=self.s2profile,
            transport_id=self.transport['transport_id'], relay_source_sha256=M.relay_source_sha256(), **changes)

    def complete(self, controller, intent, usage=None, status='completed'):
        # Existing immutable relay record fixture is parameterized only by its
        # profile binding, not by changing the real original profile file.
        with patch.object(M, 'DEEPSEEK_PROFILE_SHA256', self.s2profile):
            return OLD.RuntimeControllerTests.complete_provider(self, controller, intent,
                usage=usage, status=status, scope=self.scope)

    def call(self, controller, identifier, component='prelude', usage=None, **changes):
        intent = self.s2_provider(identifier, component=component, **changes)
        controller.authorize_dispatch(intent, scope_id=self.scope)
        return self.complete(controller, intent, usage=usage)[0]

    def enter(self, controller, operation, ordinal):
        return controller.before_operation(self.intent(self.scope, operation, ordinal=ordinal))

    def test_s2_profile_is_native_only_and_historical_reader_bytes_are_unchanged(self):
        raw = (OLD.ROOT / 'scripts/paper1/deepseek-reader-profile.json').read_bytes()
        self.admitted_s2()
        value = self.s2_spec(); value.update(kind='method', unit='w-101:A:1')
        with self.assertRaisesRegex(M.ControllerError, 's2_native_profile_scope_mismatch'):
            M.CanonicalPairedController({'method': value}, repo_root=self.root, run=True)
        self.assertEqual((OLD.ROOT / 'scripts/paper1/deepseek-reader-profile.json').read_bytes(), raw)

    def test_unregistered_or_common_transport_cannot_dispatch_s2_profile(self):
        controller = self.admitted_s2()
        self.registration(controller, profile=M.DEEPSEEK_PROFILE_SHA256, name='common-transport')
        with self.assertRaisesRegex(M.ControllerError, 'transport_binding_mismatch'):
            controller.authorize_dispatch(self.s2_provider(), scope_id=self.scope)

    def test_phase_http_slots_cannot_be_borrowed_and_limit_denial_blocks_scope(self):
        controller = self.admitted_s2()
        for n in range(16):
            self.assertEqual(self.call(controller, f'prelude-{n}')['decision'], 'continue')
        with self.assertRaisesRegex(M.ControllerError, 's2_phase_dispatch_or_input_budget'):
            controller.authorize_dispatch(self.s2_provider('prelude-extra'), scope_id=self.scope)
        with self.assertRaisesRegex(M.ControllerError, 'usage_blocked'):
            self.enter(controller, 'prime_D', 2)

    def test_extraction_opens_preserve_two_provider_slots_and_cannot_reset_phase(self):
        controller = self.admitted_s2(); self.call(controller, 'capture')
        self.enter(controller, 'prime_D', 2)
        for n in range(6): controller.record_action(self.scope, 'public_tool_call', f'open-{n}')
        for n in range(2): self.call(controller, f'extract-{n}', 'extraction')
        with self.assertRaisesRegex(M.ControllerError, 's2_phase_tool_budget'):
            controller.record_action(self.scope, 'public_tool_call', 'open-extra')
        with self.assertRaisesRegex(M.ControllerError, 'usage_blocked'):
            self.enter(controller, 'prime_D', 3)

    def test_unused_http_slots_do_not_increase_prelude_tool_budget(self):
        controller = self.admitted_s2()
        for n in range(38): controller.record_action(self.scope, 'public_tool_call', f'tool-{n}')
        with self.assertRaisesRegex(M.ControllerError, 's2_phase_tool_budget'):
            controller.record_action(self.scope, 'public_tool_call', 'tool-extra')

    def test_known_actual_phase_overshoot_blocks_extraction_even_if_global_room_remains(self):
        controller = self.admitted_s2()
        out = self.call(controller, 'actual-overshoot', usage={
            'input_tokens': 262145, 'cached_input_tokens': 0, 'output_tokens': 1})
        self.assertEqual(out['decision'], 'blocked')
        with self.assertRaisesRegex(M.ControllerError, 'usage_blocked'): self.enter(controller, 'prime_D', 2)

    def test_phase_reference_input_and_remaining_output_are_independent(self):
        controller = self.admitted_s2()
        self.call(controller, 'reference-full', reference_input_tokens=262144,
            max_output_tokens=8192, usage={'input_tokens': 100, 'cached_input_tokens': 0, 'output_tokens': 8191})
        with self.assertRaisesRegex(M.ControllerError, 's2_phase_dispatch_or_input_budget'):
            controller.authorize_dispatch(self.s2_provider('reference-extra', reference_input_tokens=1, max_output_tokens=1), scope_id=self.scope)

    def test_phase_clock_starts_at_operation_before_any_http_and_cannot_reset(self):
        controller = self.admitted_s2()
        now = M.time.time_ns()
        with patch.object(M.time, 'time_ns', return_value=now + 901 * 10**9):
            with self.assertRaisesRegex(M.ControllerError, 's2_phase_deadline_exhausted'):
                controller.record_action(self.scope, 'public_tool_call', 'too-late')
        with self.assertRaisesRegex(M.ControllerError, 'usage_blocked'):
            controller.authorize_dispatch(self.s2_provider('restart-clock'), scope_id=self.scope)

    def test_completed_without_confirmation_cannot_admit_method(self):
        controller = self.admitted_s2()
        controller.finish_scope(self.intent(self.scope), {'status': 'completed', 'actual_added_cost_cny': None})
        method = self.envelope_spec('method', 'w-101:A:1')
        controller2 = M.CanonicalPairedController({'method': method}, repo_root=self.root, run=True)
        with self.assertRaisesRegex(M.ControllerError, 's2_confirmed_parent_required'):
            controller2.admit_scope(self.intent('method', kind='method', arm='A'))

    def test_three_real_phase_completions_required_before_sealing(self):
        controller = self.admitted_s2()
        with self.assertRaisesRegex(M.ControllerError, 's2_preparation_phase_sequence'):
            controller.begin_preparation_seal(self.scope)

    def prepared_fixture(self):
        controller = self.admitted_s2()
        for n, (operation, phase) in enumerate(P.OPERATION_PHASE.items()):
            if n: self.enter(controller, operation, n+1)
            self.call(controller, f'fixture-phase-{n}', phase)
        controller.begin_preparation_seal(self.scope)
        controller.finish_scope(self.intent(self.scope), {'status': 'completed', 'actual_added_cost_cny': None})
        unit = self.s2['grants'][0]
        checkpoint = {'task': {k: unit[k] for k in ('task_id', 'project_id', 'public_sha256', 'taskpack_public_sha256')},
            **{k: unit[k] for k in ('task_id', 'project_id', 'replicate', 'public_sha256')},
            'evidence_origin': 'native_host', 'shared_reader_config_sha256': M.digest(M.DEEPSEEK_PROFILE),
            'preparation_revision': P.REVISION, 'preparation_scope_id': self.scope,
            'checkpoint_sha256': 'd'*64, 'sealed_checkpoint_sha256': 'f'*64,
            'fixture_only': 'Mocked artifact validator; this is not native evidence or a usable checkpoint.'}
        path = self.root / 'fixture-checkpoint/checkpoint.json'; path.parent.mkdir()
        path.write_text(M.canonical(checkpoint)+'\n')
        return controller, checkpoint, path

    def publish_fixture(self, path, confirmation, *, success=True):
        (path.parent / 'preparation-confirmation.json').write_text(M.canonical(confirmation)+'\n')
        (path.parent / 'preparation-outcome.json').write_text(M.canonical({
            'scope_id': self.scope, 'confirmed': success, 'status': 'completed' if success else 'capture_incomplete',
            'checkpoint_sha256': confirmation['checkpoint_sha256'],
            'sealed_checkpoint_sha256': confirmation['sealed_checkpoint_sha256']})+'\n')

    def test_confirmation_binds_loaded_checkpoint_before_next_scope_or_method(self):
        controller, checkpoint, path = self.prepared_fixture()
        with patch.object(M, 'load_preparation_checkpoint', return_value=checkpoint) as loader:
            confirmation = controller.confirm_preparation(self.scope, path)
            self.assertTrue(confirmation['confirmed'])
            self.assertEqual(confirmation['checkpoint_sha256'], checkpoint['checkpoint_sha256'])
            status = self.ledger.status()
            self.assertIsNone(status['actual_added_cash_total'])
            self.assertTrue(status['attempts'][self.scope]['preparation_confirmation']['confirmed'])
            method = M.CanonicalPairedController({'method': self.envelope_spec('method', 'w-101:A:1')}, repo_root=self.root, run=True)
            with self.assertRaisesRegex(M.ControllerError, 'published_confirmation_required'):
                method.admit_scope(self.intent('method', kind='method', arm='A'))
            self.publish_fixture(path, confirmation)
            self.assertEqual(method.admit_scope(self.intent('method', kind='method', arm='A'))['decision'], 'allow')
            self.assertFalse(loader.call_args.kwargs['awaiting_confirmation'])

    def test_late_or_missing_root_outcome_does_not_open_followup_native_gate(self):
        controller, checkpoint, path = self.prepared_fixture()
        next_scope = self.s2['grants'][1]['scope_id']
        with patch.object(M, 'load_preparation_checkpoint', return_value=checkpoint):
            confirmation = controller.confirm_preparation(self.scope, path)
            self.publish_fixture(path, confirmation, success=False)
            next_controller = M.CanonicalPairedController({next_scope: self.s2_spec()}, repo_root=self.root, run=True)
            intent = self.intent(next_scope); intent['replicate'] = 2
            intent['intent_sha256'] = M.digest({k: v for k, v in intent.items() if k != 'intent_sha256'})
            with self.assertRaisesRegex(M.ControllerError, 'published_confirmation_required'):
                next_controller.admit_scope(intent)
            self.assertEqual(self.ledger.status()['native_supplement2_attempts_remaining'], 3)

    def test_artifact_validation_must_complete_within_seal_deadline(self):
        controller, checkpoint, path = self.prepared_fixture()
        now = M.time.time_ns()
        clock = patch.object(M.time, 'time_ns', return_value=now)
        with clock as current:
            def slow_validation(*args, **kwargs):
                current.return_value = now + 31*10**9
                return checkpoint
            with patch.object(M, 'load_preparation_checkpoint', side_effect=slow_validation):
                with self.assertRaisesRegex(M.ControllerError, 's2_phase_deadline_exhausted'):
                    controller.confirm_preparation(self.scope, path)
        self.assertNotIn('preparation_confirmation', self.ledger.status()['attempts'][self.scope])

    def test_fixture_origin_is_never_confirmed_as_native(self):
        controller, checkpoint, path = self.prepared_fixture()
        checkpoint['evidence_origin'] = 'contract_fixture'
        with patch.object(M, 'load_preparation_checkpoint', return_value=checkpoint):
            with self.assertRaisesRegex(M.ControllerError, 'checkpoint_binding_mismatch'):
                controller.confirm_preparation(self.scope, path)

    def test_test_execution_exhaustion_blocks_following_provider_phase(self):
        controller = self.admitted_s2()
        for n in range(6): controller.record_action(self.scope, 'test_execution', f'test-{n}')
        with self.assertRaisesRegex(M.ControllerError, 'operation_budget_exhausted'):
            controller.record_action(self.scope, 'test_execution', 'test-extra')
        with self.assertRaisesRegex(M.ControllerError, 'usage_blocked'):
            controller.authorize_dispatch(self.s2_provider('after-test-exhaustion'), scope_id=self.scope)


if __name__ == '__main__': unittest.main()
