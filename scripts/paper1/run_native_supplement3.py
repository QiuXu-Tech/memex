#!/usr/bin/env python3
"""Inspect, separately activate, or run the one-block P1-S3 repair canary.

The default check is read-only. An unapproved candidate cannot activate or run.
S3 has its own native identity and approval; no S2 scope is retried. It shares
the original canonical journal and existing unused method units. Exactly one
w-101/r1 preparation may lead to A/C/D in the same backend/helper lifetime.
B remains planned and unscored. No subsequent block is dispatched.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import run_native_supplement2 as evidence
import preparation_policy_s3 as policy

driver = evidence.driver
native = driver.native
ROOT = native.ROOT
BATCH = evidence.BATCH
WrapperError = evidence.WrapperError


def _new_ledger():
    return native.controller_api._NonblockingBatchLedger(ROOT / BATCH['AUTH_RELATIVE'], repo_root=ROOT)


def _summary_status(value):
    fields = ('native_supplement3_attempts_reserved', 'native_supplement3_attempts_remaining',
        'method_units_reserved', 'method_units_remaining', 'journal_events', 'journal_head_sha256',
        'committed_cash_upper_bound', 'remaining_cash_capacity', 'actual_added_cash_total', 'budget_breach_observed')
    return {key: value[key] for key in fields if key in value}


def _inputs(*, runtime_root, settings_path, settings_sha256, scope_specs_path, scope_specs_sha256,
            grant_sha256, run_root):
    if native.paired.plain_path(native._absolute(str(runtime_root))) != ROOT:
        raise WrapperError('canonical_runtime_root_required')
    run_root = native.paired.plain_path(native._absolute(str(run_root)), exists=False)
    if run_root.exists() or not run_root.parent.is_dir():
        raise WrapperError('fresh_s3_run_root_required')
    if run_root.is_relative_to(ROOT) or ROOT.is_relative_to(run_root):
        raise WrapperError('private_run_root_outside_runtime_required')
    paths = {'settings': Path(settings_path), 'scope_specs': Path(scope_specs_path),
        'grant': ROOT / policy.SUPPLEMENT_RELATIVE, 'profile': ROOT / policy.PROFILE_RELATIVE}
    expected = {'settings': settings_sha256, 'scope_specs': scope_specs_sha256, 'grant': grant_sha256}
    for label in ('settings', 'scope_specs', 'grant'):
        if not isinstance(expected[label], str) or not evidence.HEX.fullmatch(expected[label]):
            raise WrapperError('explicit_reviewed_input_hashes_required')
        path = native.paired.plain_path(native._absolute(str(paths[label])))
        paths[label] = path
        if run_root.is_relative_to(path) or path.is_relative_to(run_root):
            raise WrapperError('run_root_overlaps_reviewed_input')
        if evidence._hash(path) != expected[label]:
            raise WrapperError('reviewed_' + label + '_changed')
    paths['profile'] = native.paired.plain_path(paths['profile'])
    profile = native.reader.load_preparation_profile(paths['profile'])
    policy.validate_profile(profile, native.reader.load_profile())
    expected['profile'] = evidence._hash(paths['profile'])
    settings = BATCH['read_json'](paths['settings'])
    protected = []
    for key in ('credential_file', 'tokenizer_path', 'rawrag_upstream'):
        if settings.get(key) is not None:
            protected.append(native.paired.plain_path(native._absolute(settings[key]), exists=False))
    for task in settings.get('tasks', {}).values():
        protected.extend(evidence._venv_python_paths(task))
    for path in protected:
        if run_root.is_relative_to(path) or path.is_relative_to(run_root):
            raise WrapperError('run_root_overlaps_private_dependency_or_credential')
    grant = BATCH['read_json'](paths['grant'])
    grants = grant.get('grants', [])
    if (len(grants) != 1 or [(g.get('task_id'), g.get('replicate')) for g in grants] != [('w-101', 1)]
            or grants[0].get('scope_id') != policy.native_scope_id(grants[0], 1)):
        raise WrapperError('exact_ordered_s3_grant_required')
    if grant.get('workspace_io_policy') != policy.WORKSPACE_IO_POLICY:
        raise WrapperError('s3_workspace_io_policy_required')
    return {'paths': paths, 'hashes': expected, 'run_root': run_root,
            'profile': profile, 'grant': grant, 'grants': grants}


def _arguments(context):
    return {'settings_path': context['paths']['settings'], 'scope_specs_path': context['paths']['scope_specs'],
        'profile_path': native.reader.PROFILE, 'preparation_profile_path': context['paths']['profile'],
        'workspace_io_policy': policy.WORKSPACE_IO_POLICY,
        'state_root': context['run_root'] / 'state-w-101-r1',
        'output': context['run_root'] / 'output-w-101-r1', 'task_id': 'w-101', 'replicate': 1}


def _inspect(**kwargs):
    context = _inputs(**kwargs)
    ledger = _new_ledger(); status = ledger.status(); context['ledger'] = ledger
    report = {'schema_version': 1, 'kind': 'p1-s3-wrapper-check', 'mode': 'check',
        'dispatch_ready': False, 'activation_ready': False, 'scientific_ready': False,
        'quality_scored': False, 'study_phase': 'development', 'selected_arms': ['A', 'C', 'D'],
        'planned_arms': ['A', 'B', 'C', 'D'], 'planned_units': 4, 'selected_units': 3,
        'original_planned_development_units': 16, 'block_order': ['w-101-r1'],
        'reviewed_input_sha256': dict(context['hashes']), 'preparation_revision': policy.REVISION,
        'workspace_io_policy': policy.WORKSPACE_IO_POLICY,
        'ledger': _summary_status(status), 'model_requests': 0, 'ledger_writes': 0, 'blockers': []}
    if status.get('budget_breach_observed'):
        raise WrapperError('previous_budget_breach_blocks_dispatch')
    grant = context['grant']
    if grant.get('execution_authorized') is not True or not isinstance(grant.get('approval'), dict):
        report['blockers'] = ['explicit_s3_approval_required']
        return report, context
    if BATCH['fen'](status['remaining_cash_capacity']) < 1360:
        report['blockers'] = ['whole_s3_block_cash_envelope_does_not_fit']
        return report, context
    if not status.get('native_supplement3_active'):
        preview = ledger.activate_native_supplement3(expected_sha256=context['hashes']['grant'], run=False)
        report['activation_ready'] = preview.get('activation_would_fit') is True
        report['blockers'] = ['explicit_s3_activation_required']
        return report, context
    if status.get('native_supplement3_sha256') != context['hashes']['grant']:
        raise WrapperError('reviewed_s3_activation_required')
    if (status.get('native_supplement3_attempts_reserved') != 0
            or status.get('native_supplement3_attempts_remaining') != 1
            or status.get('method_units_reserved') != 0
            or status.get('native_supplement3_available_grants') != context['grants']):
        raise WrapperError('fresh_complete_s3_grant_required')
    checked = driver.run_selected(run=False, **_arguments(context))
    report['dispatch_ready'] = checked.get('dispatch_ready') is True
    report['blockers'] = [evidence._code(code, 'native_preflight_blocked') for code in checked.get('blockers', [])]
    return report, context


def activate_batch(**kwargs):
    report, context = _inspect(**kwargs)
    if 'explicit_s3_approval_required' in report['blockers']:
        raise WrapperError('explicit_s3_approval_required')
    if not report['activation_ready']:
        raise WrapperError('new_explicit_s3_activation_required')
    activated = context['ledger'].activate_native_supplement3(expected_sha256=context['hashes']['grant'], run=True)
    return {'schema_version': 1, 'kind': 'p1-s3-wrapper-activation', 'mode': 'activate',
        'activation_performed': activated.get('activation_performed') is True,
        'dispatch_ready': False, 'model_requests': 0, 'scientific_ready': False,
        'ledger': _summary_status(activated['status'])}


def _manifest(root, transports):
    files = []
    for path in sorted(root.rglob('*')):
        if path.is_symlink():
            raise WrapperError('export_symlink_forbidden')
        if not path.is_file():
            continue
        if path.stat().st_nlink != 1:
            raise WrapperError('export_hardlink_forbidden')
        digest = hashlib.sha256()
        with path.open('rb') as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(chunk)
        files.append({'path': path.relative_to(root).as_posix(),
                      'sha256': digest.hexdigest(), 'bytes': path.stat().st_size})
    evidence._save(root / 'export-manifest.json', {'schema_version': 1,
        'kind': 'p1-s3-private-evidence-export', 'visibility': 'private_evidence',
        'publication_performed': False, 'scientific_ready': False,
        'transports': transports, 'files': files, 'ledger_representation': 'original raw bytes'})


def run_batch(*, run=False, **kwargs):
    if type(run) is not bool:
        raise WrapperError('explicit_run_boolean_required')
    report, context = _inspect(**kwargs)
    if not run:
        return report
    if not report['dispatch_ready']:
        return {**report, 'mode': 'run', 'status': 'not_dispatched_preflight_blocked'}
    root = context['run_root']; root.mkdir(mode=0o700)
    (root / 'receipts').mkdir(mode=0o700)
    evidence._save(root / 'start-receipt.json', {'started_at_utc': datetime.now(timezone.utc).isoformat(),
        'reviewed_input_sha256': context['hashes'], 'block_order': ['w-101-r1'],
        'retry_permitted': False, 'automatic_expansion_permitted': False, 'visibility': 'private_evidence'})
    terminal = {**report, 'kind': 'p1-s3-wrapper-execution', 'mode': 'run', 'status': 'stopped',
        'model_requests': None, 'ledger_writes': None, 'blocks': [], 'stop_reason': None,
        'remaining_blocks_not_dispatched': 1}
    ledger = context['ledger']; transports = []; exported = []; export_completed = False
    args = _arguments(context)
    try:
        evidence._snapshot_ledger(ledger, root / 'evidence/ledger/00-before')
        for label, path in context['paths'].items():
            if evidence._hash(path) != context['hashes'][label]:
                raise WrapperError('reviewed_' + label + '_changed')
        checked = driver.run_selected(run=False, **args)
        evidence._save(root / 'receipts/w-101-r1-preflight.json', checked)
        if not checked.get('dispatch_ready'):
            terminal['stop_reason'] = 'block_preflight_failed'
        else:
            def export(backend):
                nonlocal export_completed
                rows = evidence._export_backend(backend, root / 'evidence/w-101-r1',
                                                preparation_profile=context['profile'])
                exported.extend({**row, 'block': 'w-101-r1',
                    'path': 'evidence/w-101-r1/' + row['path']} for row in rows)
                export_completed = True

            block = {'block': 'w-101-r1', 'dispatch_attempted': True,
                'preparation_status': 'pending_or_unknown', 'protocol_complete': False,
                'evidence_export_status': 'pending_or_failed', 'quality_scored': False,
                'transport_export_status': 'pending_or_failed', 'provider_usage_complete': None,
                'relay_scope_blocked': None, 'completion_receipt_blocked': None,
                'cash_billing_status': 'not_verified_by_transport'}
            terminal['blocks'].append(block); terminal['remaining_blocks_not_dispatched'] = 0
            evidence._save(root / 'receipts/w-101-r1-dispatch-attempted.json', block)
            result = driver.run_selected(run=True, **args, on_backend_closed=export)
            block['preparation_status'] = evidence._code(
                result.get('execution', {}).get('preparation', {}).get('status'), 'unknown')
            transports.extend(exported)
            block.update(transport_export_status='completed' if export_completed else 'pending_or_failed',
                provider_usage_complete=all(row['provider_usage_complete'] is True for row in exported) if exported else None,
                relay_scope_blocked=any(row['relay_scope_blocked'] is True for row in exported) if exported else None,
                completion_receipt_blocked=any(row.get('completion_receipt_blocked', False) is True
                                               for row in exported) if exported else None)
            evidence._save(root / 'receipts/w-101-r1-result.json', result)
            if args['output'].exists():
                evidence._copy_tree(args['output'], root / 'evidence/w-101-r1/output')
            evidence._snapshot_ledger(ledger, root / 'evidence/ledger/01-after-w-101-r1')
            reason = evidence._protocol_stop(result, args['output'], context['grants'][0]['scope_id'])
            if reason is None and any(result.get('execution', {}).get('arms', {}).get(arm, {}).get('status')
                                      != 'completed' for arm in ('A', 'C', 'D')):
                # S3 is a protocol canary: even the final arm must complete.
                # A completed run with failed task tests remains admissible.
                reason = 'method_protocol_incomplete'
            if reason is None:
                reason = next((evidence._code(row['accounting_error'], 'relay_provider_accounting_unconfirmed')
                    for row in exported if row['provider_accounting_confirmed'] is not True), None)
            if reason is None and block['relay_scope_blocked'] is True:
                reason = 'relay_scope_blocked'
            if reason is None and block['completion_receipt_blocked'] is True:
                reason = 'controller_completion_blocked'
            if reason is None and {row['role'] for row in exported} != {'native-preparation', 'method-reader'}:
                reason = 'complete_dual_transport_export_required'
            status = ledger.status()
            if status.get('budget_breach_observed'):
                reason = 'previous_budget_breach_blocks_dispatch'
            block.update(protocol_complete=reason is None, evidence_export_status=(
                'pending_or_failed' if result.get('artifact_error') or not export_completed else 'completed'))
            terminal.update(ledger=_summary_status(status), stop_reason=reason,
                            status='selected_execution_completed' if reason is None else 'stopped')
    except Exception as error:
        terminal['stop_reason'] = evidence._code(str(error), 'wrapper_execution_or_export_failed')
    finally:
        try:
            terminal['ledger'] = _summary_status(ledger.status())
        except Exception:
            terminal.update(status='stopped', ledger_refresh_status='unconfirmed')
            terminal['stop_reason'] = terminal['stop_reason'] or 'final_ledger_read_unconfirmed'
    try:
        evidence._save(root / 'wrapper-result.json', terminal)
        _manifest(root, transports)
    except Exception:
        terminal.update(status='stopped', stop_reason='final_evidence_manifest_failed')
    return terminal


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('check', 'activate', 'run'), nargs='?', default='check')
    for name in ('runtime-root', 'settings', 'settings-sha256', 'scope-specs', 'scope-specs-sha256',
                 'grant-sha256', 'run-root'):
        parser.add_argument('--' + name, required=True)
    args = parser.parse_args(argv)
    kwargs = {'runtime_root': args.runtime_root, 'settings_path': args.settings,
        'settings_sha256': args.settings_sha256, 'scope_specs_path': args.scope_specs,
        'scope_specs_sha256': args.scope_specs_sha256, 'grant_sha256': args.grant_sha256, 'run_root': args.run_root}
    os.umask(0o077)
    try:
        result = activate_batch(**kwargs) if args.command == 'activate' else run_batch(run=args.command == 'run', **kwargs)
        print(native.paired.canonical(result), flush=True)
        return 0 if (args.command == 'check' or result.get('activation_performed') is True
                     or result.get('status') == 'selected_execution_completed') else 2
    except Exception as error:
        print(native.paired.canonical({'status': 'blocked', 'error_code': evidence._code(str(error), 'invalid_s3_wrapper_input'),
            'details_not_reported': True, 'scientific_ready': False}), flush=True)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
