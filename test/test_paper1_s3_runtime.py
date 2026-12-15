"""S3 profile/checkpoint/driver boundaries; disposable offline fixtures only."""
import copy
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/paper1'))
sys.path.insert(0, str(ROOT / 'test'))
import preparation_policy as s2
import preparation_policy_s3 as s3
import reader_profile as reader
import deepseek_native_relay as relay
import native_driver as native

FIXTURES = runpy.run_path(str(ROOT / 'test/test_paper1_s2_orchestration.py'))
API = FIXTURES['API']


class Controller(FIXTURES['Controller']):
    def confirm_preparation(self, scope_id, checkpoint_path):
        receipt = super().confirm_preparation(scope_id, checkpoint_path)
        return {**receipt, 'preparation_revision': s3.REVISION,
                'workspace_io_policy': s3.WORKSPACE_IO_POLICY}


class Backend(FIXTURES['Backend']):
    def __init__(self, clock):
        super().__init__(clock)
        self.method_contexts = []

    def fork_parent(self, context, **kwargs):
        self.method_contexts.append(copy.deepcopy(context))
        return super().fork_parent(context, **kwargs)


class S3RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.clock = FIXTURES['Clock']()
        self.controller = Controller(self.clock)
        self.backend = Backend(self.clock)
        fixture = FIXTURES['FIXTURE']
        relocation = API['create_relocation_receipt'](fixture['PLAN'], fixture['PACKAGES'], fixture['AUTH'])
        row = relocation['tasks'][0]
        self.task = {key: row[key] for key in ('task_id', 'project_id', 'public_path', 'public_sha256', 'taskpack_public_sha256')}
        self.task.update(original_request_sha256=fixture['sha'](fixture['PACKAGES'][0] / 'public/request.txt'),
                         shared_reader_config_sha256='1' * 64)

    def prepare(self, **kwargs):
        options = {'preparation_revision': s3.REVISION, 'workspace_io_policy': s3.WORKSPACE_IO_POLICY,
                   'timeout_seconds': 1200, 'execution_mode': 'contract_test'}
        options.update(kwargs)
        with patch.object(API['time'], 'monotonic', self.clock):
            return API['prepare_block'](self.task, 1, self.backend, self.controller,
                                        self.root / 'block', **options)

    def test_s3_seals_io_and_revision_then_reuses_one_parent_for_acd(self):
        self.assertEqual(self.prepare()['status'], 'completed')
        cp_path = self.root / 'block/checkpoint.json'
        checkpoint = API['load_checkpoint'](cp_path)
        self.assertEqual(checkpoint['preparation_scope_id'], s3.native_scope_id(self.task, 1))
        self.assertNotEqual(checkpoint['preparation_scope_id'], s2.native_scope_id(self.task, 1))
        self.assertEqual(checkpoint['workspace_io_policy'], s3.WORKSPACE_IO_POLICY)
        self.assertEqual(checkpoint['task'], self.task)
        self.assertNotIn('workspace_io_policy', self.task)
        for phase, start, deadline, context in self.backend.calls:
            self.assertEqual(context['preparation_revision'], s3.REVISION)
            self.assertEqual(context['workspace_io_policy'], s3.WORKSPACE_IO_POLICY)
            self.assertEqual(deadline - start, s3.PHASE_LIMITS[phase]['wall_seconds'])
        for arm in ('A', 'C', 'D'):
            run_id = 'p1-method-' + API['digest']({'task': self.task, 'replicate': 1, 'arm': arm})[:24]
            outcome = API['run_unit'](cp_path, arm, run_id, self.root / run_id,
                self.backend, self.controller, execution_mode='contract_test')
            self.assertEqual(outcome['status'], 'completed')
        self.assertEqual(len(self.backend.method_contexts), 3)
        self.assertEqual({c['workspace_io_policy'] for c in self.backend.method_contexts}, {s3.WORKSPACE_IO_POLICY})
        self.assertEqual({c['preparation_scope_id'] for c in self.backend.method_contexts}, {checkpoint['preparation_scope_id']})
        self.assertEqual(len({row[0] for row in self.backend.forks}), 1)
        self.assertFalse(any(c['arm'] == 'B' for c in self.backend.method_contexts))

    def test_s3_requires_explicit_io_before_outputs_or_admission(self):
        for value in (None, 'legacy', s3.WORKSPACE_IO_POLICY + '-changed'):
            with self.subTest(policy=value), self.assertRaisesRegex(ValueError, 'workspace_io_policy'):
                self.prepare(workspace_io_policy=value)
        self.assertEqual(self.controller.scopes, [])
        self.assertFalse((self.root / 'block').exists())

    def test_s2_and_default_cannot_silently_take_s3_schema(self):
        for revision in (None, s2.REVISION):
            with self.subTest(revision=revision), self.assertRaisesRegex(ValueError, 'workspace_io_policy'):
                self.prepare(preparation_revision=revision)
        self.assertFalse((self.root / 'block').exists())

    def test_s3_other_blocks_rejected_before_output_or_admission(self):
        for task, replicate in ((self.task, 2), ({**self.task, 'task_id': 'w-102', 'project_id': 'psf/requests'}, 1)):
            with self.subTest(task=task['task_id'], replicate=replicate), self.assertRaises(ValueError):
                API['prepare_block'](task, replicate, self.backend, self.controller, self.root / 'block',
                    timeout_seconds=1200, execution_mode='contract_test', preparation_revision=s3.REVISION,
                    workspace_io_policy=s3.WORKSPACE_IO_POLICY)
        self.assertFalse((self.root / 'block').exists())
        self.assertEqual(self.controller.scopes, [])

    def test_s3_checkpoint_io_tampering_remains_invalid_after_resealing(self):
        self.assertEqual(self.prepare()['status'], 'completed')
        path = self.root / 'block/checkpoint.json'
        value = json.loads(path.read_text())
        value['workspace_io_policy'] = 'legacy'
        value['sealed_checkpoint_sha256'] = API['digest']({k: v for k, v in value.items() if k != 'sealed_checkpoint_sha256'})
        path.write_text(json.dumps(value))
        with self.assertRaisesRegex(ValueError, 'preparation_binding'):
            API['load_checkpoint'](path)

    def test_s3_confirmation_and_outcome_must_keep_io_binding(self):
        self.assertEqual(self.prepare()['status'], 'completed')
        for name in ('preparation-confirmation.json', 'preparation-outcome.json'):
            path = self.root / 'block' / name
            original = path.read_bytes()
            value = json.loads(original)
            value.pop('workspace_io_policy')
            path.write_text(json.dumps(value))
            with self.subTest(sidecar=name), self.assertRaisesRegex(ValueError, 'preparation_'):
                API['load_checkpoint'](self.root / 'block/checkpoint.json')
            path.write_bytes(original)


class S3ProfileAndDriverTests(unittest.TestCase):
    def scope_fixture(self):
        common = reader.load_profile()
        task = {'task_id': 'w-101', 'project_id': 'pallets/flask', 'public_path': '/offline-fixture/public',
                'public_sha256': 'a' * 64, 'taskpack_public_sha256': 'b' * 64,
                'original_request_sha256': 'c' * 64, 'shared_reader_config_sha256': API['digest'](common)}
        required = native._required_scopes(task, 1, API['digest'](common), arms=('A', 'C', 'D'),
                                           preparation_profile=s3.native_profile(common))
        specs = {name: {**copy.deepcopy(binding),
                       'upper_bound_cny': '4.00' if binding['kind'] == 'native' else '3.20',
                       'billing_basis': {'kind': 'priced_upper_bound', 'evidence': {'fixture_only': True}},
                       'max_http_dispatches': 20 if binding['kind'] == 'native' else 8}
                 for name, binding in required.items()}
        return task, required, specs

    def test_exact_s3_profile_is_separate_and_common_and_s2_bytes_unchanged(self):
        originals = {p: p.read_bytes() for p in (reader.PROFILE, reader.PREPARATION_PROFILE)}
        common = reader.load_profile()
        profile = s3.native_profile(common)
        self.assertEqual(reader.load_preparation_profile(reader.PREPARATION_S3_PROFILE), profile)
        self.assertEqual(relay.validate_profile(profile), profile)
        self.assertEqual(reader.load_preparation_profile(), s2.native_profile(common))
        for path, raw in originals.items():
            self.assertEqual(path.read_bytes(), raw)

    def test_relays_and_readers_reject_unbound_or_expanded_s3_profiles(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'profile.json'
            for change in (lambda p: p.pop('workspace_io_policy'),
                           lambda p: p.update(workspace_io_policy='legacy'),
                           lambda p: p.update(max_http_dispatches=21),
                           lambda p: p.update(preparation_revision=['p1-native-preparation-s3'])):
                value = s3.native_profile(reader.load_profile()); change(value)
                path.write_text(json.dumps(value))
                with self.subTest(profile=value), self.assertRaises(ValueError):
                    reader.load_preparation_profile(path)
                with self.subTest(relay_profile=value), self.assertRaises(ValueError):
                    relay.validate_profile(value)

    def test_s3_scope_mapping_preserves_original_method_identities(self):
        common = reader.load_profile()
        task = {'task_id': 'w-101', 'project_id': 'pallets/flask', 'public_path': '/offline-fixture/public',
                'public_sha256': 'a' * 64, 'taskpack_public_sha256': 'b' * 64,
                'original_request_sha256': 'c' * 64, 'shared_reader_config_sha256': API['digest'](common)}
        old = native._required_scopes(task, 1, API['digest'](common), arms=('A', 'C', 'D'))
        new = native._required_scopes(task, 1, API['digest'](common), arms=('A', 'C', 'D'),
            preparation_profile=s3.native_profile(common))
        for key, value in old.items():
            if value['kind'] == 'method':
                self.assertEqual(new[key], value)
        self.assertIn(s3.native_scope_id(task, 1), new)
        self.assertNotIn(s2.native_scope_id(task, 1), new)

    def test_s3_static_preflight_defers_method_reservations_until_parent_exists(self):
        task, required, specs = self.scope_fixture()
        controller = Mock()
        def reserve(**kwargs):
            self.assertEqual(kwargs['kind'], 'native', 'Method admission must wait for the sealed parent')
            self.assertIs(kwargs['run'], False)
        controller.ledger.reserve.side_effect = reserve
        with patch.object(native.controller_api, 'CanonicalPairedController', return_value=controller):
            result = native._check_scopes(specs, required, task, 1,
                {'remaining_cash_capacity': '80.20', 'attempts': {}})
        self.assertTrue(result['method_admission_deferred_until_confirmed_parent'])
        self.assertFalse(result['reservation_performed'])
        self.assertEqual(result['selected_total_upper_bound_cny'], '13.60')
        controller.ledger.reserve.assert_called_once()
        self.assertEqual(controller.ledger._public_binding.call_count, 3)

    def test_s3_static_preflight_rejects_used_units_and_larger_method_allowances(self):
        for mutation in ('used-unit', 'cash-increase'):
            task, required, specs = self.scope_fixture()
            controller = Mock()
            status = {'remaining_cash_capacity': '80.20', 'attempts': {}}
            if mutation == 'used-unit':
                status['attempts']['old-id'] = {'kind': 'method', 'unit_key': 'w-101:A:1'}
            else:
                name = next(k for k, v in specs.items() if v['unit'] == 'w-101:A:1')
                specs[name]['upper_bound_cny'] = '3.21'
            with self.subTest(mutation=mutation), patch.object(native.controller_api,
                    'CanonicalPairedController', return_value=controller), self.assertRaises(ValueError):
                native._check_scopes(specs, required, task, 1, status)
            controller.ledger.reserve.assert_not_called()

    def test_selected_driver_passes_io_and_profile_through_one_backend_lifetime(self):
        fixture = runpy.run_path(str(ROOT / 'test/test_paper1_development_driver.py'))
        case = fixture['DevelopmentExecutionTests'](); case.setUp()
        try:
            path = case.root / 's3-profile.json'
            case.context.update(preparation_profile_path=path, preparation_revision=s3.REVISION,
                                workspace_io_policy=s3.WORKSPACE_IO_POLICY)
            case.boundaries()
            observed = case.mod.run_selected(run=True, preparation_profile_path=path,
                                             workspace_io_policy=s3.WORKSPACE_IO_POLICY)
            self.assertTrue(observed['selected_execution_complete'])
            self.assertEqual(case.make_backend.call_args.kwargs['workspace_io_policy'], s3.WORKSPACE_IO_POLICY)
            self.assertEqual(case.make_backend.call_args.kwargs['preparation_profile'], path)
            self.assertEqual(case.prepare.call_args.kwargs['workspace_io_policy'], s3.WORKSPACE_IO_POLICY)
            self.assertEqual(case.prepare.call_args.kwargs['preparation_revision'], s3.REVISION)
            self.assertEqual([c[0] for c in case.calls], ['prepare', 'A', 'C', 'D'])
            self.assertTrue(all(c[1] is case.backend for c in case.calls))
            self.assertEqual(set(observed['execution']['arms']), set('ABCD'))
            self.assertEqual(observed['execution']['arms']['B']['score_status'], 'not_scored')
        finally:
            case.doCleanups()

    def test_preflight_requires_s3_io_and_never_creates_state(self):
        fixture = runpy.run_path(str(ROOT / 'test/test_paper1_development_driver.py'))
        case = fixture['DevelopmentPreflightTests'](); case.setUp()
        try:
            for io in (None, 'legacy'):
                with patch.object(case.mod.native, '_device'):
                    result = case.inspect(order=('A', 'C', 'D'), development_selection=('A', 'C', 'D'),
                        preparation_profile_path=reader.PREPARATION_S3_PROFILE, workspace_io_policy=io)
                self.assertFalse(result['dispatch_ready'])
                self.assertIn('preparation_workspace_io_policy_mismatch', result['blockers'])
            self.assertFalse((case.root / 'new-state').exists())
            self.assertFalse((case.root / 'new-output').exists())
            self.assertFalse(case.fixture.ledger.state_dir.exists())
        finally:
            case.doCleanups()

    def test_s3_incomplete_method_stops_later_arms_without_quality_gating(self):
        fixture = runpy.run_path(str(ROOT / 'test/test_paper1_development_driver.py'))
        for protocol_status, expected_arms in (('capture_incomplete', ['A']), ('completed', ['A', 'C', 'D'])):
            case = fixture['DevelopmentExecutionTests'](); case.setUp()
            try:
                case.context.update(preparation_profile_path=case.root / 's3.json',
                    preparation_revision=s3.REVISION, workspace_io_policy=s3.WORKSPACE_IO_POLICY)
                def unit(*args, **kwargs):
                    result = case.completed_unit(*args, **kwargs)
                    return {**result, 'status': protocol_status, 'task_success': False}
                case.boundaries(unit=unit)
                observed = case.mod.run_selected(run=True, preparation_profile_path=case.root / 's3.json',
                    workspace_io_policy=s3.WORKSPACE_IO_POLICY)
                self.assertEqual([call.args[1] for call in case.unit.call_args_list], expected_arms)
                if protocol_status != 'completed':
                    self.assertEqual(observed['execution']['arms']['C']['status'], 'not_dispatched_previous_method_incomplete')
                    self.assertEqual(observed['execution']['arms']['D']['status'], 'not_dispatched_previous_method_incomplete')
                self.assertEqual(set(observed['execution']['arms']), set('ABCD'))
            finally:
                case.doCleanups()


if __name__ == '__main__':
    unittest.main()
