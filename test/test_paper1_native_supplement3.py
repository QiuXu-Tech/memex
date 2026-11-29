"""S3 authority regressions use copied temporary journals and synthetic approvals.

The synthetic user-message records below are fixtures, never research evidence
or permission to activate the repository's real canonical ledger.
"""
import copy
import hashlib
from pathlib import Path
import unittest

import test_paper1_native_supplement2 as OLD

ROOT, M = OLD.ROOT, OLD.M


class NativeSupplement3Tests(unittest.TestCase):
    save_auth = OLD.NativeSupplement2Tests.save_auth
    reserve = OLD.NativeSupplement2Tests.reserve
    write_supplement = OLD.NativeSupplement2Tests.write_supplement
    activate = OLD.NativeSupplement2Tests.activate
    binding = staticmethod(OLD.NativeSupplement2Tests.binding)
    reserve_grant = OLD.NativeSupplement2Tests.reserve_grant
    make_implementation = OLD.NativeSupplement2Tests.make_implementation
    write_s2 = OLD.NativeSupplement2Tests.write_s2
    activate2 = OLD.NativeSupplement2Tests.activate2
    reserve2 = OLD.NativeSupplement2Tests.reserve2

    def setUp(self):
        OLD.NativeSupplement2Tests.setUp(self)
        self.activate2(); self.reserve2()
        old_scope = self.s2['grants'][0]['scope_id']
        for n in range(14): self.ledger.record_event(old_scope, 'generation_start', f'fixture-s2-gen-{n}')
        for n in range(29): self.ledger.record_event(old_scope, 'public_tool_call', f'fixture-s2-tool-{n}')
        self.ledger.finish(old_scope, status='capture_incomplete')
        self.prior3 = self.ledger.journal.read_bytes()
        self.assertEqual(len(self.prior3.splitlines()), 96)
        self.P = OLD.module('p1_s3_policy_fixture', ROOT / 'scripts/paper1/preparation_policy_s3.py')
        self.s3path = self.root / self.P.SUPPLEMENT_RELATIVE
        self.implementation3 = self.make_implementation3()
        self.s3 = M.build_native_supplement3_candidate(self.ledger,
            proposal_evidence=self.evidence, budget_review_evidence=self.evidence,
            implementation_evidence=self.implementation3)
        self.s3sha = self.write_s3()

    def make_implementation3(self):
        common = M.read_json(ROOT / 'scripts/paper1/deepseek-reader-profile.json')
        profile = self.P.native_profile(common)
        rows = []
        for name in M.S3_REQUIRED_IMPLEMENTATION_FILES:
            path = self.root / name; path.parent.mkdir(parents=True, exist_ok=True)
            if name == self.P.PROFILE_RELATIVE:
                path.write_text(M.canonical(profile)+'\n')
            elif (ROOT / name).is_file():
                path.write_bytes((ROOT / name).read_bytes())
            else:
                path.write_text('Temporary test fixture only; not execution evidence.\n')
            rows.append({'ref': name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
        path = self.root / 'fixture-s3-implementation.json'
        path.write_text(M.canonical({'schema_version': 1, 'kind': 'p1-s3-execution-binding',
            'preparation_revision': self.P.REVISION, 'profile_sha256': M.digest(profile),
            'workspace_io_policy': self.P.WORKSPACE_IO_POLICY, 'files': rows})+'\n')
        return {'ref': path.name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}

    def write_s3(self):
        self.s3path.write_text(M.canonical(self.s3)+'\n')
        return hashlib.sha256(self.s3path.read_bytes()).hexdigest()

    def approve_fixture(self):
        path = self.root / self.P.APPROVAL_RELATIVE
        path.parent.mkdir(parents=True, exist_ok=True)
        record = {'type': 'user_approval', 'proposal_id': self.P.PROPOSAL_ID,
            'user_quote': '同意 P1-S3', 'source': {'kind': 'user_message',
            'reference': 'synthetic-offline-test-fixture'}, 'recorded_at': '2026-11-29T12:00:00+00:00'}
        path.write_text(M.canonical(record)+'\n')
        self.s3.update(execution_authorized=True, approval={'user_quote': '同意 P1-S3',
            'record_evidence': {'ref': self.P.APPROVAL_RELATIVE, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}})
        self.s3sha = self.write_s3()

    def approve_contextual_fixture(self):
        self.approve_fixture()
        path = self.root / self.P.APPROVAL_RELATIVE
        record = M.read_json(path)
        record['user_quote'] = '同意\n你能不能一次性把这些全部弄完'
        record['context'] = {'kind': 'reply_to_pending_proposal',
            'proposal_evidence': copy.deepcopy(self.s3['proposal_evidence']),
            'scope_interpretation': 'approve_existing_single_block_without_expansion'}
        path.write_text(M.canonical(record)+'\n')
        self.s3['approval']['user_quote'] = record['user_quote']
        self.s3['approval']['record_evidence']['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
        self.s3sha = self.write_s3()

    def change_approval_record_fixture(self, record):
        path = self.root / self.P.APPROVAL_RELATIVE
        path.write_text(M.canonical(record)+'\n')
        self.s3['approval']['record_evidence']['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
        self.s3sha = self.write_s3()

    def activate3(self, *, run=True):
        return self.ledger.activate_native_supplement3(expected_sha256=self.s3sha, run=run)

    def reserve3(self, **changes):
        grant = self.s3['grants'][0]
        args = {'kind': 'native', 'attempt_id': grant['scope_id'], 'upper_bound_cny': '4.00',
            'billing_basis': {'kind': 'priced_upper_bound', 'evidence': self.evidence},
            'native_binding': self.binding(grant), 'run': True}
        args.update(changes)
        return self.ledger.reserve(**args)

    def confirmed3(self):
        self.approve_fixture(); self.activate3(); self.reserve3()
        scope = self.s3['grants'][0]['scope_id']
        self.ledger.finish(scope, status='completed')
        return self.ledger.confirm_native_preparation(scope, checkpoint_sha256='c'*64,
            sealed_checkpoint_sha256='d'*64, controller_confirmation_sha256='e'*64)

    def method3(self, arm, **changes):
        args = {'kind': 'method', 'attempt_id': f'fixture-s3-method-{arm}', 'unit': f'w-101:{arm}:1',
            'upper_bound_cny': '3.20', 'billing_basis': {'kind': 'priced_upper_bound', 'evidence': self.evidence}, 'run': True}
        args.update(changes)
        return self.ledger.reserve(**args)

    def test_unapproved_candidate_has_no_activation_or_journal_mutation(self):
        head = self.ledger.head_path.read_bytes()
        self.assertIsNone(self.s3['approval']); self.assertIs(self.s3['execution_authorized'], False)
        for run in (False, True):
            with self.assertRaisesRegex(M.LimitError, 's3_user_approval_required'): self.activate3(run=run)
        with self.assertRaises(M.LimitError): self.reserve3()
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)
        self.assertEqual(self.ledger.head_path.read_bytes(), head)

    def test_boolean_or_quote_without_bound_record_is_not_approval(self):
        self.s3['execution_authorized'] = True; self.s3sha = self.write_s3()
        with self.assertRaises(M.LimitError): self.activate3()
        self.approve_fixture()
        (self.root / self.P.APPROVAL_RELATIVE).write_text('{}\n')
        with self.assertRaisesRegex(M.LimitError, 'evidence_hash_mismatch'): self.activate3()
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)

    def test_exact_record_quote_and_source_are_required(self):
        self.approve_fixture()
        for key, replacement in (('user_quote', '同意 P1-S2'), ('source', {'kind': 'assistant', 'reference': 'fixture'})):
            path = self.root / self.P.APPROVAL_RELATIVE
            record = M.read_json(path); record[key] = replacement
            path.write_text(M.canonical(record)+'\n')
            self.s3['approval']['record_evidence']['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
            self.s3sha = self.write_s3()
            with self.assertRaisesRegex(M.LimitError, 's3_user_approval_record'): self.activate3()
            self.approve_fixture()
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)

    def test_activation_appends_to_96_event_prefix_and_preserves_unknown_cash(self):
        self.approve_fixture()
        self.assertTrue(self.activate3(run=False)['activation_would_fit'])
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)
        result = self.activate3(); status = result['status']
        self.assertEqual(result['event']['seq'], 97)
        self.assertTrue(self.ledger.journal.read_bytes().startswith(self.prior3))
        self.assertEqual(status['native_supplement3_attempts_remaining'], 1)
        self.assertEqual(status['native_supplement2_attempts_remaining'], 3)
        self.assertEqual(status['method_units_remaining'], 16)
        self.assertEqual(status['committed_cash_upper_bound'], '19.80')
        self.assertIsNone(status['actual_added_cash_total'])
        self.assertEqual(status['added_cash_cap'], '100.00')
        self.reserve3()
        self.assertEqual(self.ledger.status()['committed_cash_upper_bound'], '23.80')

    def test_contextual_reply_activates_only_bound_single_block_without_rewriting_quote(self):
        self.approve_contextual_fixture()
        try:
            preview = self.activate3(run=False)
        except M.LimitError as error:
            self.fail(f'Explicit contextual approval for the bound proposal was rejected: {error}')
        self.assertTrue(preview['activation_would_fit'])
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)
        result = self.activate3()
        self.assertEqual(result['event']['seq'], 97)
        self.assertEqual(result['status']['native_supplement3_attempts_remaining'], 1)
        self.assertEqual(result['status']['method_units_remaining'], 16)
        self.assertEqual(result['status']['committed_cash_upper_bound'], '19.80')
        self.assertTrue(self.ledger.journal.read_bytes().startswith(self.prior3))
        self.assertEqual(M.read_json(self.root / self.P.APPROVAL_RELATIVE)['user_quote'],
                         '同意\n你能不能一次性把这些全部弄完')
        self.assertEqual(self.s3['approval']['user_quote'], '同意\n你能不能一次性把这些全部弄完')

    def test_contextual_reply_requires_matching_proposal_context_before_any_ledger_write(self):
        mutations = ('missing', 'wrong_kind', 'wrong_ref', 'wrong_hash', 'scope_expansion')
        for mutation in mutations:
            with self.subTest(mutation=mutation):
                self.approve_contextual_fixture()
                record = M.read_json(self.root / self.P.APPROVAL_RELATIVE)
                if mutation == 'missing': record.pop('context')
                elif mutation == 'wrong_kind': record['context']['kind'] = 'unrelated_conversation'
                elif mutation == 'wrong_ref': record['context']['proposal_evidence']['ref'] = 'other-proposal.md'
                elif mutation == 'wrong_hash': record['context']['proposal_evidence']['sha256'] = '0'*64
                else: record['context']['scope_interpretation'] = 'approve_all_future_experiments'
                self.change_approval_record_fixture(record)
                for run in (False, True):
                    with self.assertRaises(M.LimitError): self.activate3(run=run)
                self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)

    def test_contextual_candidate_cannot_substitute_a_different_quote_in_bound_record(self):
        self.approve_contextual_fixture()
        record = M.read_json(self.root / self.P.APPROVAL_RELATIVE)
        record['user_quote'] = '同意 P1-S3'
        self.change_approval_record_fixture(record)
        with self.assertRaises(M.LimitError): self.activate3()
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)

    def test_missing_refused_or_unrecognized_reply_never_creates_contextual_authority(self):
        for quote in ('', '同意', '不同意', '同意 P1-S2', '同意，增加到所有任务'):
            with self.subTest(quote=quote):
                self.approve_contextual_fixture()
                record = M.read_json(self.root / self.P.APPROVAL_RELATIVE)
                record['user_quote'] = quote
                self.s3['approval']['user_quote'] = quote
                self.change_approval_record_fixture(record)
                with self.assertRaises(M.LimitError): self.activate3()
                self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)

    def test_old_ids_wrong_block_replay_and_second_activation_are_rejected(self):
        self.approve_fixture(); self.activate3(); self.reserve3()
        with self.assertRaisesRegex(M.LimitError, 'already_activated'): self.activate3()
        with self.assertRaisesRegex(M.LimitError, 'already_reserved'): self.reserve3()
        with self.assertRaisesRegex(M.LimitError, 'already_reserved'):
            self.reserve3(attempt_id=self.s2['grants'][0]['scope_id'])
        with self.assertRaises(M.LimitError): self.reserve2(1)
        with self.assertRaises(ValueError): self.P.native_scope_id(self.s3['grants'][0], 2)
        self.assertNotEqual(self.s3['grants'][0]['scope_id'], self.s2['grants'][0]['scope_id'])

    def test_native_failure_never_opens_method_gate(self):
        self.approve_fixture(); self.activate3(); self.reserve3()
        self.ledger.finish(self.s3['grants'][0]['scope_id'], status='capture_incomplete')
        before = self.ledger.journal.read_bytes()
        with self.assertRaisesRegex(M.LimitError, 's3_confirmed_preparation_required'): self.method3('A')
        self.assertEqual(self.ledger.journal.read_bytes(), before)

    def test_completed_native_flag_without_seal_never_opens_method_gate(self):
        self.approve_fixture(); self.activate3(); self.reserve3()
        self.ledger.finish(self.s3['grants'][0]['scope_id'], status='completed')
        before = self.ledger.journal.read_bytes()
        with self.assertRaisesRegex(M.LimitError, 's3_confirmed_preparation_required'): self.method3('A')
        self.assertEqual(self.ledger.journal.read_bytes(), before)

    def test_method_order_stops_on_failure_and_cannot_add_B_or_another_block(self):
        self.confirmed3()
        for arm in ('B', 'C', 'D'):
            with self.assertRaises(M.LimitError): self.method3(arm)
        with self.assertRaises(M.LimitError): self.method3('A', unit='w-101:A:2')
        self.method3('A')
        self.ledger.finish('fixture-s3-method-A', status='failed')
        before = self.ledger.journal.read_bytes()
        with self.assertRaisesRegex(M.LimitError, 's3_prior_method_not_completed'): self.method3('C')
        self.assertEqual(self.ledger.journal.read_bytes(), before)

    def test_only_serial_completed_ACD_hold_total_33_40_with_unknown_actual_cash(self):
        self.confirmed3()
        for arm in ('A', 'C', 'D'):
            self.method3(arm)
            self.ledger.finish(f'fixture-s3-method-{arm}', status='completed')
        status = self.ledger.status()
        self.assertEqual(status['committed_cash_upper_bound'], '33.40')
        self.assertEqual(status['remaining_cash_capacity'], '66.60')
        self.assertIsNone(status['actual_added_cash_total'])
        self.assertEqual(status['method_units_remaining'], 13)
        self.assertTrue(self.ledger.journal.read_bytes().startswith(self.prior3))

    def test_profile_and_envelope_bind_new_io_policy_without_changing_numeric_limits(self):
        common = M.read_json(ROOT / 'scripts/paper1/deepseek-reader-profile.json')
        native = self.P.native_profile(common)
        self.assertEqual(self.P.NATIVE_LIMITS, OLD.P.NATIVE_LIMITS)
        self.assertEqual(self.P.PHASE_LIMITS, OLD.P.PHASE_LIMITS)
        self.assertEqual(native['workspace_io_policy'], 'bounded-pages-exact-text-v1')
        self.assertEqual(self.P.scope_usage_envelope('a'*64)['scope_upper_bound_cny'], '4.00')
        native.pop('workspace_io_policy')
        with self.assertRaises(ValueError): self.P.validate_profile(native, common)

    def test_new_source_drift_blocks_admission_without_invalidating_old_history(self):
        self.approve_fixture(); self.activate3()
        target = self.root / 'scripts/paper1/preparation_policy_s3.py'
        target.write_text(target.read_text()+'\n# fixture drift\n')
        self.assertEqual(self.ledger.status()['committed_cash_upper_bound'], '19.80')
        with self.assertRaisesRegex(M.LimitError, 'evidence_hash_mismatch'): self.reserve3()

    def test_missing_shared_export_helper_binding_blocks_activation(self):
        self.approve_fixture()
        path = self.root / self.implementation3['ref']
        manifest = M.read_json(path)
        manifest['files'] = [row for row in manifest['files']
            if row['ref'] != 'scripts/paper1/run_native_supplement2.py']
        path.write_text(M.canonical(manifest)+'\n')
        self.s3['implementation_evidence']['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
        self.s3sha = self.write_s3()
        with self.assertRaisesRegex(M.LimitError, 's3_execution_manifest_incomplete'): self.activate3()
        self.assertEqual(self.ledger.journal.read_bytes(), self.prior3)


if __name__ == '__main__': unittest.main()
