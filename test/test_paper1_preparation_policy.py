import copy
import importlib.util
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('p1_s2_policy_test', ROOT / 'scripts/paper1/preparation_policy.py')
M = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(M)


class PreparationPolicyTests(unittest.TestCase):
    def setUp(self):
        self.common = json.loads((ROOT / 'scripts/paper1/deepseek-reader-profile.json').read_text())

    def test_native_profile_does_not_mutate_the_common_method_profile(self):
        before = copy.deepcopy(self.common)
        profile = M.native_profile(self.common)
        self.assertEqual(self.common, before)
        self.assertEqual(profile['max_http_dispatches'], 20)
        self.assertEqual(profile['max_model_input_tokens'], 393216)
        self.assertEqual(profile['max_model_output_tokens'], 16384)
        self.assertEqual(profile['preparation_revision'], M.REVISION)
        self.assertEqual(M.validate_profile(profile, self.common), profile)
        self.assertNotEqual(profile, self.common)

    def test_phase_allocations_reserve_later_work_and_cannot_be_widened(self):
        self.assertEqual(sum(x['http'] for x in M.PHASE_LIMITS.values()), 20)
        self.assertEqual(sum(x['reference_input_tokens'] for x in M.PHASE_LIMITS.values()), 393216)
        self.assertEqual(sum(x['public_tool_call'] for x in M.PHASE_LIMITS.values()), 64)
        self.assertEqual(sum(x['wall_seconds'] for x in M.PHASE_LIMITS.values()), 1200)
        for key in ('max_http_dispatches', 'max_model_input_tokens', 'max_model_output_tokens'):
            profile = M.native_profile(self.common); profile[key] += 1
            with self.assertRaises(ValueError):
                M.validate_profile(profile, self.common)
        profile = M.native_profile(self.common); profile['phase_limits']['prelude']['http'] = True
        with self.assertRaises(ValueError):
            M.validate_profile(profile, self.common)

    def test_native_scope_identity_is_new_source_bound_and_path_independent(self):
        task = {'task_id': 'w-101', 'project_id': 'pallets/flask', 'public_sha256': 'a' * 64,
                'taskpack_public_sha256': 'b' * 64, 'public_path': '/fixture/one'}
        scope = M.native_scope_id(task, 1)
        self.assertRegex(scope, r'^p1-native-s2-[a-f0-9]{24}$')
        self.assertEqual(scope, M.native_scope_id({**task, 'public_path': '/fixture/two'}, 1))
        self.assertNotEqual(scope, M.native_scope_id(task, 2))
        self.assertNotEqual(scope, M.native_scope_id({**task, 'public_sha256': 'c' * 64}, 1))
        with self.assertRaises(ValueError): M.native_scope_id(task, True)


if __name__ == '__main__':
    unittest.main()
