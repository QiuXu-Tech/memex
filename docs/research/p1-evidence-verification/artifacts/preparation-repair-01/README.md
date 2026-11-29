# Offline preparation repair and explicit S3 workspace protocol

This work starts from upstream commit `2bc3be3f51dace9bc3fab7adacc365f41eead05c`.
It contains an offline diagnosis, an opt-in tool protocol, and regression evidence.
It does not activate S3, make a provider request, create a native checkpoint, or
change the historical S2 result, ledger, grant, or cash reservation.

## Observed cause

The preserved S2 host trace contains 15 public tool calls: one listing, thirteen
reads and one write. There is no test execution or review request. The write's
expected file hash was correct, but its byte range `7660..7780` began inside the
identifier `template_folder`, which occupied bytes `7650..7665`. Applying the
actual requested splice to the original public source reproduces the preserved
edited file byte for byte. The original source parses; the edited source raises
`SyntaxError: positional argument follows keyword argument`. Parsing is an
offline syntax check and does not execute the project.

Eight subsequent reads requested only 300, 500, 420, 200, 60, 20, 10 and 6 bytes.
These followed the corrupting edit. The earlier failure attribution to repeated
fragment reads is therefore incomplete: an incorrect hand-selected edit span
triggered those reads. The old tool correctly applied its documented byte-range
contract; its hash guard could not establish that the selected span expressed the
intended edit.

[`root-cause-summary.json`](root-cause-summary.json) records the original and
preserved file hashes, exact private evidence member names, counts and syntax
observation. It includes no task solution or raw conversation. The original
private archive remains the evidence source and has not been rewritten.

## Why the protocol is common to all forks

Two existing, frozen evidence artifacts establish the pinned host behavior:

| Evidence | SHA-256 |
| --- | --- |
| `artifacts/remaining-completion-01/host-schema-check.json` | `f6e8d5a774721f4713d405b68d073fa290dc95ee973a755e3fb23088e1b21dea` |
| `artifacts/native-wire-routing-01/host-lifecycle-routing.json` | `65cfa2b2a018ff2b7a20f4f625a88d82c851c1ae1d89432697f4a525c9e20a9b` |

The first is an actual schema export from `codex-cli 0.153.0`: `dynamicTools` is
available on `ThreadStartParams`, but absent from `ThreadResumeParams`,
`ThreadForkParams` and `TurnStartParams`. The second inspects pinned Codex commit
`41e22fee981a63b3698df7ed36bad393cda24715`: retained `SessionMeta` supplies the
dynamic tools to resumed and forked sessions.

Changing preparation tools alone while leaving a method broker on the old
contract would therefore create a schema mismatch. S3 explicitly revises the
common workspace protocol used by preparation and every fork. The implementation
checks the same schema for A, B, C and D brokers; this is a contract check and does
not admit B. The current S3 proposal permits only A/C/D. The common reader model
and numerical budgets remain unchanged. This is a protocol revision relative to
S2, and cannot be described as keeping the method tool interface unchanged.

## Explicit configuration and behavior

The new constructor keyword is:

```python
workspace_io_policy="bounded-pages-exact-text-v1"
```

Both `NativeBackend` and `PublicWorkspace` accept it. `None` is the default.
NativeBackend requires this explicit value to match the S3 preparation profile's
`workspace_io_policy` field. A S3 profile without the explicit setting, or a S2
profile with the new setting, is rejected before a backend state directory is
created. Preparation context and method checkpoint/context must carry the same
policy. S3 revision and scope IDs remain distinct from S2.

The unchanged default and S2 paths retain the old tool descriptions, byte-range
write behavior, read `limit` parameter and session metadata shape. The new common
contract has the following behavior:

- `read_file` accepts `path` and `offset`. The broker chooses a page up to the
  existing 4,000-byte cap and remaining source-byte budget. It returns the full
  file hash and the next byte offset, trimming only at a UTF-8 boundary.
- A request beginning inside a page already returned for the same path and file
  hash returns `already_returned`, the prior event ID and next offset, without
  emitting that text again. It still consumes the public-tool and source-open
  call budgets and passes through normal admission. A changed file hash makes
  the earlier page reference inapplicable.
- A page that cannot advance because the remaining byte allocation cannot hold
  the next UTF-8 character fails explicitly; it cannot report success with an
  unchanged `next_offset`.
- `write_file` requires `path`, `content`, `expected_sha256` and `old_text`.
  Existing files require a matching current hash and exactly one literal match.
  Zero matches, overlapping multiple matches, stale hashes and guessed `range`
  arguments fail before mutation. Empty `old_text` is allowed only for an empty
  file; new files require both the expected hash and old text to be null.
- Existing path, symlink, file-size, write-byte, authorization and sandbox checks
  still apply. No tool supplies an answer, guesses an edit, executes a project
  during reading/writing, or raises an existing limit.

The preparation host adds `preparation_budget` beside the actual tool envelope.
It reads only the relay's local reference-input counters, phase and scope request
counts, and broker counters. It reports the preceding dispatched request's
reference size, not a prediction of the next request. This metadata does not
change the tool result or its receipt digest and is preserved in the actual host
transcript. Method hosts do not add this feedback. Provider usage, provider
billing, cash reservations and actual cash are not substituted for the local
reference meter. The feedback itself is part of later input and remains subject
to the unchanged relay admission limits.

Each opt-in workspace session records the policy and tool-schema hash.
[`workspace-io-binding.json`](workspace-io-binding.json) contains the exact tool
descriptions and hashes of the dynamic-tool payload and preparation/method base
instructions. The preparation instruction difference is explicit. This binding
artifact grants no permission and is not an execution result.

## Optional S3 permit validator dependency

`native_permit.runtime_manifest(root, preparation_revision="p1-native-preparation-s3")`
explicitly includes `scripts/paper1/preparation_policy_s3.py`. The old default
manifest and mandatory file set do not require S3. Admission accepts only the
fixed optional path in addition to the old mandatory/core members and verifies
its bytes before execution. It injects the verified policy dictionary into the
validator. A later replacement of the path cannot change the executed bytes.

For a legacy manifest, the verified validator receives an explicit
`_VERIFIED_PREPARATION_POLICY_S3=None`. Any attempt to use the S3 loader must fail
with `s3_execution_policy_binding_required`, instead of falling back to a fresh,
unbound file read. This compatibility change does not add API access or alter the
old permit's subscription-only scope or one-use consumption rules.

## Validation and limits of the evidence

The initial workspace regression run failed 11 tests before the new API existed;
the host-feedback regression also demonstrated that actual returned tool
envelopes omitted the feedback. The synthetic edit regression first reproduces
the old current-hash/wrong-span mutation, then tests the new literal replacement.
Its neutral text is not a benchmark solution.

The subsequent workspace run passed all 56 tests: the 11 new tests and the
existing public-workspace, native-backend and S2-native-runtime suites. It had no
failures, errors or skips. Local HTTP/IPC fixtures use synthetic upstreams only.
The all-fork test substitutes only the unavailable pinned interpreter probe and
sandbox creation; its brokers, schemas, workspaces and configuration checks are
real. It does not represent an actual native fork or model execution.

```sh
PYTHONPATH=test PYTHONDONTWRITEBYTECODE=1 NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
python3 -B -m unittest test_paper1_workspace_io_policy test_paper1_public_workspace \
  test_paper1_native_backend test_paper1_s2_native_runtime -v
```

The optional S3 permit regression initially failed all three tests. After the
verified-module injection and fail-closed lazy loader were implemented, all 25
tests passed: the three new cases and 22 existing permit tests, with no skips.
This checks optional-member coverage, hash drift, replacement after hashing,
legacy manifests and the original consumption/admission safeguards.

```sh
PYTHONPATH=test PYTHONDONTWRITEBYTECODE=1 \
python3 -B -m unittest test_paper1_native_permit_s3 test_paper1_native_permit -v
```

[`workspace-validation-summary.json`](workspace-validation-summary.json) records hashes and outcomes
of both red/green cycles. The two green commands cover 81 distinct offline
tests; they are not a claim about the full integrated suite. Logs are retained
under this directory; historical S2 logs are untouched. The root integration
run verifies the separately developed S3 runner and ledger changes together.

The complete final integration commands, counts, skips and source hashes are in
[`validation-summary.json`](validation-summary.json). The component counts above
overlap that integrated suite and must not be added to it.

The evidence establishes offline tool behavior and binding compatibility. It
does not establish that a new model preparation will finish within the budget,
that a checkpoint exists, or that any method or scientific comparison has run.
Further native execution requires the separately reviewed and activated S3
configuration and cannot reuse the failed S2 scope.
