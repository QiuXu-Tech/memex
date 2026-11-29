"""S2 phase isolation with real local HTTP and explicitly synthetic upstreams."""
import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/paper1'))
import reader_profile as reader
import native_backend as backend
import public_workspace as workspace
import test_paper1_deepseek_native_relay as relay_fixtures
from test_paper1_deepseek_native_relay import codex_source_request, sse

REVISION = 'p1-native-preparation-s2'
PHASES = {
    'prelude': {'generation_start': 16, 'compaction_start': 0, 'http': 16,
        'reference_input_tokens': 262144, 'known_input_tokens': 262144, 'output_tokens': 8192,
        'public_tool_call': 54, 'wall_seconds': 900},
    'extraction': {'generation_start': 2, 'compaction_start': 0, 'http': 2,
        'reference_input_tokens': 65536, 'known_input_tokens': 65536, 'output_tokens': 4096,
        'public_tool_call': 8, 'wall_seconds': 120},
    'compaction': {'generation_start': 0, 'compaction_start': 2, 'http': 2,
        'reference_input_tokens': 65536, 'known_input_tokens': 65536, 'output_tokens': 4096,
        'public_tool_call': 2, 'wall_seconds': 150},
    'seal': {'generation_start': 0, 'compaction_start': 0, 'http': 0,
        'reference_input_tokens': 0, 'known_input_tokens': 0, 'output_tokens': 0,
        'public_tool_call': 0, 'wall_seconds': 30}}


def s2_profile():
    value = reader.load_profile()
    common_hash=hashlib.sha256(json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
    value.update(kind='p1-deepseek-native-preparation-profile',preparation_revision=REVISION,
        common_reader_config_sha256=common_hash,
        scope='P1-S2 native preparation only; common method reader unchanged; activated grant required',
        phase_limits=copy.deepcopy(PHASES),
        max_model_input_tokens=393216, max_model_output_tokens=16384,
        max_http_dispatches=20, reference_input_token_limit=393216)
    return value


class S2ProfileTests(unittest.TestCase):
    def test_preparation_profile_is_separate_and_original_bytes_unchanged(self):
        original = reader.PROFILE.read_bytes()
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'native-profile.json'; path.write_text(json.dumps(s2_profile()))
            profile = reader.load_preparation_profile(path)
            self.assertEqual(profile, s2_profile())
            with self.assertRaises(ValueError):
                reader.load_profile(path)
        self.assertEqual(reader.PROFILE.read_bytes(), original)
        self.assertEqual(hashlib.sha256(original).hexdigest(),
            '125a5d9b010a06274a58c6993e1063255dba41b9cc3e96114cb4231bc4bff709')

    def test_preparation_profile_rejects_changed_identity_and_stage_envelopes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'native-profile.json'
            for mutate in (lambda p: p.update(max_http_dispatches=21),
                           lambda p: p['phase_limits']['prelude'].update(http=17),
                           lambda p: p.update(model='other'),
                           lambda p: p.update(shared_budget_sha256='f'*64)):
                value=s2_profile(); mutate(value); path.write_text(json.dumps(value))
                with self.subTest(profile=value), self.assertRaises(ValueError):
                    reader.load_preparation_profile(path)


class S2RelayTests(unittest.TestCase):
    setUp = relay_fixtures.NativeRelayTests.setUp
    start = relay_fixtures.NativeRelayTests.start

    def post(self, *args, **kwargs):
        self._released.clear()
        result=relay_fixtures.NativeRelayTests.post(self,*args,**kwargs)
        self.assertTrue(self._released.wait(2),'fixture must await handler lease release')
        return result

    def phase(self, name, deadline=None):
        self.relay.deactivate()
        return self.relay.activate(scope_id='scope-1', component=name, checkpoint_sha256=None,
            deadline=deadline or time.monotonic()+30)

    def start_s2(self):
        relay=self.start(custom_profile=s2_profile(), component='prelude', checkpoint=None)
        self._released=threading.Event()
        original=relay._release
        def release(lease):
            try:
                return original(lease)
            finally:
                self._released.set()
        relay._release=release
        return relay

    def test_sixteen_prelude_requests_cannot_borrow_extraction_slots(self):
        self.start_s2()
        for _ in range(16):
            self.assertEqual(self.post()[0],200)
        status, body = self.post()
        self.assertEqual(status,400,body)
        self.assertEqual(len(self.calls),16)
        self.assertEqual(len(self.credentials),16)
        self.assertTrue(self.relay.scope_states['scope-1']['blocked'])
        with self.assertRaisesRegex(self.m.RelayError,'scope_blocked'):
            self.phase('extraction')

    def test_phase_reserves_output_and_preserves_full_history(self):
        self.start_s2()
        request=codex_source_request(history=True)
        self.assertEqual(self.post(request)[0],200)
        self.phase('extraction')
        request=codex_source_request(history=True)
        self.assertEqual(self.post(request)[0],200)
        self.assertEqual(self.calls[-1]['body']['max_output_tokens'],4096)
        self.assertEqual(self.calls[-1]['body']['input'],request['input'])
        self.assertEqual(self.calls[-1]['body']['tools'],request['tools'])
        self.phase('compaction')
        request=codex_source_request(history=True,compaction=True)
        self.assertEqual(self.post(request)[0],200)
        self.assertEqual(self.calls[-1]['body']['max_output_tokens'],4096)
        self.assertEqual(self.relay.scope_states['scope-1']['dispatches'],3)

    def test_same_phase_reactivation_does_not_reset_tokens_or_deadline(self):
        self.start_s2()
        self.relay.token_counter=lambda text: 131072
        self.assertEqual(self.post()[0],200)
        state=self.relay.scope_states['scope-1']
        first_deadline=state['phases']['prelude']['deadline']
        self.phase('prelude',time.monotonic()+200)
        self.assertEqual(self.relay.scope_states['scope-1']['phases']['prelude']['deadline'],first_deadline)
        self.assertEqual(self.post()[0],200)
        status,body=self.post()
        self.assertEqual(status,400,body)
        self.assertEqual(len(self.calls),2)
        self.assertIn(b'phase_reference_input_budget_exhausted',body)

    def test_actual_input_overrun_blocks_entire_scope_even_below_global_limit(self):
        self.start_s2()
        self.response=sse(input_tokens=262145)
        self.assertEqual(self.post()[0],502)
        state=self.relay.scope_states['scope-1']
        self.assertEqual(state['input_tokens'],262145)
        self.assertTrue(state['blocked'])
        self.assertEqual(len(self.completions),1)
        with self.assertRaisesRegex(self.m.RelayError,'scope_blocked'):
            self.phase('extraction')

    def test_phase_order_and_reader_use_are_rejected(self):
        self.start_s2()
        self.assertEqual(self.post()[0],200)
        with self.assertRaisesRegex(self.m.RelayError,'preparation_phase_order_invalid'):
            self.phase('compaction')
        self.phase('extraction')
        with self.assertRaisesRegex(self.m.RelayError,'preparation_phase_order_invalid'):
            self.phase('prelude')
        with self.assertRaises(self.m.RelayError):
            self.relay.activate(scope_id='method',component='reader',checkpoint_sha256='a'*64,
                deadline=time.monotonic()+20)

    def test_extraction_does_not_borrow_unused_prelude_reference(self):
        self.start_s2()
        self.assertEqual(self.post()[0],200)
        self.phase('extraction')
        self.relay.token_counter=lambda text:65537
        status,body=self.post()
        self.assertEqual(status,400,body)
        self.assertEqual(len(self.calls),1)
        self.assertIn(b'phase_reference_input_budget_exhausted',body)

    def test_unknown_usage_stops_following_phase(self):
        self.start_s2()
        self.response=sse(usage=False)
        self.assertEqual(self.post()[0],502)
        with self.assertRaisesRegex(self.m.RelayError,'scope_blocked'):
            self.phase('extraction')
        self.assertEqual(len(self.calls),1)


class S2WorkspaceTests(unittest.TestCase):
    def test_explicit_native_revision_allows_only_900_second_wall_override(self):
        public=ROOT/'docs/research/p1-evidence-verification/tasks/workflows/packages/w-101/public'
        def admit(intent):
            return {'operation_id':intent['operation_id'],'admitted_kinds':intent['kinds']}
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            for index,(revision,limits) in enumerate([(None,{'max_wall_seconds':900}),
                ('unknown',{'max_wall_seconds':900}),(REVISION,{'max_wall_seconds':901}),
                (REVISION,{'max_source_open_bytes_per_call':4001})]):
                with self.subTest(revision=revision,limits=limits),self.assertRaises(ValueError):
                    workspace.PublicWorkspace(public,root/f'w{index}',root/f'c{index}',
                        authorize_operation=admit,limits=limits,preparation_revision=revision)
            native=workspace.PublicWorkspace(public,root/'native',root/'native-c',authorize_operation=admit,
                limits={'max_wall_seconds':900,'max_tool_calls':38},preparation_revision=REVISION)
            method=workspace.PublicWorkspace(public,root/'method',root/'method-c',authorize_operation=admit)
            self.assertEqual(native.limits['max_wall_seconds'],900)
            self.assertEqual(method.limits['max_wall_seconds'],300)
            self.assertEqual(native.limits['max_source_open_bytes_per_call'],4000)
            self.assertEqual(native.limits['max_tool_calls'],38)


class S2BackendTests(unittest.TestCase):
    def test_constructor_keeps_common_profile_and_separate_preparation_profile(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder); profile=root/'profile.json'; profile.write_text(json.dumps(s2_profile()))
            instance=backend.NativeBackend(controller=mock.Mock(),settings={},state_root=root/'state',
                preparation_profile=profile)
            self.assertEqual(instance.profile['max_http_dispatches'],8)
            self.assertEqual(instance.preparation_profile['max_http_dispatches'],20)
            self.assertEqual(instance.all_relays,())
            instance.close()

    def test_two_real_local_transports_register_distinct_profiles_and_close_together(self):
        registrations=[]
        def register(value):
            registrations.append(copy.deepcopy(value))
            return {'schema_version':1,'kind':'p1-relay-registration-receipt',
                'transport_id':value['transport_id'],'config_sha256':value['config_sha256'],
                'relay_source_sha256':value['relay_source_sha256'],
                'registration_sha256':backend.paired.digest(value),'admission_id':'fixture-admission'}
        credential=mock.Mock(side_effect=AssertionError('this test must not read a credential'))
        controller=mock.Mock(register_transport=mock.Mock(side_effect=register))
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder); profile=root/'profile.json'; profile.write_text(json.dumps(s2_profile()))
            instance=backend.NativeBackend(controller=controller,settings={'tokenizer_path':'fixture',
                'codex':'fixture-host','credential_file':'fixture-only'},state_root=root/'state',
                preparation_profile=profile)
            with mock.patch.object(reader,'ReferenceTokenizer',return_value=lambda text:len(text)), \
                    mock.patch.object(backend.subprocess,'run',return_value=mock.Mock(
                        returncode=0,stdout='codex-cli 0.153.0\n')), \
                    mock.patch.object(backend,'private_credential_provider',return_value=credential):
                try:
                    native=instance._relay({})
                    method=instance._relay({'checkpoint':{}})
                    self.assertIs(instance._relay({}),native)
                    self.assertIs(instance._relay({'checkpoint':{}}),method)
                    self.assertEqual(instance.all_relays,(native,method))
                    self.assertEqual(len(registrations),2)
                    self.assertNotEqual(registrations[0]['transport_id'],registrations[1]['transport_id'])
                    self.assertEqual([r['config_sha256'] for r in registrations],
                        [backend.paired.digest(s2_profile()),backend.paired.digest(reader.load_profile())])
                    self.assertEqual(native.output.name,'native-relay')
                    self.assertEqual(method.output.name,'relay')
                    self.assertNotEqual(native.base_url,method.base_url)
                    self.assertEqual(native.records,[])
                    self.assertEqual(method.records,[])
                    credential.assert_not_called()
                    controller.authorize_dispatch.assert_not_called()
                finally:
                    instance.close()
            for relay in instance.all_relays:
                self.assertTrue(json.loads((relay.output/'relay-state.json').read_text())['closed'])

    def test_native_scope_changes_without_mutating_method_task(self):
        import preparation_policy
        instance=backend.NativeBackend.__new__(backend.NativeBackend)
        instance.preparation_profile=s2_profile()
        task={'task_id':'w-101','project_id':'pallets/flask','public_path':'/fixture/public',
            'public_sha256':'a'*64,'taskpack_public_sha256':'b'*64,
            'original_request_sha256':'c'*64,'shared_reader_config_sha256':'d'*64}
        before=copy.deepcopy(task)
        scope=preparation_policy.native_scope_id(task,1)
        context={'task':task,'replicate':1,'preparation_scope_id':scope,'preparation_revision':REVISION}
        self.assertEqual(instance._scope(context),scope)
        self.assertNotEqual(scope,backend.paired.native_scope_id(task,1))
        self.assertEqual(instance._scope({'task':task,'replicate':1,'checkpoint':{},'run_id':'method-original'}),'method-original')
        self.assertEqual(instance._preparation_scope({'task':task,'replicate':1}),scope)
        self.assertEqual(task,before)
        with self.assertRaises(backend.BackendError):
            instance._scope({**context,'preparation_scope_id':'foreign'})


if __name__=='__main__':
    unittest.main()
