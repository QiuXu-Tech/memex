"""One-block S3 orchestration: real files, no model or canonical-ledger writes."""
from contextlib import ExitStack, nullcontext
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / 'scripts/paper1/run_native_supplement3.py'


class S3WrapperTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(PATH.is_file(), 'S3 needs its own gated one-block entry')
        spec = importlib.util.spec_from_file_location('s3_wrapper_fixture', PATH)
        self.m = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.m)
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); self.runtime = self.root / 'runtime'; self.runtime.mkdir()
        self.run_root = self.root / 'new-run'
        self.settings = self.root / 'settings.json'; self.settings.write_text('{}\n')
        self.specs = self.root / 'specs.json'; self.specs.write_text('{}\n')
        self.grant = self.runtime / self.m.policy.SUPPLEMENT_RELATIVE
        self.grant.parent.mkdir(parents=True)
        binding = {'task_id': 'w-101', 'project_id': 'pallets/flask', 'replicate': 1,
                   'public_sha256': 'a'*64, 'taskpack_public_sha256': 'b'*64}
        binding['scope_id'] = self.m.policy.native_scope_id(binding, 1)
        self.value = {'grants': [binding], 'approval': {'user_quote': '同意 P1-S3'},
            'execution_authorized': True, 'workspace_io_policy': 'bounded-pages-exact-text-v1'}
        self.grant.write_text(json.dumps(self.value)+'\n')
        self.profile_path = self.runtime / self.m.policy.PROFILE_RELATIVE
        self.profile_path.parent.mkdir(parents=True)
        self.profile = self.m.policy.native_profile(self.m.native.reader.load_profile())
        self.profile_path.write_text(json.dumps(self.profile)+'\n')
        self.kwargs = dict(runtime_root=self.runtime, settings_path=self.settings,
            settings_sha256=self.sha(self.settings), scope_specs_path=self.specs,
            scope_specs_sha256=self.sha(self.specs), grant_sha256=self.sha(self.grant), run_root=self.run_root)
        self.ledger_root = self.runtime / 'fixture-ledger'; self.ledger_root.mkdir()
        self.ledger_bytes = b'{"at_unix_ns":1795968000000000001,"keep":"raw bytes"}\n'
        (self.ledger_root/'events.jsonl').write_bytes(self.ledger_bytes)
        (self.ledger_root/'HEAD.json').write_text('{"seq":96,"sha256":"fixture"}\n')
        self.status = {'native_supplement3_active': True, 'native_supplement3_sha256': self.sha(self.grant),
            'native_supplement3_attempts_reserved': 0, 'native_supplement3_attempts_remaining': 1,
            'native_supplement3_available_grants': [binding], 'method_units_reserved': 0,
            'method_units_remaining': 16, 'budget_breach_observed': False,
            'journal_events': 96, 'journal_head_sha256': 'c'*64,
            'committed_cash_upper_bound': '19.80', 'remaining_cash_capacity': '80.20',
            'actual_added_cash_total': None}
        self.ledger = mock.Mock(state_dir=self.ledger_root, journal=self.ledger_root/'events.jsonl',
            head_path=self.ledger_root/'HEAD.json')
        self.ledger.status.side_effect = lambda: dict(self.status)
        self.ledger._lock = mock.Mock(side_effect=lambda **kwargs: nullcontext())
        self.ledger.activate_native_supplement3.return_value = {
            'activation_would_fit': True, 'activation_performed': False, 'status': dict(self.status)}
        self.dispatched = []
        self.prepared = True
        self.scope_blocked = False
        self.receipt_blocked = False
        self.omit_scope_blocked = False
        self.method_status = {'A': 'completed', 'C': 'completed', 'D': 'completed'}
        self.stack = ExitStack(); self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(self.m, 'ROOT', self.runtime))
        self.stack.enter_context(mock.patch.object(self.m, '_new_ledger', return_value=self.ledger))
        self.stack.enter_context(mock.patch.object(self.m.driver, 'run_selected', side_effect=self.fake_host_run))

    def sha(self, path):
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()

    def set_unapproved(self):
        self.value.update(approval=None, execution_authorized=False)
        self.grant.write_text(json.dumps(self.value)+'\n')
        self.kwargs['grant_sha256'] = self.sha(self.grant)
        self.status.update(native_supplement3_active=False, native_supplement3_sha256=None)

    def fake_host_run(self, *, run, **kwargs):
        # The external host is replaced; file export/classification are real.
        if kwargs.get('workspace_io_policy') != 'bounded-pages-exact-text-v1':
            raise AssertionError('S3 must bind the same revised tools for every arm')
        if Path(kwargs['preparation_profile_path']) != self.profile_path:
            raise AssertionError('S3 must not load the historical S2 profile')
        if not run:
            return {'dispatch_ready': True, 'blockers': []}
        self.dispatched.append((kwargs['task_id'], kwargs['replicate']))
        state = Path(kwargs['state_root']); state.mkdir()
        relays = []
        for name, profile in [('native-relay', self.profile),
                              ('relay', self.m.native.reader.load_profile())]:
            folder = state / name; folder.mkdir()
            observed = {'closed': True, 'records': [], 'config_sha256': self.m.native.paired.digest(profile),
                'scopes': {'fixture-scope': {'blocked': self.scope_blocked,
                    'usage_complete': True, 'block_reason': 'phase_reference_input_budget_exhausted'
                    if self.scope_blocked else None}}}
            (folder/'relay-state.json').write_text(json.dumps(observed)+'\n')
            (folder/'raw-evidence.jsonl').write_bytes(self.ledger_bytes)
            relay=SimpleNamespace(output=folder, profile=profile, records=[])
            if self.receipt_blocked:
                from test_paper1_s2_wrapper import SupplementWrapperTests
                # Reuse only the real-file audit fixture, with this wrapper's
                # S3 preparation profile; no controller or provider is invoked.
                fixture=SimpleNamespace(m=self.m.evidence,sha=self.sha)
                SupplementWrapperTests.retained_dispatch(fixture,relay,
                    receipt_decision='blocked',blocked=self.scope_blocked,
                    omit_scope_blocked=self.omit_scope_blocked)
            relays.append(relay)
        output = Path(kwargs['output']); (output/'block').mkdir(parents=True)
        preparation = {'status': 'completed' if self.prepared else 'capture_incomplete'}
        if self.prepared:
            preparation.update(checkpoint_sha256='d'*64, sealed_checkpoint_sha256='e'*64)
            confirmation = {**preparation, 'confirmed': True, 'scope_id': self.value['grants'][0]['scope_id']}
            for name in ('preparation-confirmation.json', 'preparation-outcome.json'):
                (output/'block'/name).write_text(json.dumps(confirmation)+'\n')
        result = {'backend_closed': True, 'execution': {'preparation': preparation,
            'arms': {arm: {'status': self.method_status[arm] if self.prepared else 'not_dispatched_preparation_incomplete'}
                     for arm in ('A', 'C', 'D')}}}
        result['execution']['arms']['B'] = {'status': 'not_dispatched_dependency_blocked',
            'attempt_created': False, 'scope_reserved': False, 'model_requests': 0}
        try:
            kwargs['on_backend_closed'](SimpleNamespace(state_root=state, all_relays=tuple(relays)))
        except Exception:
            result['artifact_error'] = 'backend_evidence_export_failed'
        return result

    def test_unapproved_candidate_is_readonly_and_run_sends_nothing(self):
        self.set_unapproved()
        checked = self.m.run_batch(**self.kwargs)
        ran = self.m.run_batch(run=True, **self.kwargs)
        self.assertFalse(checked['dispatch_ready'])
        self.assertFalse(checked['activation_ready'])
        self.assertIn('explicit_s3_approval_required', checked['blockers'])
        self.assertEqual(ran['status'], 'not_dispatched_preflight_blocked')
        self.assertFalse(self.run_root.exists()); self.assertEqual(self.dispatched, [])
        self.assertEqual((self.ledger_root/'events.jsonl').read_bytes(), self.ledger_bytes)

    def test_unapproved_candidate_cannot_activate(self):
        self.set_unapproved()
        with self.assertRaisesRegex(ValueError, 'explicit_s3_approval_required'):
            self.m.activate_batch(**self.kwargs)
        self.assertEqual((self.ledger_root/'events.jsonl').read_bytes(), self.ledger_bytes)
        self.assertFalse(self.run_root.exists())

    def test_default_check_has_no_dispatch_output_or_ledger_mutation(self):
        result = self.m.run_batch(**self.kwargs)
        self.assertTrue(result['dispatch_ready'])
        self.assertEqual(result['planned_units'], 4); self.assertEqual(result['selected_units'], 3)
        self.assertFalse(self.run_root.exists()); self.assertEqual(self.dispatched, [])
        self.assertEqual((self.ledger_root/'events.jsonl').read_bytes(), self.ledger_bytes)

    def test_single_block_success_keeps_raw_evidence_and_stops_after_one(self):
        result = self.m.run_batch(run=True, **self.kwargs)
        self.assertEqual(result['status'], 'selected_execution_completed')
        self.assertEqual(self.dispatched, [('w-101', 1)])
        self.assertEqual(len(result['blocks']), 1)
        self.assertEqual(result['remaining_blocks_not_dispatched'], 0)
        self.assertFalse(result['scientific_ready']); self.assertFalse(result['quality_scored'])
        raw = self.run_root/'evidence/w-101-r1/backend/native-relay/raw-evidence.jsonl'
        self.assertEqual(raw.read_bytes(), self.ledger_bytes)
        manifest = json.loads((self.run_root/'export-manifest.json').read_text())
        self.assertEqual(manifest['kind'], 'p1-s3-private-evidence-export')
        self.assertEqual({r['role'] for r in manifest['transports']}, {'native-preparation', 'method-reader'})
        self.assertIsNone(result['ledger']['actual_added_cash_total'])

    def test_failed_preparation_is_not_misclassified_as_export_failure(self):
        self.prepared = False; self.scope_blocked = True
        result = self.m.run_batch(run=True, **self.kwargs)
        block = result['blocks'][0]
        self.assertEqual(result['stop_reason'], 'preparation_incomplete')
        self.assertEqual(block['preparation_status'], 'capture_incomplete')
        self.assertEqual(block['evidence_export_status'], 'completed')
        self.assertTrue(block['provider_usage_complete']); self.assertTrue(block['relay_scope_blocked'])
        self.assertEqual(self.dispatched, [('w-101', 1)])

    def test_blocked_scope_is_not_success_even_with_a_complete_checkpoint(self):
        self.scope_blocked = True
        result = self.m.run_batch(run=True, **self.kwargs)
        self.assertEqual(result['status'], 'stopped')
        self.assertEqual(result['stop_reason'], 'relay_scope_blocked')
        self.assertEqual(result['blocks'][0]['transport_export_status'], 'completed')

    def test_blocked_receipt_with_false_scope_flag_keeps_usage_complete_but_stops(self):
        self.receipt_blocked = True
        result = self.m.run_batch(run=True, **self.kwargs)
        self.assertEqual(result['status'], 'stopped')
        self.assertEqual(result['stop_reason'], 'controller_completion_blocked')
        self.assertFalse(result['blocks'][0]['relay_scope_blocked'])
        self.assertTrue(result['blocks'][0]['completion_receipt_blocked'])
        self.assertTrue(result['blocks'][0]['provider_usage_complete'])
        self.assertFalse(result['blocks'][0]['protocol_complete'])
        self.assertEqual(result['blocks'][0]['transport_export_status'], 'completed')
        self.assertEqual(self.dispatched, [('w-101', 1)])
        self.assertIsNone(result['ledger']['actual_added_cash_total'])

    def test_missing_scope_block_flag_does_not_hide_controller_blocked_receipt(self):
        self.receipt_blocked = True; self.omit_scope_blocked = True
        result = self.m.run_batch(run=True, **self.kwargs)
        self.assertEqual(result['status'], 'stopped')
        self.assertEqual(result['stop_reason'], 'controller_completion_blocked')
        self.assertTrue(result['blocks'][0]['provider_usage_complete'])
        self.assertTrue(result['blocks'][0]['completion_receipt_blocked'])
        self.assertFalse(result['blocks'][0]['protocol_complete'])

    def test_last_method_protocol_failure_is_not_reported_as_selected_completion(self):
        self.method_status['D'] = 'model_invalid_output'
        result = self.m.run_batch(run=True, **self.kwargs)
        self.assertEqual(result['status'], 'stopped')
        self.assertEqual(result['stop_reason'], 'method_protocol_incomplete')
        self.assertFalse(result['blocks'][0]['protocol_complete'])
        self.assertEqual(result['blocks'][0]['evidence_export_status'], 'completed')

    def test_consumed_native_scope_is_never_replayed(self):
        self.status.update(native_supplement3_attempts_reserved=1, native_supplement3_attempts_remaining=0)
        with self.assertRaisesRegex(ValueError, 'fresh_complete_s3_grant_required'):
            self.m.run_batch(run=True, **self.kwargs)
        self.assertEqual(self.dispatched, []); self.assertFalse(self.run_root.exists())

    def test_old_s2_scope_id_is_rejected_before_dispatch(self):
        self.value['grants'][0]['scope_id'] = 'p1-native-s2-' + 'a'*24
        self.grant.write_text(json.dumps(self.value)+'\n'); self.kwargs['grant_sha256'] = self.sha(self.grant)
        with self.assertRaisesRegex(ValueError, 'exact_ordered_s3_grant_required'):
            self.m.run_batch(run=True, **self.kwargs)
        self.assertFalse(self.run_root.exists()); self.assertEqual(self.dispatched, [])

    def test_reviewed_input_change_is_rejected_before_dispatch(self):
        self.settings.write_text('{"changed":true}\n')
        with self.assertRaisesRegex(ValueError, 'reviewed_settings_changed'):
            self.m.run_batch(run=True, **self.kwargs)
        self.assertFalse(self.run_root.exists()); self.assertEqual(self.dispatched, [])

    def test_insufficient_whole_block_capacity_stops_without_any_reservation(self):
        self.status['remaining_cash_capacity'] = '13.59'
        result = self.m.run_batch(run=True, **self.kwargs)
        self.assertFalse(result['dispatch_ready'])
        self.assertIn('whole_s3_block_cash_envelope_does_not_fit', result['blockers'])
        self.assertFalse(self.run_root.exists()); self.assertEqual(self.dispatched, [])

    def test_existing_run_root_is_not_reused(self):
        self.run_root.mkdir(); marker = self.run_root/'do-not-touch'; marker.write_text('retained')
        with self.assertRaisesRegex(ValueError, 'fresh_s3_run_root_required'):
            self.m.run_batch(run=True, **self.kwargs)
        self.assertEqual(marker.read_text(), 'retained'); self.assertEqual(self.dispatched, [])


if __name__ == '__main__':
    unittest.main()
