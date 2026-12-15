"""P1-S2 authority tests use only temporary fixture journals and fake observations."""
import copy
import hashlib
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    value = importlib.util.module_from_spec(spec); spec.loader.exec_module(value)
    return value


OLD = module('p1_s2_old_fixture', ROOT / 'test/test_paper1_native_supplement.py')
M = OLD.M
P = module('p1_s2_policy_fixture', ROOT / 'scripts/paper1/preparation_policy.py')


class NativeSupplement2Tests(unittest.TestCase):
    save_auth = OLD.NativeSupplementTests.save_auth
    reserve = OLD.NativeSupplementTests.reserve
    write_supplement = OLD.NativeSupplementTests.write_supplement
    activate = OLD.NativeSupplementTests.activate
    binding = staticmethod(OLD.NativeSupplementTests.binding)
    reserve_grant = OLD.NativeSupplementTests.reserve_grant

    def setUp(self):
        OLD.NativeSupplementTests.setUp(self)
        self.activate()
        for ordinal, calls in enumerate((9, 9, 8, 8)):
            self.reserve_grant(ordinal)
            scope = self.supplement['grants'][ordinal]['scope_id']
            for n in range(calls): self.ledger.record_event(scope, 'public_tool_call', f'fixture-old-{ordinal}-{n}')
            self.ledger.finish(scope, status='capture_incomplete')
        self.prior = self.ledger.journal.read_bytes()
        self.assertEqual(len(self.prior.splitlines()), 50)
        self.s2path = self.root / P.SUPPLEMENT_RELATIVE
        self.implementation = self.make_implementation()
        grants = []
        for task, rep in P.BLOCK_ORDER:
            unit = next(x for x in self.auth['units'] if x['task_id'] == task and x['replicate'] == rep)
            bound = {key: unit[key] for key in ('task_id', 'project_id', 'public_sha256', 'taskpack_public_sha256')}
            grants.append({**bound, 'replicate': rep, 'scope_id': P.native_scope_id(bound, rep)})
        self.s2 = {'schema_version': 2, 'kind': 'p1-native-preparation-supplement2',
            'supplement_id': P.SUPPLEMENT_ID, 'proposal_id': P.PROPOSAL_ID, 'batch_id': M.BATCH_ID,
            'approval': {'date': '2026-11-29', 'timezone': 'Asia/Shanghai', 'user_quote': '同意 P1-S2'},
            'authorization': {'relative_path': M.AUTH_RELATIVE, 'sha256': self.ledger.auth_sha256},
            'source_plan': copy.deepcopy(self.auth['source_plan']), 'ledger_relative_path': M.LEDGER_RELATIVE,
            'prior_journal': {'events': 50, 'head_sha256': self.ledger.status()['journal_head_sha256'],
                              'sha256': hashlib.sha256(self.prior).hexdigest()},
            'additional_native_attempts': 4, 'parent_limits': copy.deepcopy(self.auth['limits']),
            'preparation_revision': P.REVISION, 'native_scope_limits': copy.deepcopy(P.NATIVE_LIMITS),
            'phase_limits': copy.deepcopy(P.PHASE_LIMITS), 'scope_cash_upper_bound_cny': '4.00',
            'proposal_evidence': self.evidence, 'budget_review_evidence': self.evidence,
            'implementation_evidence': self.implementation, 'grants': grants}
        self.s2sha = self.write_s2()

    def make_implementation(self):
        names = M.S2_REQUIRED_IMPLEMENTATION_FILES
        rows = []
        for name in names:
            target = self.root / name; target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((ROOT / name).read_bytes())
            rows.append({'ref': name, 'sha256': hashlib.sha256(target.read_bytes()).hexdigest()})
        path = self.root / 'fixture-s2-implementation.json'
        common = M.read_json(ROOT / 'scripts/paper1/deepseek-reader-profile.json')
        path.write_text(M.canonical({'schema_version': 1, 'kind': 'p1-s2-execution-binding',
            'preparation_revision': P.REVISION, 'profile_sha256': P.digest(P.native_profile(common)), 'files': rows})+'\n')
        return {'ref': path.name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}

    def write_s2(self):
        self.s2path.write_text(M.canonical(self.s2)+'\n')
        return hashlib.sha256(self.s2path.read_bytes()).hexdigest()

    def activate2(self):
        return self.ledger.activate_native_supplement2(expected_sha256=self.s2sha, run=True)

    def reserve2(self, ordinal=0, **changes):
        grant = self.s2['grants'][ordinal]
        args = {'kind': 'native', 'attempt_id': grant['scope_id'], 'upper_bound_cny': '4.00',
            'billing_basis': {'kind': 'priced_upper_bound', 'evidence': self.evidence},
            'native_binding': self.binding(grant), 'run': True}
        args.update(changes)
        return self.ledger.reserve(**args)

    def confirm2(self, ordinal=0):
        return self.ledger.confirm_native_preparation(self.s2['grants'][ordinal]['scope_id'],
            checkpoint_sha256='c'*64, sealed_checkpoint_sha256='d'*64,
            controller_confirmation_sha256='e'*64)

    def test_s2_presence_dryrun_and_old_grants_never_activate_new_authority(self):
        with self.assertRaises(M.LimitError): self.reserve2()
        check = self.ledger.activate_native_supplement2(expected_sha256=self.s2sha)
        self.assertTrue(check['activation_would_fit']); self.assertFalse(check['activation_performed'])
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior)
        self.assertEqual(self.ledger.status()['native_attempts_remaining'], 0)

    def test_activation_preserves_history_cash_and_method_allowance(self):
        out = self.activate2(); status = out['status']
        self.assertEqual(out['event']['seq'], 51)
        self.assertTrue(self.ledger.journal.read_bytes().startswith(self.prior))
        self.assertEqual(status['native_supplement2_attempts_remaining'], 4)
        self.assertEqual(status['native_original_attempts_reserved'], 2)
        self.assertEqual(status['native_supplemental_attempts_reserved'], 4)
        self.assertEqual(status['method_units_remaining'], 16)
        self.assertEqual(status['committed_cash_upper_bound'], '15.80')
        self.assertIsNone(status['actual_added_cash_total'])

    def test_first_failure_blocks_unconsumed_followups_and_cannot_be_replayed(self):
        self.activate2(); self.reserve2()
        self.ledger.finish(self.s2['grants'][0]['scope_id'], status='capture_incomplete')
        with self.assertRaisesRegex(M.LimitError, 's2_prior_preparation_not_confirmed'): self.reserve2(1)
        with self.assertRaisesRegex(M.LimitError, 'already_reserved'): self.reserve2(0)
        self.assertEqual(self.ledger.status()['native_supplement2_attempts_remaining'], 3)
        self.assertEqual(self.ledger.status()['committed_cash_upper_bound'], '19.80')

    def test_completed_status_alone_and_out_of_order_scope_do_not_open_gate(self):
        self.activate2()
        with self.assertRaisesRegex(M.LimitError, 's2_prior_preparation_not_confirmed'): self.reserve2(1)
        self.reserve2()
        self.ledger.finish(self.s2['grants'][0]['scope_id'], status='completed')
        with self.assertRaisesRegex(M.LimitError, 's2_prior_preparation_not_confirmed'): self.reserve2(1)
        self.confirm2()
        self.assertTrue(self.reserve2(1)['dispatch_allowed'])
        with self.assertRaisesRegex(M.LimitError, 's2_preparation_confirmation_duplicate'): self.confirm2()

    def test_four_new_bounds_do_not_change_old_native_limits_or_cash(self):
        self.activate2(); self.reserve2()
        scope = self.s2['grants'][0]['scope_id']
        for n in range(18): self.ledger.record_event(scope, 'generation_start', f's2-gen-{n}')
        with self.assertRaisesRegex(M.LimitError, 'operation_budget_exhausted'):
            self.ledger.record_event(scope, 'generation_start', 's2-gen-too-many')
        self.assertEqual(self.ledger.status()['attempts'][scope]['wall_seconds'], 1200)
        self.assertEqual(M.EVENT_LIMITS['native']['generation_start'], 5)
        with self.assertRaises(M.LimitError): self.reserve2(1, upper_bound_cny='4.01')

    def test_code_binding_is_checked_at_admission_without_breaking_historical_replay(self):
        self.activate2()
        target = self.root / M.S2_REQUIRED_IMPLEMENTATION_FILES[0]
        target.write_text(target.read_text()+'\n# fixture drift\n')
        self.assertEqual(self.ledger.status()['native_supplement2_attempts_remaining'], 4)
        with self.assertRaisesRegex(M.LimitError, 'evidence_hash_mismatch'): self.reserve2()

    def test_new_approval_has_exact_quote_limits_order_and_identity(self):
        for mutate in (lambda v:v['approval'].update(user_quote='全部批准'),
                       lambda v:v['native_scope_limits'].update(generation_start=19),
                       lambda v:v['phase_limits']['prelude'].update(http=17),
                       lambda v:v.update(scope_cash_upper_bound_cny='4.01'),
                       lambda v:v['grants'].reverse(),
                       lambda v:v['grants'][0].update(scope_id=self.supplement['grants'][0]['scope_id'])):
            value=copy.deepcopy(self.s2); mutate(value)
            with self.assertRaises(M.LimitError):
                M.validate_native_supplement2(value,self.auth,self.ledger.auth_sha256)

    def test_candidate_builder_is_readonly_and_does_not_mint_activation(self):
        candidate = M.build_native_supplement2_candidate(self.ledger,
            proposal_evidence=self.evidence, budget_review_evidence=self.evidence,
            implementation_evidence=self.implementation)
        self.assertEqual(candidate, self.s2)
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior)
        self.assertFalse(self.ledger.status()['native_supplement2_active'])


if __name__ == '__main__': unittest.main()
