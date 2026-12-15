"""Offline S3 controller authority/phase tests; fixtures are not research runs."""
import copy
from pathlib import Path
import unittest
from unittest.mock import patch

import test_paper1_native_supplement3 as LEDGER
import test_paper1_runtime_controller as OLD
import test_paper1_s2_controller as S2

M = OLD.M


class S3ControllerTests(LEDGER.NativeSupplement3Tests):
    spec = OLD.RuntimeControllerTests.spec
    intent = OLD.RuntimeControllerTests.intent
    provider = OLD.RuntimeControllerTests.provider
    envelope_spec = OLD.RuntimeControllerTests.envelope_spec
    registration = S2.S2ControllerTests.registration

    def setUp(self):
        super().setUp()
        self.scope = self.s3['grants'][0]['scope_id']
        self.s3profile = self.P.digest(self.P.native_profile(M.DEEPSEEK_PROFILE))
        # The shared registration fixture takes an arbitrary bound profile.
        self.s2profile = self.s3profile
        clock = patch.object(M, 'current_utc_date', return_value='2026-11-29')
        clock.start(); self.addCleanup(clock.stop)

    def s3_spec(self):
        value = self.envelope_spec(max_http_dispatches=20, upper_bound_cny='4.00')
        row = value['providers'][0]
        pricing = self.root / row['checked_upper_bound_evidence']['ref']
        facts = M.BATCH['read_json'](pricing); facts['checked_date'] = '2026-11-29'
        pricing.write_text(M.canonical(facts)+'\n')
        row['checked_upper_bound_evidence']['sha256'] = M.hashlib.sha256(pricing.read_bytes()).hexdigest()
        row.update(config_sha256=self.s3profile, scope_usage_envelope=self.P.scope_usage_envelope(M.relay_source_sha256()))
        return value

    def admitted3(self):
        self.approve_fixture(); self.activate3()
        controller = M.CanonicalPairedController({self.scope: self.s3_spec()}, repo_root=self.root, run=True)
        controller.admit_scope(self.intent(self.scope))
        controller.before_operation(self.intent(self.scope, 'capture_parent', ordinal=1))
        self.registration(controller, name='s3-transport')
        return controller

    def call3(self, controller, identifier, component='prelude', usage=None, **changes):
        intent = self.provider(identifier, config_sha256=self.s3profile, component=component,
            transport_id=self.transport['transport_id'], relay_source_sha256=M.relay_source_sha256(), **changes)
        controller.authorize_dispatch(intent, scope_id=self.scope)
        with patch.object(M, 'DEEPSEEK_PROFILE_SHA256', self.s3profile):
            return OLD.RuntimeControllerTests.complete_provider(self, controller, intent,
                usage=usage, scope=self.scope)[0]

    def prepared3(self):
        controller = self.admitted3()
        for ordinal, (operation, phase) in enumerate(self.P.OPERATION_PHASE.items()):
            if ordinal:
                controller.before_operation(self.intent(self.scope, operation, ordinal=ordinal+1))
            self.call3(controller, f'fixture-s3-{phase}', phase)
        controller.begin_preparation_seal(self.scope)
        controller.finish_scope(self.intent(self.scope), {'status': 'completed', 'actual_added_cost_cny': None})
        unit = self.s3['grants'][0]
        checkpoint = {'task': {k: unit[k] for k in ('task_id', 'project_id', 'public_sha256', 'taskpack_public_sha256')},
            **{k: unit[k] for k in ('task_id', 'project_id', 'replicate', 'public_sha256')},
            'evidence_origin': 'native_host', 'shared_reader_config_sha256': M.digest(M.DEEPSEEK_PROFILE),
            'preparation_revision': self.P.REVISION, 'preparation_scope_id': self.scope,
            'workspace_io_policy': self.P.WORKSPACE_IO_POLICY,
            'checkpoint_sha256': 'd'*64, 'sealed_checkpoint_sha256': 'f'*64,
            'fixture_only': 'Mocked artifact validator; not a usable native checkpoint.'}
        path = self.root / 'fixture-s3-checkpoint/checkpoint.json'; path.parent.mkdir()
        path.write_text(M.canonical(checkpoint)+'\n')
        return controller, checkpoint, path

    def publish3(self, path, confirmation):
        (path.parent / 'preparation-confirmation.json').write_text(M.canonical(confirmation)+'\n')
        (path.parent / 'preparation-outcome.json').write_text(M.canonical({
            'scope_id': self.scope, 'confirmed': True, 'status': 'completed',
            'preparation_revision': self.P.REVISION, 'workspace_io_policy': self.P.WORKSPACE_IO_POLICY,
            'checkpoint_sha256': confirmation['checkpoint_sha256'],
            'sealed_checkpoint_sha256': confirmation['sealed_checkpoint_sha256']})+'\n')

    def test_unapproved_controller_admission_creates_no_state(self):
        controller = M.CanonicalPairedController({self.scope: self.s3_spec()}, repo_root=self.root, run=True)
        before = self.ledger.journal.read_bytes()
        with self.assertRaises(ValueError): controller.admit_scope(self.intent(self.scope))
        self.assertFalse(controller.state.exists())
        self.assertEqual(self.ledger.journal.read_bytes(), before)

    def test_new_profile_cannot_bind_old_scope_or_method_or_common_profile(self):
        value = self.s3_spec()
        for name in (self.s2['grants'][0]['scope_id'], 'method'):
            with self.assertRaises(M.ControllerError):
                M.CanonicalPairedController({name: value}, repo_root=self.root, run=True)
        value['providers'][0]['config_sha256'] = M.S2_PROFILE_SHA256
        with self.assertRaises(M.ControllerError):
            M.CanonicalPairedController({self.scope: value}, repo_root=self.root, run=True)

    def test_new_seal_binds_new_parent_while_old_S2_is_still_historical(self):
        controller, checkpoint, path = self.prepared3()
        with patch.object(M, 'load_preparation_checkpoint', return_value=checkpoint):
            confirmation = controller.confirm_preparation(self.scope, path)
            self.assertEqual(confirmation['kind'], 'p1-s3-preparation-confirmation')
            self.assertEqual(confirmation['preparation_revision'], self.P.REVISION)
            self.assertEqual(confirmation['workspace_io_policy'], self.P.WORKSPACE_IO_POLICY)
            self.publish3(path, confirmation)
            method = M.CanonicalPairedController({'method-A': self.envelope_spec('method', 'w-101:A:1')},
                repo_root=self.root, run=True)
            self.assertEqual(method.admit_scope(self.intent('method-A', kind='method', arm='A'))['decision'], 'allow')
        self.assertEqual(self.ledger.status()['attempts'][self.s2['grants'][0]['scope_id']]['state'], 'capture_incomplete')
        self.assertTrue(self.ledger.journal.read_bytes().startswith(self.prior3))

    def test_wrong_sealed_parent_or_missing_io_policy_does_not_open_method(self):
        controller, checkpoint, path = self.prepared3()
        invalid = copy.deepcopy(checkpoint); invalid.pop('workspace_io_policy')
        path.write_text(M.canonical(invalid)+'\n')
        with patch.object(M, 'load_preparation_checkpoint', return_value=invalid):
            with self.assertRaisesRegex(M.ControllerError, 'checkpoint_binding'):
                controller.confirm_preparation(self.scope, path)
        path.write_text(M.canonical(checkpoint)+'\n')
        with patch.object(M, 'load_preparation_checkpoint', return_value=checkpoint):
            confirmation = controller.confirm_preparation(self.scope, path); self.publish3(path, confirmation)
            method = M.CanonicalPairedController({'method-A': self.envelope_spec('method', 'w-101:A:1')},
                repo_root=self.root, run=True)
            intent = self.intent('method-A', kind='method', arm='A'); intent['sealed_checkpoint_sha256'] = '9'*64
            intent['intent_sha256'] = M.digest({k:v for k,v in intent.items() if k != 'intent_sha256'})
            with self.assertRaisesRegex(M.ControllerError, 'confirmed_parent_required'): method.admit_scope(intent)

    def test_known_input_overshoot_is_blocked_and_not_a_cash_settlement(self):
        controller = self.admitted3()
        result = self.call3(controller, 'fixture-overshoot', usage={
            'input_tokens': 262145, 'cached_input_tokens': 0, 'output_tokens': 10})
        self.assertEqual(result['decision'], 'blocked')
        before = self.ledger.journal.read_bytes()
        with self.assertRaisesRegex(M.ControllerError, 'usage_blocked'):
            controller.before_operation(self.intent(self.scope, 'prime_D', ordinal=2))
        self.assertEqual(self.ledger.journal.read_bytes(), before)
        self.assertIsNone(self.ledger.status()['actual_added_cash_total'])
        self.assertEqual(self.ledger.status()['method_units_reserved'], 0)

    def test_http_consumes_public_count_and_nonprovider_tools_cannot_borrow_slots(self):
        controller = self.admitted3(); self.call3(controller, 'fixture-http')
        self.assertEqual(self.ledger.status()['attempts'][self.scope]['counters']['public_tool_call'], 1)
        for n in range(38): controller.record_action(self.scope, 'public_tool_call', f'fixture-tool-{n}')
        with self.assertRaisesRegex(M.ControllerError, 'phase_tool_budget'):
            controller.record_action(self.scope, 'public_tool_call', 'fixture-too-many')

    def test_completed_method_flag_cannot_hide_blocked_provider_usage_for_next_arm(self):
        controller, checkpoint, path = self.prepared3()
        with patch.object(M, 'load_preparation_checkpoint', return_value=checkpoint):
            confirmation = controller.confirm_preparation(self.scope, path); self.publish3(path, confirmation)
            methods = M.CanonicalPairedController({name: self.envelope_spec('method', unit) for name, unit in
                (('method-A', 'w-101:A:1'), ('method-C', 'w-101:C:1'))}, repo_root=self.root, run=True)
            intent_a = self.intent('method-A', kind='method', arm='A')
            methods.admit_scope(intent_a)
            methods.before_operation(self.intent('method-A', 'continue_reader', kind='method', arm='A', ordinal=1))
            self.registration(methods, profile=M.DEEPSEEK_PROFILE_SHA256, name='s3-common-transport')
            request = self.provider('fixture-method-failed', component='reader',
                config_sha256=M.DEEPSEEK_PROFILE_SHA256, checkpoint_sha256='d'*64,
                transport_id=self.transport['transport_id'], relay_source_sha256=M.relay_source_sha256())
            methods.authorize_dispatch(request, scope_id='method-A')
            receipt, _, _ = OLD.RuntimeControllerTests.complete_provider(self, methods, request,
                scope='method-A', usage=None, status='failed', terminal=None)
            self.assertEqual(receipt['decision'], 'blocked')
            # A caller's completed label cannot overwrite immutable failed usage.
            methods.finish_scope(intent_a, {'status': 'completed', 'actual_added_cost_cny': None})
            before = self.ledger.journal.read_bytes()
            with self.assertRaisesRegex(M.ControllerError, 's3_prior_method_usage_not_complete'):
                methods.admit_scope(self.intent('method-C', kind='method', arm='C'))
            self.assertEqual(self.ledger.journal.read_bytes(), before)
            self.assertEqual(self.ledger.status()['method_units_reserved'], 1)


if __name__ == '__main__': unittest.main()
