#!/usr/bin/env python3
"""Check, activate, or run the fixed P1-S2 development supplement.

Default ``check`` is read-only. ``activate`` writes only the separately approved
grant activation; ``run`` requires that activation and an entirely new run root.
Neither command retries, resumes a consumed native scope, or invokes arm B.

Run with the canonical Mac dependency venv's Python (tokenizers 0.22.2), passing
the reviewed native-settings.json and scope-specs.json plus their raw SHA-256s.
The settings identify Codex 0.153.0, Node, the pinned tokenizer, the existing
credential FILE, and both Python 3.10/sandbox-exec task environments. This entry
does not copy credential files, install dependencies, or change HOME/CODEX_HOME.
--runtime-root must identify this installed checkout; --run-root is a new,
private sibling under the existing runs directory. All evidence stays private.
Only the sanitized returned summary is printed; no upload/publish is performed.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import development_driver as driver
import preparation_policy as policy

native = driver.native
ROOT = native.ROOT
BATCH = native.controller_api.BATCH
HEX = re.compile(r'[a-f0-9]{64}\Z')


class WrapperError(ValueError):
    pass


def _new_ledger():
    # The inherited canonical-path rules remain in force. No alternate ledger.
    return native.controller_api._NonblockingBatchLedger(ROOT / BATCH['AUTH_RELATIVE'], repo_root=ROOT)


def _save(path, value):
    raw=(native.paired.canonical(value)+'\n').encode()
    _write_bytes(path, raw)


def _write_bytes(path, raw):
    with Path(path).open('xb') as stream:
        os.chmod(path,0o600); stream.write(raw); stream.flush(); os.fsync(stream.fileno())


def _hash(path):
    return hashlib.sha256(BATCH['regular_bytes'](path)).hexdigest()


def _code(value, fallback):
    return value if isinstance(value,str) and re.fullmatch(r'[a-z][a-z0-9_]{0,100}',value) else fallback


def _summary_status(value):
    fields=('native_supplement2_attempts_reserved','native_supplement2_attempts_remaining',
        'method_units_reserved','method_units_remaining','journal_events','journal_head_sha256',
        'committed_cash_upper_bound','remaining_cash_capacity','actual_added_cash_total','budget_breach_observed')
    return {key:value[key] for key in fields if key in value}


def _venv_python_paths(task):
    """Validate the existing venv alias without treating other paths as aliases.

    python_workflow deliberately uses the venv entry to locate pinned packages;
    SandboxRunner executes its bound, real interpreter with -I/-S. Only terminal
    interpreter links are followed here, with every parent kept symlink-free.
    """
    if not isinstance(task,dict) or not isinstance(task.get('sandbox'),dict):
        raise WrapperError('venv_python_binding_required')
    alias=Path(native._absolute(task.get('python')))
    if alias.name not in ('python','python3','python3.10') or alias.parent.name!='bin':
        raise WrapperError('explicit_venv_python_required')
    native.paired.plain_path(alias.parent)
    venv=native.paired.plain_path(alias.parent.parent)
    configuration=native.paired.plain_path(venv/'pyvenv.cfg')
    if not configuration.is_file():raise WrapperError('explicit_venv_python_required')
    site=native.paired.plain_path(venv/'lib/python3.10/site-packages')
    sandbox=task['sandbox']
    dependencies=native.paired.plain_path(native._absolute(sandbox.get('dependencies')))
    expected=native.paired.plain_path(native._absolute(sandbox.get('python')))
    target=alias; seen=set()
    while target.is_symlink():
        native.paired.plain_path(target.parent)
        if target in seen:raise WrapperError('venv_python_alias_cycle')
        seen.add(target)
        linked=Path(os.readlink(target))
        linked=linked if linked.is_absolute() else target.parent/linked
        # Inspect before lexical '..' collapse can hide a linked directory.
        native.paired.plain_path(linked.parent)
        target=Path(os.path.abspath(linked))
    target=native.paired.plain_path(target)
    if (alias.resolve(strict=True)!=target or target!=expected or site!=dependencies or not dependencies.is_dir()
            or not target.is_file() or not os.access(target,os.X_OK)):
        raise WrapperError('venv_python_binding_mismatch')
    return (venv,alias,target,dependencies)


def _inputs(*,runtime_root,settings_path,settings_sha256,scope_specs_path,scope_specs_sha256,
            grant_sha256,run_root):
    if native.paired.plain_path(native._absolute(str(runtime_root))) != ROOT:
        raise WrapperError('canonical_runtime_root_required')
    run_root=native.paired.plain_path(native._absolute(str(run_root)),exists=False)
    if run_root.exists() or not run_root.parent.is_dir():
        raise WrapperError('fresh_s2_run_root_required')
    if run_root.is_relative_to(ROOT) or ROOT.is_relative_to(run_root):
        raise WrapperError('private_run_root_outside_runtime_required')
    paths={'settings':Path(settings_path),'scope_specs':Path(scope_specs_path),
           'grant':ROOT/policy.SUPPLEMENT_RELATIVE}
    expected={'settings':settings_sha256,'scope_specs':scope_specs_sha256,'grant':grant_sha256}
    for label,path in paths.items():
        if not isinstance(expected[label],str) or not HEX.fullmatch(expected[label]):
            raise WrapperError('explicit_reviewed_input_hashes_required')
        path=native.paired.plain_path(native._absolute(str(path))); paths[label]=path
        if run_root.is_relative_to(path) or path.is_relative_to(run_root):
            raise WrapperError('run_root_overlaps_reviewed_input')
        if _hash(path)!=expected[label]:
            raise WrapperError('reviewed_'+label+'_changed')
    settings=BATCH['read_json'](paths['settings'])
    protected=[]
    for key in ('credential_file','tokenizer_path','rawrag_upstream'):
        value=settings.get(key)
        if value is not None:
            protected.append(native.paired.plain_path(native._absolute(value),exists=False))
    for task in settings.get('tasks',{}).values():
        protected.extend(_venv_python_paths(task))
    for path in protected:
        if run_root.is_relative_to(path) or path.is_relative_to(run_root):
            raise WrapperError('run_root_overlaps_private_dependency_or_credential')
    profile=native.reader.load_preparation_profile()
    grant=BATCH['read_json'](paths['grant'])
    grants=grant.get('grants',[])
    if (len(grants)!=4 or [(g.get('task_id'),g.get('replicate')) for g in grants]!=list(policy.BLOCK_ORDER)
            or any(g.get('scope_id')!=policy.native_scope_id(g,g['replicate']) for g in grants)):
        raise WrapperError('exact_ordered_s2_grants_required')
    return {'paths':paths,'hashes':expected,'run_root':run_root,'profile':profile,'grants':grants}


def _arguments(context, task, replicate):
    label=f'{task}-r{replicate}'
    return {'settings_path':context['paths']['settings'],'scope_specs_path':context['paths']['scope_specs'],
        'profile_path':native.reader.PROFILE,'preparation_profile_path':native.reader.PREPARATION_PROFILE,
        'state_root':context['run_root']/('state-'+label),'output':context['run_root']/('output-'+label),
        'task_id':task,'replicate':replicate}


def _inspect(**kwargs):
    context=_inputs(**kwargs)
    ledger=_new_ledger(); status=ledger.status(); context['ledger']=ledger
    report={'schema_version':1,'kind':'p1-s2-wrapper-check','mode':'check','dispatch_ready':False,
        'activation_ready':False,'scientific_ready':False,'quality_scored':False,'selected_arms':['A','C','D'],
        'planned_arms':['A','B','C','D'],'planned_units':16,'selected_units':12,
        'block_order':[f'{task}-r{rep}' for task,rep in policy.BLOCK_ORDER],
        'reviewed_input_sha256':dict(context['hashes']),'preparation_revision':policy.REVISION,
        'ledger':_summary_status(status),'model_requests':0,'ledger_writes':0,'blockers':[]}
    if status.get('budget_breach_observed'):
        raise WrapperError('previous_budget_breach_blocks_dispatch')
    if not status.get('native_supplement2_active'):
        preview=ledger.activate_native_supplement2(expected_sha256=context['hashes']['grant'],run=False)
        report['activation_ready']=preview.get('activation_would_fit') is True
        report['blockers']=['explicit_s2_activation_required']
        return report,context
    if status.get('native_supplement2_sha256')!=context['hashes']['grant']:
        raise WrapperError('reviewed_s2_activation_required')
    if (status.get('native_supplement2_attempts_reserved')!=0
            or status.get('native_supplement2_attempts_remaining')!=4
            or status.get('method_units_reserved')!=0
            or status.get('native_supplement2_available_grants')!=context['grants']):
        raise WrapperError('fresh_complete_s2_grant_required')
    # Later blocks are deliberately ineligible until each predecessor's seal is
    # confirmed. Their ordinary preflight is performed immediately before use.
    checked=driver.run_selected(run=False,**_arguments(context,*policy.BLOCK_ORDER[0]))
    report['dispatch_ready']=checked.get('dispatch_ready') is True
    report['blockers']=[_code(code,'native_preflight_blocked') for code in checked.get('blockers',[])]
    return report,context


def activate_batch(**kwargs):
    report,context=_inspect(**kwargs)
    if not report['activation_ready']:
        raise WrapperError('new_explicit_s2_activation_required')
    activated=context['ledger'].activate_native_supplement2(expected_sha256=context['hashes']['grant'],run=True)
    return {'schema_version':1,'kind':'p1-s2-wrapper-activation','mode':'activate',
        'activation_performed':activated.get('activation_performed') is True,
        'dispatch_ready':False,'model_requests':0,'scientific_ready':False,
        'ledger':_summary_status(activated['status'])}


def _copy_file(source,target):
    # Byte copy, not JSON parse/re-serialization: integer spellings and hash
    # chain evidence are preserved, including integers above JavaScript 2**53.
    if source.is_symlink():raise WrapperError('export_symlink_forbidden')
    checked=source.lstat()
    if not stat.S_ISREG(checked.st_mode):raise WrapperError('export_regular_file_required')
    if checked.st_nlink!=1:raise WrapperError('export_hardlink_forbidden')
    descriptor=os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(descriptor,'rb') as original:
        before=os.fstat(original.fileno())
        if not stat.S_ISREG(before.st_mode):raise WrapperError('export_regular_file_required')
        if before.st_nlink!=1:raise WrapperError('export_hardlink_forbidden')
        if (checked.st_dev,checked.st_ino)!=(before.st_dev,before.st_ino):
            raise WrapperError('export_source_changed_during_copy')
        with target.open('xb') as copied:
            os.chmod(target,0o600)
            while True:
                chunk=original.read(1024*1024)
                if not chunk:break
                copied.write(chunk)
            copied.flush(); os.fsync(copied.fileno())
        after=os.fstat(original.fileno()); current=source.lstat()
        identity=lambda s:(s.st_dev,s.st_ino,s.st_nlink,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
        if identity(before)!=identity(after) or identity(after)!=identity(current):
            raise WrapperError('export_source_changed_during_copy')


def _copy_tree(source,target):
    if source.is_symlink():raise WrapperError('export_symlink_forbidden')
    if not source.is_dir():raise WrapperError('export_directory_required')
    target.mkdir(mode=0o700,parents=True)
    for child in sorted(source.iterdir()):
        if child.is_symlink():raise WrapperError('export_symlink_forbidden')
        if child.is_dir():_copy_tree(child,target/child.name)
        else:_copy_file(child,target/child.name)


def _export_backend(backend, target, *, preparation_profile=None):
    """Copy retained evidence and report usage qualification separately.

    A stopped scope is not a failed byte copy. Unconfirmed accounting is still
    a dispatch stop in run_batch; this function neither clears it nor verifies
    a cash invoice. Exceptions here describe an actual export failure.
    """
    state=native.paired.plain_path(backend.state_root)
    profiles={'native-preparation':native.paired.digest(preparation_profile if preparation_profile is not None
                                                       else native.reader.load_preparation_profile()),
              'method-reader':native.paired.digest(native.reader.load_profile())}
    transports=[]
    for relay in backend.all_relays:
        source=native.paired.plain_path(relay.output)
        if not source.is_relative_to(state):raise WrapperError('relay_audit_outside_backend_state')
        observed=BATCH['read_json'](source/'relay-state.json')
        profile_hash=native.paired.digest(relay.profile)
        role=next((name for name,value in profiles.items() if value==profile_hash),None)
        if role is None or observed.get('closed') is not True or observed.get('config_sha256')!=profile_hash:
            raise WrapperError('closed_exact_profile_relay_required')
        if any(row['role']==role for row in transports):raise WrapperError('duplicate_profile_transport')
        accounting_error=None
        try:
            _verify_relay_accounting(source,observed,relay.records)
            safe=True
        except (OSError,ValueError) as error:
            safe=False; accounting_error=_code(str(error),'relay_provider_accounting_unconfirmed')
        scopes=observed.get('scopes',{})
        blocked=[value for value in scopes.values() if isinstance(value,dict) and value.get('blocked') is True
                 ] if isinstance(scopes,dict) else []
        receipt_blocked=any(isinstance(record,dict)
            and isinstance(record.get('completion_receipt'),dict)
            and record['completion_receipt'].get('decision')=='blocked' for record in relay.records)
        transports.append({'role':role,'config_sha256':profile_hash,
            'path':(Path('backend')/source.relative_to(state)).as_posix(),
            'provider_dispatches':sum(r.get('provider_dispatch_started') is True for r in relay.records),
            'provider_accounting_confirmed':safe,'provider_usage_complete':safe,
            'accounting_error':accounting_error,'relay_scope_blocked':bool(blocked),
            'completion_receipt_blocked':receipt_blocked,
            'scope_block_reasons':sorted({_code(value.get('block_reason'),'unclassified_scope_block')
                                          for value in blocked}),
            'cash_billing_status':'not_verified_by_transport'})
    _copy_tree(state,target/'backend')
    _save(target/'transport-inventory.json',{'transports':transports,'visibility':'private_evidence'})
    return transports


def _verify_relay_accounting(source,observed,records):
    if observed.get('records')!=records:raise WrapperError('relay_audit_record_mismatch')
    scopes=observed.get('scopes',{})
    if (not isinstance(scopes,dict) or any(not isinstance(value,dict)
            or value.get('usage_complete') is not True for value in scopes.values())):
        raise WrapperError('relay_scope_usage_unconfirmed')
    for record in records:
        receipt=record.get('completion_receipt')
        if (record.get('status') in ('admission_pending','provider_request_started')
                or record.get('provider_dispatch_started') is not True
                or record.get('usage_complete') is not True
                or not native.controller_api._valid_provider_usage(record.get('usage'))
                or not isinstance(receipt,dict) or receipt.get('decision') not in ('continue','blocked')):
            raise WrapperError('relay_provider_accounting_unconfirmed')
        # The controller may block after a complete response (for example an
        # actual-token overshoot). That does not erase verified usage. Both
        # wrappers independently stop on any blocked receipt, even if a scope
        # summary's blocked flag is absent or false.
        dispatch=record.get('dispatch_id')
        if not isinstance(dispatch,str) or not BATCH['LABEL'].fullmatch(dispatch):
            raise WrapperError('relay_provider_accounting_unconfirmed')
        immutable=source/'dispatches'/(dispatch+'.json')
        expected=record.get('completion_record_sha256')
        if (not isinstance(expected,str) or not HEX.fullmatch(expected)
                or receipt.get('record_sha256')!=expected
                or _hash(immutable)!=expected):
            raise WrapperError('relay_immutable_completion_mismatch')
        value=BATCH['read_json'](immutable)
        if (value.get('dispatch_id')!=dispatch or value.get('usage')!=record['usage']
                or value.get('usage_complete') is not True or value.get('status')!='completed'
                or value.get('terminal_event')!='response.completed'):
            raise WrapperError('relay_immutable_completion_mismatch')


@contextmanager
def _controller_snapshot_lock(ledger):
    state=ledger.state_dir/'runtime-controller'
    if not state.exists():
        yield
        return
    path=native.paired.plain_path(state/'controller.lock')
    descriptor=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):raise WrapperError('unsafe_controller_snapshot_lock')
        try:fcntl.flock(descriptor,fcntl.LOCK_SH|fcntl.LOCK_NB)
        except BlockingIOError:raise WrapperError('controller_busy_during_export') from None
        yield
    finally:os.close(descriptor)


def _snapshot_ledger(ledger,target):
    target.mkdir(mode=0o700,parents=True)
    # Match the controller -> ledger lock order; acquire neither by creating it.
    with _controller_snapshot_lock(ledger),ledger._lock(write=False):
        for name,source in [('events.jsonl',ledger.journal),('HEAD.json',ledger.head_path)]:
            _copy_file(source,target/name)
        controller=ledger.state_dir/'runtime-controller'
        if controller.exists():
            folder=target/'runtime-controller'; folder.mkdir(mode=0o700)
            for name in ('events.jsonl','HEAD.json'):_copy_file(controller/name,folder/name)


def _protocol_stop(result, output, scope_id):
    if result.get('artifact_error'):return _code(result['artifact_error'],'evidence_export_failed')
    if result.get('cleanup_error') or result.get('backend_closed') is not True:return 'backend_close_unconfirmed'
    preparation=result.get('execution',{}).get('preparation',{})
    if preparation.get('status')!='completed':return 'preparation_incomplete'
    if result.get('error_code'):return _code(result['error_code'],'development_execution_failed')
    try:
        outcome=BATCH['read_json'](output/'block/preparation-outcome.json')
        confirmation=BATCH['read_json'](output/'block/preparation-confirmation.json')
        for value in (outcome,confirmation):
            if value.get('confirmed') is not True or value.get('scope_id')!=scope_id:
                return 'preparation_confirmation_unconfirmed'
            for key in ('checkpoint_sha256','sealed_checkpoint_sha256'):
                if not HEX.fullmatch(str(value.get(key,''))) or value[key]!=preparation.get(key):
                    return 'preparation_confirmation_binding_mismatch'
    except (OSError,ValueError):return 'preparation_confirmation_unavailable'
    arms=result.get('execution',{}).get('arms',{})
    baseline=arms.get('B',{})
    if (baseline.get('status')!='not_dispatched_dependency_blocked'
            or baseline.get('attempt_created') is not False or baseline.get('scope_reserved') is not False
            or baseline.get('model_requests')!=0):
        return 'fixed_baseline_deferral_unconfirmed'
    # Task tests, answers, quality scores and scientific effects are not gates.
    # The native driver reports completed execution even for a failed task test.
    measurable=native.paired.EXPERIMENT['TERMINAL_STATUSES']-{'capture_incomplete','prelude_failed'}
    if any(arms.get(arm,{}).get('status') not in measurable for arm in driver.SELECTED_ARMS):
        return 'method_protocol_incomplete'
    return None


def _manifest(run_root,transports):
    files=[]
    for path in sorted(run_root.rglob('*')):
        if path.is_symlink():raise WrapperError('export_symlink_forbidden')
        if not path.is_file():continue
        if path.stat().st_nlink!=1:raise WrapperError('export_hardlink_forbidden')
        digest=hashlib.sha256()
        with path.open('rb') as stream:
            for chunk in iter(lambda:stream.read(1024*1024),b''):digest.update(chunk)
        files.append({'path':path.relative_to(run_root).as_posix(),'sha256':digest.hexdigest(),'bytes':path.stat().st_size})
    _save(run_root/'export-manifest.json',{'schema_version':1,'kind':'p1-s2-private-evidence-export',
        'visibility':'private_evidence','publication_performed':False,'scientific_ready':False,
        'transports':transports,'files':files,'ledger_representation':'original raw bytes'})


def run_batch(*,run=False,**kwargs):
    if type(run) is not bool:raise WrapperError('explicit_run_boolean_required')
    report,context=_inspect(**kwargs)
    if not run:return report
    if not report['dispatch_ready']:
        return {**report,'mode':'run','status':'not_dispatched_preflight_blocked'}
    root=context['run_root']; root.mkdir(mode=0o700)
    (root/'receipts').mkdir(mode=0o700)
    _save(root/'start-receipt.json',{'started_at_utc':datetime.now(timezone.utc).isoformat(),
        'reviewed_input_sha256':context['hashes'],'block_order':report['block_order'],
        'retry_permitted':False,'visibility':'private_evidence'})
    terminal={**report,'kind':'p1-s2-wrapper-execution','mode':'run','status':'stopped',
        'model_requests':None,'ledger_writes':None,'blocks':[],'stop_reason':None,
        'remaining_blocks_not_dispatched':4,'scientific_ready':False}
    transports=[]; ledger=context['ledger']
    try:
        _snapshot_ledger(ledger,root/'evidence/ledger/00-before')
        for index,(task,rep) in enumerate(policy.BLOCK_ORDER):
            label=f'{task}-r{rep}'; args=_arguments(context,task,rep)
            for name,path in context['paths'].items():
                if _hash(path)!=context['hashes'][name]:raise WrapperError('reviewed_'+name+'_changed')
            checked=driver.run_selected(run=False,**args)
            _save(root/'receipts'/(label+'-preflight.json'),checked)
            if not checked.get('dispatch_ready'):
                terminal['stop_reason']='block_preflight_failed'; break
            exported=[]; export_completed=False
            def export(backend):
                nonlocal export_completed
                for row in _export_backend(backend,root/'evidence'/label):
                    exported.append({**row,'block':label,'path':f'evidence/{label}/'+row['path']})
                export_completed=True
            block={'block':label,'dispatch_attempted':True,'preparation_status':'pending_or_unknown',
                'protocol_complete':False,'evidence_export_status':'pending_or_failed','quality_scored':False,
                'transport_export_status':'pending_or_failed','provider_usage_complete':None,
                'relay_scope_blocked':None,'completion_receipt_blocked':None,
                'cash_billing_status':'not_verified_by_transport'}
            _save(root/'receipts'/(label+'-dispatch-attempted.json'),block)
            terminal['blocks'].append(block)
            terminal['remaining_blocks_not_dispatched']=len(policy.BLOCK_ORDER)-len(terminal['blocks'])
            result=driver.run_selected(run=True,**args,on_backend_closed=export)
            block['preparation_status']=_code(result.get('execution',{}).get('preparation',{}).get('status'),'unknown')
            transports.extend(exported)
            block.update(transport_export_status='completed' if export_completed else 'pending_or_failed',
                provider_usage_complete=all(row['provider_usage_complete'] is True for row in exported) if exported else None,
                relay_scope_blocked=any(row['relay_scope_blocked'] is True for row in exported) if exported else None,
                completion_receipt_blocked=any(row.get('completion_receipt_blocked',False) is True
                                               for row in exported) if exported else None)
            _save(root/'receipts'/(label+'-result.json'),result)
            if args['output'].exists():_copy_tree(args['output'],root/'evidence'/label/'output')
            _snapshot_ledger(ledger,root/'evidence/ledger'/f'{index+1:02d}-after-{label}')
            reason=_protocol_stop(result,args['output'],context['grants'][index]['scope_id'])
            # Export completeness is not permission to continue. Preserve a
            # preparation failure as primary, while retaining every transport
            # qualification and blocked scope in the manifest and inventory.
            if reason is None:
                reason=next((_code(row['accounting_error'],'relay_provider_accounting_unconfirmed')
                    for row in exported if row['provider_accounting_confirmed'] is not True),None)
            if reason is None and block['relay_scope_blocked'] is True:
                reason='relay_scope_blocked'
            if reason is None and block['completion_receipt_blocked'] is True:
                reason='controller_completion_blocked'
            if reason is None and {row['role'] for row in exported}!={'native-preparation','method-reader'}:
                reason='complete_dual_transport_export_required'
            status=ledger.status()
            if status.get('budget_breach_observed'):reason='previous_budget_breach_blocks_dispatch'
            block.update(protocol_complete=reason is None,evidence_export_status=(
                'pending_or_failed' if result.get('artifact_error') or not export_completed else 'completed'))
            terminal['ledger']=_summary_status(status)
            if reason:terminal['stop_reason']=reason; break
        else:terminal['status']='selected_execution_completed'
    except Exception as error:
        terminal['stop_reason']=_code(str(error),'wrapper_execution_or_export_failed')
    finally:
        try:terminal['ledger']=_summary_status(ledger.status())
        except Exception:
            terminal.update(status='stopped',ledger_refresh_status='unconfirmed')
            terminal['stop_reason']=terminal['stop_reason'] or 'final_ledger_read_unconfirmed'
    try:
        _save(root/'wrapper-result.json',terminal)
        _manifest(root,transports)
    except Exception:
        terminal.update(status='stopped',stop_reason='final_evidence_manifest_failed')
    return terminal


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command',choices=('check','activate','run'),nargs='?',default='check')
    for name in ('runtime-root','settings','settings-sha256','scope-specs','scope-specs-sha256','grant-sha256','run-root'):
        parser.add_argument('--'+name,required=True)
    args=parser.parse_args(argv)
    kwargs={'runtime_root':args.runtime_root,'settings_path':args.settings,'settings_sha256':args.settings_sha256,
        'scope_specs_path':args.scope_specs,'scope_specs_sha256':args.scope_specs_sha256,
        'grant_sha256':args.grant_sha256,'run_root':args.run_root}
    os.umask(0o077)
    try:
        result=activate_batch(**kwargs) if args.command=='activate' else run_batch(run=args.command=='run',**kwargs)
        print(native.paired.canonical(result),flush=True)
        return 0 if (args.command=='check' or result.get('activation_performed') is True
                     or result.get('status')=='selected_execution_completed') else 2
    except Exception as error:
        print(native.paired.canonical({'status':'blocked','error_code':_code(str(error),'invalid_s2_wrapper_input'),
            'details_not_reported':True,'scientific_ready':False}),flush=True)
        return 2


if __name__=='__main__':raise SystemExit(main())
