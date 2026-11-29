"""Offline S2 wrapper contracts; fake controller/driver, real raw-byte exports."""
from contextlib import ExitStack, nullcontext
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / 'scripts/paper1/run_native_supplement2.py'


class SupplementWrapperTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(PATH.is_file(), 'explicit S2 execution wrapper is required')
        spec = importlib.util.spec_from_file_location('s2_wrapper_fixture', PATH)
        self.m = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.m)
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); self.runtime = self.root / 'canonical'; self.runtime.mkdir()
        self.run_root = self.root / 'new-run'
        self.settings = self.root / 'settings.json'; self.settings.write_text('{"fixture_only":true}\n')
        self.specs = self.root / 'scope-specs.json'; self.specs.write_text('{"fixture_only":true}\n')
        self.grant = self.runtime / self.m.policy.SUPPLEMENT_RELATIVE
        self.grant.parent.mkdir(parents=True)
        grants=[]
        for task, rep in self.m.policy.BLOCK_ORDER:
            value={'task_id':task,'replicate':rep,'project_id':self.m.native.paired.PROJECTS[task],
                'public_sha256':'a'*64,'taskpack_public_sha256':'b'*64}
            value['scope_id']=self.m.policy.native_scope_id(value,rep); grants.append(value)
        self.grant.write_text(json.dumps({'grants':grants}))
        self.kwargs=dict(runtime_root=self.runtime,settings_path=self.settings,
            settings_sha256=self.sha(self.settings),scope_specs_path=self.specs,
            scope_specs_sha256=self.sha(self.specs),grant_sha256=self.sha(self.grant),run_root=self.run_root)
        self.ledger_dir=self.runtime/'ledger'; self.ledger_dir.mkdir()
        self.raw=b'{"nanosecond":1795968000000000001,"text":"retain spacing"}\n'
        (self.ledger_dir/'events.jsonl').write_bytes(self.raw)
        (self.ledger_dir/'HEAD.json').write_bytes(b'{"seq": 50, "sha256":"fixture"}\n')
        self.status={'native_supplement2_active':True,'native_supplement2_sha256':self.sha(self.grant),
            'native_supplement2_attempts_reserved':0,'native_supplement2_attempts_remaining':4,
            'native_supplement2_available_grants':grants,'method_units_reserved':0,
            'budget_breach_observed':False,'journal_events':50,'journal_head_sha256':'c'*64,
            'committed_cash_upper_bound':'15.80','actual_added_cash_total':None}
        self.ledger=mock.Mock(state_dir=self.ledger_dir,journal=self.ledger_dir/'events.jsonl',
            head_path=self.ledger_dir/'HEAD.json')
        self.ledger.status.side_effect=lambda:dict(self.status)
        self.ledger._lock=mock.Mock(side_effect=lambda **kw:nullcontext())
        self.ledger.activate_native_supplement2.return_value={'activation_would_fit':True,
            'activation_performed':False,'status':dict(self.status)}
        self.calls=[]
        self.stack=ExitStack(); self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(self.m,'ROOT',self.runtime))
        self.stack.enter_context(mock.patch.object(self.m,'_new_ledger',return_value=self.ledger))
        self.driver=self.stack.enter_context(mock.patch.object(self.m.driver,'run_selected',side_effect=self.run_selected))

    def sha(self,path):
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()

    def venv_settings(self, label='venv-fixture'):
        """Filesystem-only venv identity; no interpreter or source is executed."""
        folder=self.root/label; folder.mkdir()
        base=folder/'base-runtime'; (base/'bin').mkdir(parents=True)
        target=base/'bin/python3.10'; target.write_text('#!/bin/sh\nexit 99\n'); target.chmod(0o700)
        venv=folder/'venv'; (venv/'bin').mkdir(parents=True)
        (venv/'pyvenv.cfg').write_text('home = '+str(base/'bin')+'\nversion = 3.10.16\n')
        dependencies=venv/'lib/python3.10/site-packages'; dependencies.mkdir(parents=True)
        (venv/'bin/python3').symlink_to(target)
        alias=venv/'bin/python'; alias.symlink_to('python3')
        credentials=folder/'credential-file'; credentials.write_text('fixture-not-a-key')
        tokenizer=folder/'tokenizer'; tokenizer.mkdir()
        upstream=folder/'rawrag'; upstream.mkdir()
        task={'python':str(alias),'sandbox':{'kind':'sandbox-exec','executable':'/usr/bin/sandbox-exec',
            'python':str(target),'dependencies':str(dependencies),'runtime_roots':[str(base)]}}
        settings={'codex':'/fixture/codex','node':'/fixture/node','tokenizer_path':str(tokenizer),
            'credential_file':str(credentials),'rawrag_upstream':str(upstream),
            'tasks':{'w-101':task,'w-102':json.loads(json.dumps(task))}}
        return settings,venv,alias,target,dependencies

    def install_settings(self, settings):
        self.settings.write_text(json.dumps(settings)+'\n')
        self.kwargs['settings_sha256']=self.sha(self.settings)

    def test_normal_venv_alias_is_accepted_without_rewriting_settings(self):
        settings,venv,alias,target,dependencies=self.venv_settings()
        self.install_settings(settings); before=self.settings.read_bytes()
        try:
            context=self.m._inputs(**self.kwargs)
        except ValueError as error:
            self.fail('normal bound venv alias rejected: '+str(error))
        self.assertEqual(context['paths']['settings'],self.settings)
        self.assertEqual(self.settings.read_bytes(),before)
        self.assertEqual(json.loads(before)['tasks']['w-101']['python'],str(alias))
        self.assertFalse(self.run_root.exists())

    def test_venv_exception_does_not_admit_other_protected_symlinks(self):
        for field in ('credential_file','tokenizer_path','rawrag_upstream'):
            with self.subTest(field=field):
                settings,*_=self.venv_settings('protected-'+field)
                alias=self.root/('linked-'+field); alias.symlink_to(settings[field])
                settings[field]=str(alias); self.install_settings(settings)
                with self.assertRaisesRegex(ValueError,'symlink_path_component'):
                    self.m._inputs(**self.kwargs)
        self.assertFalse(self.run_root.exists())

    def test_venv_alias_requires_matching_sandbox_interpreter_and_dependencies(self):
        for mismatch in ('interpreter','dependencies'):
            with self.subTest(mismatch=mismatch):
                settings,venv,alias,target,dependencies=self.venv_settings('mismatch-'+mismatch)
                if mismatch=='interpreter':
                    other=target.parent/'other-python'; other.write_bytes(target.read_bytes()); other.chmod(0o700)
                    settings['tasks']['w-101']['sandbox']['python']=str(other)
                else:
                    other=venv/'other-site-packages'; other.mkdir()
                    settings['tasks']['w-101']['sandbox']['dependencies']=str(other)
                self.install_settings(settings)
                with self.assertRaisesRegex(ValueError,'venv_python_binding_mismatch'):
                    self.m._inputs(**self.kwargs)

    def test_venv_parent_symlink_remains_forbidden(self):
        settings,venv,*_=self.venv_settings()
        alias=self.root/'linked-venv'; alias.symlink_to(venv)
        settings['tasks']['w-101']['python']=str(alias/'bin/python'); self.install_settings(settings)
        with self.assertRaisesRegex(ValueError,'symlink_path_component'):
            self.m._inputs(**self.kwargs)

    def test_venv_alias_cannot_hide_a_different_target_behind_symlink_dotdot(self):
        settings,venv,alias,target,dependencies=self.venv_settings()
        other=target.parent.parent.parent/'other-runtime'
        (other/'nested').mkdir(parents=True); (other/'bin').mkdir()
        other_python=other/'bin/python3.10'
        other_python.write_text('#!/bin/sh\nexit 98\n'); other_python.chmod(0o700)
        redirect=target.parent.parent/'redirect'; redirect.symlink_to(other/'nested')
        alias.unlink(); alias.symlink_to(redirect/'../bin/python3.10')
        self.assertEqual(alias.resolve(strict=True),other_python)
        self.assertNotEqual(alias.resolve(strict=True),target)
        self.install_settings(settings)
        with self.assertRaisesRegex(ValueError,'venv_python_binding_mismatch|symlink_path_component'):
            self.m._inputs(**self.kwargs)

    def test_run_root_cannot_be_inside_venv_or_bound_dependencies(self):
        settings,venv,alias,target,dependencies=self.venv_settings()
        self.install_settings(settings)
        for parent in (venv,dependencies):
            with self.subTest(parent=parent.name):
                arguments={**self.kwargs,'run_root':parent/'new-run'}
                with self.assertRaisesRegex(ValueError,'run_root_overlaps_private_dependency_or_credential'):
                    self.m._inputs(**arguments)
                self.assertFalse(arguments['run_root'].exists())

    def test_venv_identity_requires_regular_config_and_executable(self):
        for invalid in ('missing_config','linked_config','nonexecutable_target','unexpected_alias_name'):
            with self.subTest(invalid=invalid):
                settings,venv,alias,target,dependencies=self.venv_settings('invalid-'+invalid)
                config=venv/'pyvenv.cfg'
                if invalid=='missing_config':
                    config.unlink()
                elif invalid=='linked_config':
                    other=venv/'other.cfg'; config.rename(other); config.symlink_to(other)
                elif invalid=='nonexecutable_target':
                    target.chmod(0o600)
                else:
                    other=venv/'bin/runner'; other.symlink_to(target)
                    settings['tasks']['w-101']['python']=str(other)
                self.install_settings(settings)
                with self.assertRaises((ValueError,OSError)):
                    self.m._inputs(**self.kwargs)

    def retained_dispatch(self, relay, *, blocked=False, usage_complete=True, tamper=False,
                          receipt_decision='continue', omit_scope_blocked=False):
        """A closed local audit fixture; no server, credential or model is used."""
        usage={'input_tokens':100,'cached_input_tokens':20,'output_tokens':4}
        value={'schema_version':1,'kind':'p1-deepseek-dispatch-result',
            'transport_id':'fixture-transport','relay_source_sha256':'f'*64,
            'config_sha256':self.m.native.paired.digest(relay.profile),
            'scope_id':'fixture-scope','dispatch_id':'fixture-dispatch','intent_sha256':'1'*64,
            'request_sha256':'2'*64,'provider_dispatch_started':True,
            'status':'completed','usage':usage,'usage_complete':usage_complete,
            'terminal_event':'response.completed','response_sha256':'3'*64,
            'response_bytes':123,'error_code':None}
        immutable=relay.output/'dispatches/fixture-dispatch.json'
        immutable.parent.mkdir(); immutable.write_text(json.dumps(value)+'\n')
        digest=self.sha(immutable)
        record={**value,'completion_record_sha256':digest,
            'completion_receipt':{'schema_version':1,'kind':'p1-dispatch-completion-receipt',
                'dispatch_id':'fixture-dispatch','intent_sha256':'1'*64,
                'record_sha256':digest,'decision':receipt_decision,'admission_id':'fixture-admission'}}
        relay.records.append(record)
        observed={'closed':True,'records':relay.records,'config_sha256':value['config_sha256'],
            'scopes':{'fixture-scope':{'blocked':blocked,'usage_complete':usage_complete,
                'block_reason':'phase_reference_input_budget_exhausted' if blocked else None}}}
        if omit_scope_blocked:observed['scopes']['fixture-scope'].pop('blocked')
        (relay.output/'relay-state.json').write_text(json.dumps(observed)+'\n')
        if tamper:immutable.write_text(json.dumps({**value,'usage':{**usage,'input_tokens':101}})+'\n')

    def run_selected(self, *, run, fixture_preparation_status='completed', fixture_relay=None, **kwargs):
        if not run:
            return {'dispatch_ready':True,'blockers':[]}
        task,rep=kwargs['task_id'],kwargs['replicate']; self.calls.append((task,rep))
        state=Path(kwargs['state_root']); state.mkdir()
        relays=[]
        for name,profile in [('native-relay',self.m.native.reader.load_preparation_profile()),
                             ('relay',self.m.native.reader.load_profile())]:
            folder=state/name; folder.mkdir()
            (folder/'relay-state.json').write_text(json.dumps({'closed':True,'records':[],
                'config_sha256':self.m.native.paired.digest(profile)}))
            (folder/'immutable-proof.json').write_bytes(self.raw)
            relays.append(SimpleNamespace(output=folder,profile=profile,records=[]))
        if fixture_relay is not None:fixture_relay(relays[0])
        output=Path(kwargs['output']); (output/'block').mkdir(parents=True)
        prepared=fixture_preparation_status=='completed'
        preparation={'status':fixture_preparation_status}
        if prepared:
            preparation.update(checkpoint_sha256='d'*64,sealed_checkpoint_sha256='e'*64)
            confirmation={**preparation,'confirmed':True,'scope_id':self.status['native_supplement2_available_grants'][len(self.calls)-1]['scope_id']}
            (output/'block/preparation-confirmation.json').write_text(json.dumps(confirmation))
            (output/'block/preparation-outcome.json').write_text(json.dumps(confirmation))
        result={'status':'selected_components_completed' if prepared else 'selected_components_incomplete',
            'selected_execution_complete':prepared,
            'backend_closed':True,'execution':{'preparation':preparation,
                'arms':{arm:{'status':'completed' if prepared else 'not_dispatched_preparation_incomplete',
                    'task_tests_passed':False if prepared else None,'quality_score':0 if prepared else None}
                    for arm in ('A','C','D')}}}
        result['execution']['arms']['B']={'status':'not_dispatched_dependency_blocked',
            'attempt_created':False,'scope_reserved':False,'model_requests':0}
        try:
            kwargs['on_backend_closed'](SimpleNamespace(state_root=state,all_relays=tuple(relays)))
        except Exception:
            result.update(status='failed',artifact_error='backend_evidence_export_failed')
        (output/'development-selection-result.json').write_text(json.dumps(result))
        return result

    def test_default_check_is_read_only_and_does_not_activate_or_run(self):
        report=self.m.run_batch(**self.kwargs)
        self.assertTrue(report['dispatch_ready'])
        self.assertFalse(self.run_root.exists())
        self.assertEqual(self.calls,[])
        self.ledger.activate_native_supplement2.assert_not_called()
        self.assertNotIn(str(self.root),json.dumps(report))

    def test_unactivated_check_only_previews_explicit_activation(self):
        self.status.update(native_supplement2_active=False,native_supplement2_sha256=None,
            native_supplement2_attempts_remaining=0,native_supplement2_available_grants=[])
        report=self.m.run_batch(**self.kwargs)
        self.assertFalse(report['dispatch_ready'])
        self.assertTrue(report['activation_ready'])
        self.ledger.activate_native_supplement2.assert_called_once_with(
            expected_sha256=self.kwargs['grant_sha256'],run=False)
        self.assertFalse(self.run_root.exists())

    def test_input_hash_drift_stops_before_ledger_or_driver(self):
        self.settings.write_text('{"changed":true}')
        with self.assertRaisesRegex(ValueError,'reviewed_settings_changed'):
            self.m.run_batch(run=True,**self.kwargs)
        self.driver.assert_not_called(); self.ledger.status.assert_not_called()
        self.assertFalse(self.run_root.exists())

    def test_explicit_activation_never_executes_a_block_or_creates_run_outputs(self):
        self.status.update(native_supplement2_active=False,native_supplement2_sha256=None,
            native_supplement2_attempts_remaining=0,native_supplement2_available_grants=[])
        self.ledger.activate_native_supplement2.side_effect=lambda **kwargs:{
            'activation_would_fit':True,'activation_performed':kwargs['run'],'status':dict(self.status)}
        report=self.m.activate_batch(**self.kwargs)
        self.assertTrue(report['activation_performed'])
        self.assertEqual(self.ledger.activate_native_supplement2.call_args_list,[
            mock.call(expected_sha256=self.kwargs['grant_sha256'],run=False),
            mock.call(expected_sha256=self.kwargs['grant_sha256'],run=True)])
        self.driver.assert_not_called()
        self.assertFalse(self.run_root.exists())

    def test_controller_journal_and_large_integer_are_copied_as_original_bytes(self):
        source=self.ledger_dir/'runtime-controller'; source.mkdir()
        (source/'controller.lock').write_bytes(b'')
        (source/'events.jsonl').write_bytes(self.raw)
        head=b'{"seq": 9007199254740993, "sha256": "fixture"}\n'
        (source/'HEAD.json').write_bytes(head)
        destination=self.root/'ledger-export'
        self.m._snapshot_ledger(self.ledger,destination)
        self.assertEqual((destination/'runtime-controller/events.jsonl').read_bytes(),self.raw)
        self.assertEqual((destination/'runtime-controller/HEAD.json').read_bytes(),head)
        self.assertFalse((destination/'runtime-controller/controller.lock').exists())

    def test_unconfirmed_preparation_blocks_successor_even_when_driver_says_completed(self):
        original=self.run_selected
        def missing(*,run,**kwargs):
            result=original(run=run,**kwargs)
            if run:(Path(kwargs['output'])/'block/preparation-confirmation.json').unlink()
            return result
        self.driver.side_effect=missing
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['stop_reason'],'preparation_confirmation_unavailable')

    def test_exact_four_blocks_run_once_and_quality_does_not_select_successors(self):
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,list(self.m.policy.BLOCK_ORDER))
        self.assertEqual(report['status'],'selected_execution_completed')
        self.assertFalse(report['scientific_ready'])
        self.assertNotIn(str(self.root),json.dumps(report))
        manifest=json.loads((self.run_root/'export-manifest.json').read_text())
        self.assertEqual(len(manifest['transports']),8)
        self.assertEqual({p['role'] for p in manifest['transports']},{'native-preparation','method-reader'})
        for row in manifest['files']:
            self.assertEqual(self.sha(self.run_root/row['path']),row['sha256'])
        self.assertEqual((self.run_root/'evidence/ledger/00-before/events.jsonl').read_bytes(),self.raw)
        self.assertEqual((self.run_root/'evidence/w-101-r1/backend/native-relay/immutable-proof.json').read_bytes(),self.raw)
        with self.assertRaisesRegex(ValueError,'fresh_s2_run_root_required'):
            self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(len(self.calls),4)

    def test_first_preparation_failure_stops_all_later_blocks(self):
        def fail(*,run,**kwargs):
            if not run:return {'dispatch_ready':True,'blockers':[]}
            self.calls.append((kwargs['task_id'],kwargs['replicate']))
            return {'status':'selected_components_incomplete','backend_closed':True,
                'execution':{'preparation':{'status':'budget_exhausted'},'arms':{}}}
        self.driver.side_effect=fail
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['stop_reason'],'preparation_incomplete')
        self.assertEqual(report['remaining_blocks_not_dispatched'],3)

    def test_budget_stopped_preparation_retains_complete_export_and_usage_without_success(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_preparation_status='capture_incomplete',
            fixture_relay=lambda relay:self.retained_dispatch(relay,blocked=True))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(report['stop_reason'],'preparation_incomplete')
        self.assertEqual(report['status'],'stopped')
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['remaining_blocks_not_dispatched'],3)
        block=report['blocks'][0]
        self.assertEqual(block['preparation_status'],'capture_incomplete')
        self.assertFalse(block['protocol_complete']); self.assertFalse(block['quality_scored'])
        self.assertEqual(block['evidence_export_status'],'completed')
        self.assertEqual(block['transport_export_status'],'completed')
        self.assertTrue(block['provider_usage_complete'])
        self.assertTrue(block['relay_scope_blocked'])
        self.assertEqual(block['cash_billing_status'],'not_verified_by_transport')
        self.assertIsNone(report['ledger']['actual_added_cash_total'])
        result=json.loads((self.run_root/'receipts/w-101-r1-result.json').read_text())
        self.assertNotIn('artifact_error',result)
        self.assertFalse(result['selected_execution_complete'])
        for arm in ('A','C','D'):
            self.assertEqual(result['execution']['arms'][arm]['status'],'not_dispatched_preparation_incomplete')
        manifest=json.loads((self.run_root/'export-manifest.json').read_text())
        self.assertEqual(len(manifest['transports']),2)
        transport=next(row for row in manifest['transports'] if row['role']=='native-preparation')
        self.assertTrue(transport['provider_accounting_confirmed'])
        self.assertTrue(transport['provider_usage_complete'])
        self.assertTrue(transport['relay_scope_blocked'])
        self.assertEqual(transport['scope_block_reasons'],['phase_reference_input_budget_exhausted'])
        self.assertIsNone(transport['accounting_error'])
        self.assertEqual(transport['cash_billing_status'],'not_verified_by_transport')
        for row in manifest['files']:
            self.assertEqual(self.sha(self.run_root/row['path']),row['sha256'])
        self.assertEqual((self.ledger_dir/'events.jsonl').read_bytes(),self.raw)

    def test_complete_copy_with_unconfirmed_usage_stops_successor_without_export_error(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_relay=lambda relay:self.retained_dispatch(relay,usage_complete=False))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['stop_reason'],'relay_scope_usage_unconfirmed')
        self.assertFalse(report['blocks'][0]['protocol_complete'])
        self.assertFalse(report['blocks'][0]['provider_usage_complete'])
        self.assertEqual(report['blocks'][0]['transport_export_status'],'completed')
        self.assertEqual(report['blocks'][0]['evidence_export_status'],'completed')
        result=json.loads((self.run_root/'receipts/w-101-r1-result.json').read_text())
        self.assertNotIn('artifact_error',result)
        self.assertIsNone(report['ledger']['actual_added_cash_total'])

    def test_blocked_scope_cannot_advance_even_with_complete_preparation_and_usage(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_relay=lambda relay:self.retained_dispatch(relay,blocked=True))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['stop_reason'],'relay_scope_blocked')
        self.assertFalse(report['blocks'][0]['protocol_complete'])
        self.assertTrue(report['blocks'][0]['provider_usage_complete'])

    def test_blocked_receipt_keeps_complete_usage_but_independently_stops_without_scope_flag(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_relay=lambda relay:self.retained_dispatch(relay,
                receipt_decision='blocked',omit_scope_blocked=True))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['status'],'stopped')
        self.assertEqual(report['stop_reason'],'controller_completion_blocked')
        block=report['blocks'][0]
        self.assertTrue(block['provider_usage_complete'])
        self.assertFalse(block['relay_scope_blocked'])
        self.assertTrue(block['completion_receipt_blocked'])
        self.assertFalse(block['protocol_complete'])
        self.assertEqual(block['transport_export_status'],'completed')
        self.assertEqual(block['evidence_export_status'],'completed')
        self.assertIsNone(report['ledger']['actual_added_cash_total'])
        inventory=json.loads((self.run_root/'evidence/w-101-r1/transport-inventory.json').read_text())
        row=next(row for row in inventory['transports'] if row['role']=='native-preparation')
        self.assertTrue(row['provider_accounting_confirmed'])
        self.assertTrue(row['provider_usage_complete'])
        self.assertTrue(row['completion_receipt_blocked'])
        self.assertIsNone(row['accounting_error'])

    def test_blocked_receipt_with_complete_usage_does_not_replace_preparation_failure(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_preparation_status='capture_incomplete',
            fixture_relay=lambda relay:self.retained_dispatch(relay,blocked=True,receipt_decision='blocked'))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(report['stop_reason'],'preparation_incomplete')
        self.assertTrue(report['blocks'][0]['provider_usage_complete'])
        self.assertTrue(report['blocks'][0]['relay_scope_blocked'])
        self.assertTrue(report['blocks'][0]['completion_receipt_blocked'])
        self.assertEqual(self.calls,[('w-101',1)])

    def test_unknown_completion_decision_stays_unconfirmed_and_stops(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_relay=lambda relay:self.retained_dispatch(relay,receipt_decision='unrecognized'))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(report['stop_reason'],'relay_provider_accounting_unconfirmed')
        self.assertFalse(report['blocks'][0]['provider_usage_complete'])
        self.assertEqual(self.calls,[('w-101',1)])

    def test_blocked_receipt_cannot_bypass_immutable_completion_hash(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_relay=lambda relay:self.retained_dispatch(relay,receipt_decision='blocked',tamper=True))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(report['stop_reason'],'relay_immutable_completion_mismatch')
        self.assertFalse(report['blocks'][0]['provider_usage_complete'])
        self.assertTrue(report['blocks'][0]['completion_receipt_blocked'])
        self.assertEqual(report['blocks'][0]['transport_export_status'],'completed')
        self.assertEqual(self.calls,[('w-101',1)])

    def test_tampered_completion_is_exported_as_unconfirmed_and_stops_successor(self):
        self.driver.side_effect=lambda **kwargs:self.run_selected(**kwargs,
            fixture_relay=lambda relay:self.retained_dispatch(relay,tamper=True))
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['stop_reason'],'relay_immutable_completion_mismatch')
        self.assertFalse(report['blocks'][0]['provider_usage_complete'])
        self.assertEqual(report['blocks'][0]['transport_export_status'],'completed')
        self.assertIsNone(report['ledger']['actual_added_cash_total'])

    def test_export_failure_stops_later_blocks(self):
        with mock.patch.object(self.m,'_export_backend',side_effect=RuntimeError('/private/fixture')):
            report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['stop_reason'],'backend_evidence_export_failed')
        self.assertNotIn('/private/',json.dumps(report))

    def test_ledger_export_failure_preserves_attempt_and_refreshes_summary(self):
        original=self.m._snapshot_ledger
        def snapshot(ledger,target):
            if target.name.startswith('01-after'):
                self.status['journal_events']=99
                raise OSError('forced_export_failure')
            return original(ledger,target)
        with mock.patch.object(self.m,'_snapshot_ledger',side_effect=snapshot):
            report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[('w-101',1)])
        self.assertEqual(report['remaining_blocks_not_dispatched'],3)
        self.assertEqual(report['blocks'][0]['preparation_status'],'completed')
        self.assertEqual(report['blocks'][0]['dispatch_attempted'],True)
        self.assertEqual(report['blocks'][0]['evidence_export_status'],'pending_or_failed')
        self.assertEqual(report['ledger']['journal_events'],99)

    def test_preset_method_budget_failure_does_not_select_successor_blocks(self):
        original=self.run_selected
        def exhausted(*,run,**kwargs):
            result=original(run=run,**kwargs)
            if run:
                result['execution']['arms']['A']={'status':'budget_exhausted',
                    'failure_reason':'scope_output_budget_exhausted'}
                result['selected_execution_complete']=False
            return result
        self.driver.side_effect=exhausted
        report=self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,list(self.m.policy.BLOCK_ORDER))
        self.assertEqual(report['status'],'selected_execution_completed')

    def test_used_grant_cannot_be_resumed_under_a_new_output_identity(self):
        self.status.update(native_supplement2_attempts_reserved=1,native_supplement2_attempts_remaining=3)
        with self.assertRaisesRegex(ValueError,'fresh_complete_s2_grant_required'):
            self.m.run_batch(run=True,**self.kwargs)
        self.assertEqual(self.calls,[])
        self.assertFalse(self.run_root.exists())

    def test_raw_export_rejects_symlink_without_reading_target(self):
        source=self.root/'source'; source.mkdir()
        (source/'private-link').symlink_to(self.settings)
        with self.assertRaisesRegex(ValueError,'export_symlink_forbidden'):
            self.m._copy_tree(source,self.root/'export')

    def test_raw_export_rejects_hardlinks_without_copying_aliased_file(self):
        source=self.root/'source'; source.mkdir()
        os.link(self.settings,source/'aliased-input')
        with self.assertRaisesRegex(ValueError,'export_hardlink_forbidden'):
            self.m._copy_tree(source,self.root/'export')
        self.assertFalse((self.root/'export/aliased-input').exists())

    def test_export_reports_unconfirmed_usage_without_mislabeling_the_file_copy(self):
        state=self.root/'unsafe-state'; state.mkdir()
        folder=state/'relay'; folder.mkdir()
        profile=self.m.native.reader.load_profile()
        records=[{'provider_dispatch_started':True,'usage_complete':False,'usage':None,
            'status':'provider_request_started','completion_receipt':None}]
        (folder/'relay-state.json').write_text(json.dumps({'closed':True,'records':records,'scopes':{},
            'config_sha256':self.m.native.paired.digest(profile)}))
        instance=SimpleNamespace(state_root=state,all_relays=(SimpleNamespace(output=folder,
            profile=profile,records=records),))
        try:
            rows=self.m._export_backend(instance,self.root/'unsafe-export')
        except ValueError as error:
            self.fail('a copied audit with missing usage was mislabeled as export failure: '+str(error))
        self.assertEqual(len(rows),1)
        self.assertFalse(rows[0]['provider_usage_complete'])
        self.assertFalse(rows[0]['provider_accounting_confirmed'])
        self.assertEqual(rows[0]['accounting_error'],'relay_provider_accounting_unconfirmed')
        self.assertEqual((self.root/'unsafe-export/backend/relay/relay-state.json').read_bytes(),
                         (folder/'relay-state.json').read_bytes())


if __name__=='__main__':unittest.main()

