"""Offline S2 orchestration contracts; no model, account or research result."""
import copy
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = runpy.run_path(str(ROOT / 'test/test_paper1_paired_runtime.py'))
API = FIXTURE['API']
POLICY = runpy.run_path(str(ROOT / 'scripts/paper1/preparation_policy.py'))


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class Controller(FIXTURE['FixtureController']):
    def __init__(self, clock, *, reject_confirmation=False, slow_seal=False):
        super().__init__()
        self.clock = clock
        self.reject_confirmation = reject_confirmation
        self.slow_seal = slow_seal
        self.seal_started = []
        self.confirmed = []
        self.slow_confirmation = False

    def begin_preparation_seal(self, scope_id):
        self.seal_started.append((scope_id, self.clock.now))
        if self.slow_seal:
            self.clock.now += 31

    def confirm_preparation(self, scope_id, checkpoint_path):
        checkpoint = API['load_checkpoint'](checkpoint_path, _awaiting_controller_confirmation=True)
        if self.reject_confirmation:
            raise ValueError('fixture_confirmation_denied')
        self.confirmed.append((scope_id, checkpoint))
        if self.slow_confirmation:
            self.clock.now += 31
        return {'scope_id': scope_id, 'confirmed': True, 'checkpoint_sha256': checkpoint['checkpoint_sha256'],
                'sealed_checkpoint_sha256': checkpoint['sealed_checkpoint_sha256'],
                'fixture_only': True}


class Backend(FIXTURE['FixtureBackend']):
    def __init__(self, clock, *, slow_capture=False):
        super().__init__()
        self.clock, self.slow_capture = clock, slow_capture
        self.calls = []

    def capture_parent(self, context, *, output, deadline):
        self.calls.append(('prelude', self.clock.now, deadline, copy.deepcopy(context)))
        value = super().capture_parent(context, output=output, deadline=deadline)
        self.clock.now += 901 if self.slow_capture else 5
        return value

    def prime_D(self, context, *, output, deadline):
        self.calls.append(('extraction', self.clock.now, deadline, copy.deepcopy(context)))
        value = super().prime_D(context, output=output, deadline=deadline)
        self.clock.now += 4
        return value

    def compact_parent(self, context, *, output, deadline):
        self.calls.append(('compaction', self.clock.now, deadline, copy.deepcopy(context)))
        value = super().compact_parent(context, output=output, deadline=deadline)
        self.clock.now += 3
        return value


class S2OrchestrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.clock = Clock()
        self.controller = Controller(self.clock)
        self.backend = Backend(self.clock)
        relocation = API['create_relocation_receipt'](FIXTURE['PLAN'], FIXTURE['PACKAGES'], FIXTURE['AUTH'])
        row = relocation['tasks'][0]
        self.task = {k: row[k] for k in ('task_id', 'project_id', 'public_path', 'public_sha256', 'taskpack_public_sha256')}
        self.task.update(original_request_sha256=FIXTURE['sha'](FIXTURE['PACKAGES'][0] / 'public/request.txt'),
                         shared_reader_config_sha256='1' * 64)

    def prepare(self, **kwargs):
        with patch.object(API['time'], 'monotonic', self.clock):
            return API['prepare_block'](self.task, 1, self.backend, self.controller,
                self.root / 'block', timeout_seconds=1200, execution_mode='contract_test',
                preparation_revision=POLICY['REVISION'], **kwargs)

    def test_full_chain_has_new_native_identity_phase_deadlines_and_confirmed_seal(self):
        before = copy.deepcopy(self.task)
        method_ids = {arm: API['digest']({'task': self.task, 'replicate': 1, 'arm': arm}) for arm in 'ABCD'}
        result = self.prepare()
        self.assertEqual(result['status'], 'completed')
        expected = POLICY['native_scope_id'](self.task, 1)
        self.assertNotEqual(expected, API['native_scope_id'](self.task, 1))
        self.assertEqual(self.controller.scopes[0]['scope_id'], expected)
        self.assertEqual([c[0] for c in self.backend.calls], ['prelude', 'extraction', 'compaction'])
        for phase, start, deadline, context in self.backend.calls:
            self.assertEqual(deadline - start, POLICY['PHASE_LIMITS'][phase]['wall_seconds'])
            self.assertEqual(context['preparation_scope_id'], expected)
            self.assertEqual(context['preparation_revision'], POLICY['REVISION'])
            self.assertEqual(context['task'], before)
        self.assertEqual(len(self.controller.seal_started), 1)
        self.assertEqual(len(self.controller.confirmed), 1)
        self.assertEqual(self.task, before)
        self.assertEqual(method_ids, {arm: API['digest']({'task': self.task, 'replicate': 1, 'arm': arm}) for arm in 'ABCD'})
        checkpoint = API['load_checkpoint'](self.root / 'block/checkpoint.json')
        self.assertEqual(checkpoint['shared_reader_config_sha256'], before['shared_reader_config_sha256'])
        self.assertNotIn('preparation_revision', checkpoint['task'])
        self.assertFalse(result['scientific_ready'])

    def test_capture_cannot_borrow_the_later_stage_time(self):
        self.backend.slow_capture = True
        result = self.prepare()
        self.assertEqual(result['status'], 'budget_exhausted')
        self.assertEqual([c[0] for c in self.backend.calls], ['prelude'])
        self.assertEqual(self.controller.confirmed, [])
        self.assertFalse((self.root / 'block/checkpoint.json').exists())

    def test_sealing_has_its_own_thirty_second_boundary(self):
        self.controller.slow_seal = True
        result = self.prepare()
        self.assertEqual(result['status'], 'budget_exhausted')
        self.assertEqual(self.controller.confirmed, [])
        self.assertFalse((self.root / 'block/checkpoint.json').exists())

    def test_unconfirmed_published_checkpoint_does_not_return_ready(self):
        self.controller.reject_confirmation = True
        result = self.prepare()
        self.assertNotEqual(result['status'], 'completed')
        self.assertIsNone(result['checkpoint_sha256'])
        self.assertIsNone(result['sealed_checkpoint_sha256'])
        self.assertEqual(self.controller.confirmed, [])
        self.assertTrue((self.root / 'block/preparation-confirmation.json').exists())
        with self.assertRaisesRegex(ValueError, 'preparation_confirmation'):
            API['load_checkpoint'](self.root / 'block/checkpoint.json')
        outcome = json.loads((self.root / 'block/preparation-outcome.json').read_text())
        self.assertEqual(outcome['status'], 'capture_incomplete')
        self.assertFalse(outcome['confirmed'])

    def test_missing_or_mismatched_confirmation_cannot_load_the_sealed_s2_checkpoint(self):
        self.assertEqual(self.prepare()['status'], 'completed')
        path = self.root / 'block/preparation-confirmation.json'
        saved = path.read_bytes()
        path.unlink()
        with self.assertRaisesRegex(ValueError, 'preparation_confirmation'):
            API['load_checkpoint'](self.root / 'block/checkpoint.json')
        receipt = json.loads(saved)
        receipt['sealed_checkpoint_sha256'] = '0' * 64
        path.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(ValueError, 'preparation_confirmation'):
            API['load_checkpoint'](self.root / 'block/checkpoint.json')

    def test_late_confirmation_return_is_persisted_as_unconfirmed(self):
        self.controller.slow_confirmation = True
        result = self.prepare()
        self.assertEqual(result['status'], 'capture_incomplete')
        with self.assertRaisesRegex(ValueError, 'preparation_confirmation'):
            API['load_checkpoint'](self.root / 'block/checkpoint.json')

    def test_confirmation_without_final_outcome_cannot_be_used(self):
        self.assertEqual(self.prepare()['status'], 'completed')
        (self.root / 'block/preparation-outcome.json').unlink()
        with self.assertRaisesRegex(ValueError, 'preparation_outcome'):
            API['load_checkpoint'](self.root / 'block/checkpoint.json')

    def test_old_path_cannot_take_the_s2_wall_limit(self):
        with self.assertRaisesRegex(ValueError, 'native_wall_limit_exceeds_approval'):
            API['prepare_block'](self.task, 1, self.backend, self.controller,
                self.root / 'old', timeout_seconds=1200, execution_mode='contract_test')
        self.assertEqual(self.controller.scopes, [])

    def test_unknown_revision_rejected_before_output_or_admission(self):
        with self.assertRaisesRegex(ValueError, 'preparation_revision'):
            API['prepare_block'](self.task, 1, self.backend, self.controller,
                self.root / 'unknown', timeout_seconds=600, execution_mode='contract_test',
                preparation_revision='unapproved-proposal')
        self.assertFalse((self.root / 'unknown').exists())
        self.assertEqual(self.controller.scopes, [])


class S2DriverBindingTests(unittest.TestCase):
    def test_native_overlay_changes_only_preparation_identity_and_profile(self):
        import native_driver as driver
        common = driver.reader.load_profile()
        overlay = POLICY['native_profile'](common)
        task = {'task_id': 'w-101', 'project_id': 'pallets/flask', 'public_path': '/offline-fixture/public',
                'public_sha256': 'a' * 64, 'taskpack_public_sha256': 'b' * 64,
                'original_request_sha256': 'c' * 64, 'shared_reader_config_sha256': API['digest'](common)}
        old = driver._required_scopes(task, 1, API['digest'](common), arms=('A', 'C', 'D'))
        new = driver._required_scopes(task, 1, API['digest'](common), arms=('A', 'C', 'D'),
                                      preparation_profile=overlay)
        for key, value in old.items():
            if value['kind'] == 'method':
                self.assertEqual(new[key], value)
        new_native = POLICY['native_scope_id'](task, 1)
        self.assertNotIn(API['native_scope_id'](task, 1), new)
        self.assertEqual(new[new_native]['providers'][0]['config_sha256'], API['digest'](overlay))
        self.assertEqual(task['shared_reader_config_sha256'], API['digest'](common))

    def test_selected_driver_passes_explicit_overlay_to_same_live_backend(self):
        fixture = runpy.run_path(str(ROOT / 'test/test_paper1_development_driver.py'))
        case = fixture['DevelopmentExecutionTests']()
        case.setUp()
        try:
            path = case.root / 'preparation-profile.json'
            case.context.update(preparation_profile_path=path, preparation_revision=POLICY['REVISION'])
            case.boundaries()
            observed = case.mod.run_selected(run=True, preparation_profile_path=path)
            self.assertTrue(observed['selected_execution_complete'])
            self.assertEqual(case.make_backend.call_args.kwargs['preparation_profile'], path)
            self.assertEqual(case.prepare.call_args.kwargs['preparation_revision'], POLICY['REVISION'])
            self.assertEqual(case.prepare.call_args.kwargs['timeout_seconds'], 1200)
            self.assertEqual([row[0] for row in case.calls], ['prepare', 'A', 'C', 'D'])
            self.assertTrue(all(row[1] is case.backend for row in case.calls))
        finally:
            case.doCleanups()


if __name__ == '__main__':
    unittest.main()
