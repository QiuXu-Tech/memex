"""One proposed S3 development block. Configuration never grants permission.

This module is deliberately standalone for hash-bound runpy/permit loading.
The numerical allocations match S2, but the revision, identity, workspace I/O
policy and independent user-approval record are distinct. No provider calls,
ledger writes or approved artifacts are produced by these pure helpers.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re

REVISION = 'p1-native-preparation-s3'
PROPOSAL_ID = 'P1-S3-20261129'
SUPPLEMENT_ID = 'p1-20261129-native-preparation-supplement3'
SUPPLEMENT_RELATIVE = 'docs/research/p1-evidence-verification/artifacts/authorized-batch1/native-preparation-supplement3.json'
PROFILE_RELATIVE = 'scripts/paper1/deepseek-native-preparation-s3-profile.json'
APPROVAL_RELATIVE = 'docs/research/p1-evidence-verification/artifacts/native-supplement-03/user-approval.json'
SUPPLEMENT_EVENT = 'native_supplement3_activated'
CONFIRM_EVENT = 'native_preparation_confirmed'
PROFILE_KIND = 'p1-deepseek-native-preparation-profile'
WORKSPACE_IO_POLICY = 'bounded-pages-exact-text-v1'
BLOCK_ORDER = (('w-101', 1),)
METHOD_UNITS = ('w-101:A:1', 'w-101:C:1', 'w-101:D:1')
SCOPE_CASH_FEN = 400
METHOD_CASH_FEN = 320
PROVIDER_LAST_REQUEST_CASH_FEN = 300
PRIOR_JOURNAL_EVENTS = 96
PRIOR_COMMITTED_CASH_FEN = 1980
NATIVE_LIMITS = {'generation_start': 18, 'compaction_start': 2,
    'test_execution': 6, 'public_tool_call': 64, 'wall_seconds': 1200}
PHASE_LIMITS = {
    'prelude': {'generation_start': 16, 'compaction_start': 0, 'http': 16,
        'reference_input_tokens': 262144, 'known_input_tokens': 262144,
        'output_tokens': 8192, 'public_tool_call': 54, 'wall_seconds': 900},
    'extraction': {'generation_start': 2, 'compaction_start': 0, 'http': 2,
        'reference_input_tokens': 65536, 'known_input_tokens': 65536,
        'output_tokens': 4096, 'public_tool_call': 8, 'wall_seconds': 120},
    'compaction': {'generation_start': 0, 'compaction_start': 2, 'http': 2,
        'reference_input_tokens': 65536, 'known_input_tokens': 65536,
        'output_tokens': 4096, 'public_tool_call': 2, 'wall_seconds': 150},
    'seal': {'generation_start': 0, 'compaction_start': 0, 'http': 0,
        'reference_input_tokens': 0, 'known_input_tokens': 0,
        'output_tokens': 0, 'public_tool_call': 0, 'wall_seconds': 30},
}
OPERATION_PHASE = {'capture_parent': 'prelude', 'prime_D': 'extraction', 'compact_parent': 'compaction'}
PROFILE_OVERRIDES = {'kind': PROFILE_KIND, 'preparation_revision': REVISION,
    'workspace_io_policy': WORKSPACE_IO_POLICY,
    'max_model_input_tokens': 393216, 'max_model_output_tokens': 16384,
    'max_http_dispatches': 20, 'reference_input_token_limit': 393216,
    'scope': 'P1-S3 native preparation only; common A/C/D reader unchanged; activated grant required'}


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def native_profile(common_profile):
    value = copy.deepcopy(common_profile)
    value.update(PROFILE_OVERRIDES)
    value['phase_limits'] = copy.deepcopy(PHASE_LIMITS)
    value['common_reader_config_sha256'] = digest(common_profile)
    return value


def validate_profile(profile, common_profile):
    if canonical(profile) != canonical(native_profile(common_profile)):
        raise ValueError('invalid_s3_preparation_profile')
    return profile


def scope_usage_envelope(relay_sha256):
    """Known-input threshold plus a separately reserved final-request cushion.

    A provider response can exceed the known-input threshold. Its immutable
    completion must then block further dispatch; this is not a claim of a hard
    provider-token ceiling. All HTTP calls also consume public_tool_call slots.
    """
    if not isinstance(relay_sha256, str) or not re.fullmatch(r'[a-f0-9]{64}', relay_sha256):
        raise ValueError('invalid_s3_relay_binding')
    return {'kind': 'deepseek-native-preparation-s3-envelope-v1',
        'preparation_revision': REVISION, 'workspace_io_policy': WORKSPACE_IO_POLICY,
        'phase_limits_sha256': digest(PHASE_LIMITS), 'relay_source_sha256': relay_sha256,
        'max_input_tokens': 393216, 'max_output_tokens': 16384,
        'max_http_dispatches': 20, 'scope_upper_bound_cny': '4.00'}


def native_scope_id(task, replicate):
    keys = ('task_id', 'project_id', 'public_sha256', 'taskpack_public_sha256')
    if (not isinstance(task, dict) or any(k not in task for k in keys)
            or task['task_id'] != 'w-101' or task['project_id'] != 'pallets/flask'
            or type(replicate) is not int or replicate != 1
            or any(not isinstance(task[k], str) or not re.fullmatch(r'[a-f0-9]{64}', task[k])
                   for k in ('public_sha256', 'taskpack_public_sha256'))):
        raise ValueError('invalid_s3_native_identity')
    bound = {k: task[k] for k in keys}
    return 'p1-native-s3-' + digest({'revision': REVISION, 'task': bound, 'replicate': replicate,
        'workspace_io_policy': WORKSPACE_IO_POLICY})[:24]


S3_REVISION = REVISION
make_profile = native_profile
scope_id = native_scope_id
