"""Offline regressions for an opt-in common workspace protocol; no model calls.

Synthetic source text reproduces the byte-selection failure without supplying a
benchmark answer. Real public workspaces, admission, receipts and file writes are
used; the native process and interpreter probe are the only substituted boundary.
"""
import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/paper1'))
import native_backend as backend
import public_workspace as workspace

PUBLIC = ROOT / 'docs/research/p1-evidence-verification/tasks/workflows/packages/w-101/public'
POLICY = 'bounded-pages-exact-text-v1'
REVISION = 'p1-native-preparation-s2'


def sha(data):
    return hashlib.sha256(data).hexdigest()


class WorkspacePolicyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.intents = []
        self.index = 0

    def admit(self, intent):
        self.intents.append(copy.deepcopy(intent))
        return {'operation_id': intent['operation_id'], 'admitted_kinds': intent['kinds']}

    def broker(self, policy=POLICY, **kwargs):
        self.index += 1
        if policy is not None:
            kwargs['workspace_io_policy'] = policy
        try:
            return workspace.PublicWorkspace(PUBLIC, self.root / f'w{self.index}',
                self.root / f'c{self.index}', authorize_operation=self.admit, **kwargs)
        except TypeError as error:
            self.fail('explicit opt-in workspace protocol is missing: ' + str(error))

    def create(self, broker, text, filename='notes/example.txt'):
        args = {'path': filename, 'content': text, 'expected_sha256': None}
        if getattr(broker, 'workspace_io_policy', None) == POLICY:
            args['old_text'] = None
        result = broker.call('write_file', args)
        self.assertTrue(result['ok'], result)
        return result['result']['sha256']

    def test_exact_text_prevents_the_observed_mid_identifier_byte_edit(self):
        source = 'def configure(template_folder=None):\n    return template_folder\n'
        replacement = 'template_folder="local"'
        intended = source.replace('template_folder=None', replacement)
        # The historical byte API accepts a current hash even for a wrong span.
        legacy = self.broker(None)
        previous = self.create(legacy, source)
        cut = source.index('template_folder') + len('template_f')
        bad = {'path': 'notes/example.txt', 'content': replacement,
               'expected_sha256': previous, 'range': {'start': cut, 'end': cut + 5}}
        self.assertTrue(legacy.call('write_file', bad)['ok'])
        self.assertNotEqual((legacy.workdir / bad['path']).read_text(), intended)
        # The explicit future protocol rejects guessed offsets before mutation.
        current = self.broker()
        self.create(current, source)
        denied = current.call('write_file', bad)
        self.assertFalse(denied['ok'], denied)
        self.assertEqual((current.workdir / bad['path']).read_text(), source)
        result = current.call('write_file', {'path': bad['path'], 'content': replacement,
            'expected_sha256': previous, 'old_text': 'template_folder=None'})
        self.assertTrue(result['ok'], result)
        self.assertEqual((current.workdir / bad['path']).read_text(), intended)
        self.assertFalse(result['result']['executed'])
        self.assertEqual(result['receipt']['result_sha256'], workspace.digest(result['result']))

    def test_literal_match_rejects_stale_absent_empty_and_overlapping_anchors(self):
        broker = self.broker()
        previous = self.create(broker, 'aaaa\n标签 = "old"\n')
        original = (broker.workdir / 'notes/example.txt').read_bytes()
        for old, expected, code in (
                ('aaa', previous, 'write_old_text_not_unique'),
                ('missing', previous, 'write_old_text_not_found'),
                ('', previous, 'write_old_text_required'),
                ('"old"', '0' * 64, 'write_expected_hash_mismatch')):
            with self.subTest(old=old):
                result = broker.call('write_file', {'path': 'notes/example.txt', 'content': 'new',
                    'expected_sha256': expected, 'old_text': old})
                self.assertFalse(result['ok'], result)
                self.assertEqual(result['result']['error'], code)
                self.assertEqual((broker.workdir / 'notes/example.txt').read_bytes(), original)
        changed = broker.call('write_file', {'path': 'notes/example.txt', 'content': '标签 = "new"',
            'expected_sha256': previous, 'old_text': '标签 = "old"'})
        self.assertTrue(changed['ok'], changed)
        self.assertEqual((broker.workdir / 'notes/example.txt').read_text(), 'aaaa\n标签 = "new"\n')

    def test_new_and_empty_files_have_explicit_null_or_empty_anchors(self):
        broker = self.broker()
        denied = broker.call('write_file', {'path': 'notes/new.txt', 'content': 'new',
            'expected_sha256': None, 'old_text': 'invented'})
        self.assertFalse(denied['ok'])
        self.assertFalse((broker.workdir / 'notes/new.txt').exists())
        previous = self.create(broker, '', 'notes/new.txt')
        result = broker.call('write_file', {'path': 'notes/new.txt', 'content': 'new',
            'expected_sha256': previous, 'old_text': ''})
        self.assertTrue(result['ok'], result)
        self.assertEqual((broker.workdir / 'notes/new.txt').read_text(), 'new')

    def test_fixed_pages_refer_to_observed_overlap_and_still_charge_calls(self):
        broker = self.broker(limits={'max_source_open_bytes_per_call': 8,
            'max_source_open_bytes_total': 12})
        self.create(broker, '0123456789abcdef')
        first = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 0})
        self.assertTrue(first['ok'], first)
        self.assertEqual(first['result']['text'], '01234567')
        repeat = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 3})
        self.assertTrue(repeat['ok'], repeat)
        self.assertEqual(repeat['result']['status'], 'already_returned')
        self.assertEqual(repeat['result']['previous_event_id'], first['receipt']['event_id'])
        self.assertEqual(repeat['result']['bytes'], 0)
        self.assertEqual(repeat['result']['text'], '')
        self.assertEqual(repeat['result']['next_offset'], 8)
        self.assertEqual(broker.counters['source_open_calls'], 2)
        self.assertEqual(broker.counters['source_open_bytes'], 8)
        self.assertEqual(self.intents[-1]['kinds'], ['public_tool_call', 'source_open'])
        final = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 8})
        self.assertEqual(final['result']['text'], '89ab')
        self.assertEqual(final['result']['bytes'], 4)
        exhausted = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 12})
        self.assertEqual(exhausted['result']['error'], 'source_open_byte_budget_exhausted')
        self.assertEqual(broker.counters['source_open_bytes'], 12)
        tiny = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 0, 'limit': 1})
        self.assertFalse(tiny['ok'])

    def test_written_hash_invalidates_old_page_reference(self):
        broker = self.broker(limits={'max_source_open_bytes_per_call': 8})
        previous = self.create(broker, 'old text continued')
        first = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 0})
        self.assertTrue(first['ok'], first)
        written = broker.call('write_file', {'path': 'notes/example.txt', 'content': 'new',
            'expected_sha256': previous, 'old_text': 'old'})
        self.assertTrue(written['ok'], written)
        changed = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 0})
        self.assertTrue(changed['ok'], changed)
        self.assertEqual(changed['result']['text'], 'new text')
        self.assertNotEqual(changed['result']['sha256'], first['result']['sha256'])
        self.assertEqual(broker.counters['source_open_bytes'], 16)

    def test_utf8_page_cannot_loop_at_an_unrepresentable_remaining_byte(self):
        broker = self.broker(limits={'max_source_open_bytes_per_call': 4,
            'max_source_open_bytes_total': 5})
        self.create(broker, '字文字')
        first = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 0})
        self.assertTrue(first['ok'], first)
        self.assertEqual(first['result']['text'], '字')
        self.assertEqual(first['result']['next_offset'], 3)
        blocked = broker.call('read_file', {'path': 'notes/example.txt', 'offset': 3})
        self.assertFalse(blocked['ok'], blocked)
        self.assertEqual(blocked['result']['error'], 'source_page_cannot_advance')
        self.assertEqual(broker.counters['source_open_bytes'], 3)

    def test_opt_in_keeps_path_write_and_execution_limits(self):
        broker = self.broker(limits={'max_write_bytes_per_call': 4})
        for filename in ('../outside', '/etc/passwd', '.env', 'controller/private'):
            with self.subTest(path=filename):
                denied = broker.call('read_file', {'path': filename, 'offset': 0})
                self.assertFalse(denied['ok'])
        self.create(broker, 'old')
        result = broker.call('write_file', {'path': 'notes/example.txt', 'content': 'large',
            'expected_sha256': sha(b'old'), 'old_text': 'old'})
        self.assertEqual(result['result']['error'], 'write_byte_budget_exhausted')
        self.assertEqual((broker.workdir / 'notes/example.txt').read_text(), 'old')
        with mock.patch('subprocess.Popen', side_effect=AssertionError('no process allowed')):
            result = broker.call('run_current_tests', {})
        self.assertEqual(result['result']['error'], 'verified_os_sandbox_required')

    def test_old_and_s2_default_interfaces_stay_identical_and_opt_in_is_recorded(self):
        legacy = self.broker(None)
        s2 = self.broker(None, preparation_revision=REVISION)
        self.assertEqual(legacy.tool_descriptions, workspace.TOOL_DESCRIPTIONS)
        self.assertEqual(s2.tool_descriptions, legacy.tool_descriptions)
        current = self.broker()
        tools = {tool['name']: tool['inputSchema'] for tool in current.tool_descriptions}
        self.assertEqual(set(tools['read_file']['properties']), {'path', 'offset'})
        self.assertEqual(set(tools['write_file']['required']), {'path', 'content', 'expected_sha256', 'old_text'})
        self.assertNotIn('range', tools['write_file']['properties'])
        session = json.loads((current.controller_root / 'session.json').read_text())
        self.assertEqual(session['workspace_io_policy'], POLICY)
        self.assertEqual(session['tool_schema_sha256'], workspace.digest(current.tool_descriptions))
        self.assertEqual(current.limits, legacy.limits)
        old_session = json.loads((s2.controller_root / 'session.json').read_text())
        self.assertNotIn('workspace_io_policy', old_session)
        with self.assertRaisesRegex(ValueError, 'unsupported_workspace_io_policy'):
            self.broker('unknown')

    def test_prelude_and_all_fork_brokers_match_the_inherited_tool_schema(self):
        config = {'python': '/fixture/python', 'sandbox': {'python': '/fixture/python',
            'dependencies': '/fixture/dependencies'}}
        policy = backend.paired.policy_for_revision('p1-native-preparation-s3')
        profile_path = self.root / 's3-profile.json'
        profile_path.write_text(json.dumps(policy.native_profile(backend.reader.load_profile())))
        try:
            instance = backend.NativeBackend(controller=mock.Mock(), settings={'tasks': {'w-101': config}},
                state_root=self.root / 'state', preparation_profile=profile_path,
                workspace_io_policy=POLICY)
        except TypeError as error:
            self.fail('native backend has no common workspace protocol opt-in: ' + str(error))
        self.addCleanup(instance.close)
        task = {'task_id': 'w-101', 'project_id': 'pallets/flask', 'public_path': str(PUBLIC),
                'public_sha256': 'a' * 64, 'taskpack_public_sha256': 'b' * 64}
        context = {'task': task, 'replicate': 1, 'preparation_revision': policy.REVISION,
            'workspace_io_policy': POLICY, 'preparation_scope_id': policy.native_scope_id(task, 1)}
        observed = {'target': Path(config['python']), 'site': Path(config['sandbox']['dependencies']),
            'report': {'requirements_match': True}}
        version = workspace.WORKFLOW['profile'](PUBLIC)['python_version']
        with mock.patch.dict(backend.WORKFLOW, {'runtime': lambda *_: observed}), \
                mock.patch.object(backend.subprocess, 'run', return_value=SimpleNamespace(
                    returncode=0, stdout=json.dumps(version))), \
                mock.patch.object(instance, '_sandbox', return_value=None):
            parent = instance._broker(context, self.root / 'prelude')
            start = instance._options(parent.workdir, broker=parent, preparation=True)
            inherited = start['dynamicTools']
            for arm in 'ABCD':
                fork_context = {'task': task, 'checkpoint': {'workspace_io_policy': POLICY},
                    'workspace_io_policy': POLICY, 'run_id': 'fixture-' + arm, 'arm': arm}
                child = instance._broker(fork_context, self.root / ('fork-' + arm))
                self.assertEqual([dict(type='function', **item) for item in child.tool_descriptions], inherited)
                options = instance._options(child.workdir, thread_id='fixture-parent')
                self.assertNotIn('dynamicTools', options)  # 0.153.0 inherits SessionMeta.
                self.assertIn('old_text', options['baseInstructions'])
                self.assertNotIn(backend.PREPARATION_REFERENCE_FEEDBACK, options['baseInstructions'])
                self.assertEqual(child.limits['max_wall_seconds'], 300)
                self.assertEqual(child.limits['max_source_open_bytes_total'], 96000)
            with self.assertRaisesRegex(ValueError, 'workspace_io_context_binding_mismatch'):
                instance._scope({**fork_context, 'workspace_io_policy': None})
            with self.assertRaisesRegex(ValueError, 'preparation_context_binding_mismatch'):
                instance._scope({**context, 'workspace_io_policy': None})
        for profile, supplied in ((profile_path, None), (backend.reader.PREPARATION_PROFILE, POLICY)):
            with self.subTest(profile=profile), self.assertRaisesRegex(ValueError, 'preparation_workspace_io_policy_mismatch'):
                backend.NativeBackend(controller=mock.Mock(), settings={}, state_root=self.root / 'denied-state',
                    preparation_profile=profile, workspace_io_policy=supplied)
            self.assertFalse((self.root / 'denied-state').exists())


class ReferenceFeedbackTests(unittest.TestCase):
    def test_feedback_uses_local_reference_meter_and_does_not_mutate_accounting(self):
        callback = getattr(backend, 'preparation_budget_feedback', None)
        self.assertTrue(callable(callback), 'preparation reference feedback is missing')
        profile = backend.reader.load_preparation_profile()
        state = {'dispatches': 14, 'reference_input_tokens': 259536,
            'input_tokens': 233771, 'actual_spend': 9, 'blocked': False,
            'phases': {'prelude': {'dispatches': 14, 'reference_input_tokens': 259536}}}
        relay = SimpleNamespace(profile=profile, phase_limits=profile['phase_limits'],
            scope_states={'fixture-scope': state}, records=[{'scope_id': 'fixture-scope',
                'component': 'prelude', 'provider_dispatch_started': True,
                'intent': {'reference_input_tokens': 20123}}])
        broker = SimpleNamespace(counters={'tool_calls': 15, 'source_open_calls': 13, 'source_open_bytes': 19000},
            limits={'max_tool_calls': 38, 'max_source_open_calls': 32, 'max_source_open_bytes_total': 96000})
        before = copy.deepcopy(vars(relay))
        feedback = callback(relay, 'fixture-scope', 'prelude', broker)
        self.assertEqual(feedback['reference_input_tokens'], {'used': 259536, 'limit': 262144, 'remaining': 2608})
        self.assertEqual(feedback['http_requests_remaining'], 2)
        self.assertEqual(feedback['last_request_reference_input_tokens'], 20123)
        self.assertEqual(feedback['public_tool_calls_remaining'], 23)
        self.assertEqual(feedback['source_open_bytes_remaining'], 77000)
        self.assertNotIn('actual_spend', feedback)
        self.assertNotIn('input_tokens', feedback)
        self.assertEqual(vars(relay), before)

    def test_host_records_and_sends_feedback_with_the_actual_tool_receipt(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            broker = workspace.PublicWorkspace(PUBLIC, root / 'workspace', root / 'controller',
                authorize_operation=lambda intent: {'operation_id': intent['operation_id'],
                    'admitted_kinds': intent['kinds']})
            host = backend.PublicNativeHost.__new__(backend.PublicNativeHost)
            host.deadline = time.monotonic() + 10
            host.broker = broker; host.tid = 'parent'; host.active_turn_id = 'turn'
            host.answered = set(); host.public_calls = []
            events, sent = [], []
            host.record = lambda name, **fields: events.append({'event': name, **fields})
            host.send = sent.append
            host.preparation_feedback = lambda: {'meter': 'local_reference_input_tokens',
                'reference_input_tokens': {'used': 259536, 'limit': 262144, 'remaining': 2608}}
            host.dispatch({'id': 1, 'method': 'item/tool/call', 'params': {'threadId': 'parent',
                'turnId': 'turn', 'callId': 'one', 'tool': 'list_files', 'arguments': {'limit': 1}}})
            envelope = json.loads(sent[0]['result']['contentItems'][0]['text'])
            self.assertIn('preparation_budget', envelope)
            self.assertEqual(envelope['preparation_budget'], host.preparation_feedback())
            self.assertEqual(envelope['receipt']['result_sha256'], workspace.digest(envelope['result']))
            self.assertEqual(events[-1]['result'], envelope)
            self.assertEqual(host.public_calls[0]['result'], envelope)
            self.assertEqual(broker.counters['tool_calls'], 1)


if __name__ == '__main__':
    unittest.main()
