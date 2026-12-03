# P1-S2 pre-activation compatibility repair

Date: 2026-11-29

## Changes

The execution entry point rejected a normal virtual environment's terminal
`bin/python` symlink during its read-only input check. The repair validates that
specific interpreter alias against the declared sandbox interpreter and the
virtual environment's dependency directory. It requires a regular `pyvenv.cfg`,
an executable final interpreter, matching dependency bindings, and symlink-free
parent directories. Alias cycles, redirected parents, mismatched targets, and
overlapping run directories remain rejected. Settings retain the virtual
environment entry needed to locate its pinned packages; sandbox execution still
uses the separately bound real interpreter.

The diagnostic integration fixture also omitted dependencies needed to replay
the existing ledger. Its explicit copy list now includes `preparation_policy.py`,
the already activated S1 grant, and that grant's source-plan and shared-budget
files. It copies no unrelated repository tree. The test checks that a diagnostic
leaves the native-attempt count unchanged from its starting value, replacing the
obsolete assumption that the historical count is always two. Existing assertions
for diagnostic event counts, cash reservations, the unchanged historical prefix,
and the source ledger's byte hash remain in place.

## Authorization and version binding

The approved budget, task scopes, execution order, and stop-on-first-failure rule
are unchanged. The common method-reader configuration is unchanged. Activation,
reservation, source-binding checks, and execution checks remain required.

The implementation manifest is refreshed for the repaired implementation, and
only the still-unactivated grant's implementation-evidence hash is rebound to
that manifest. The original frozen revision `023ccc02` remains available in Git
history. This repair does not rewrite historical ledger events or grant a retry
of a consumed scope.

## Validation status

| Check | Status |
| --- | --- |
| Focused wrapper contracts | 22/22 passed |
| Diagnostic test file in an isolated copied tree | 15/15 passed |
| Research JavaScript suite | 123/123 passed, no skips |
| Research Python suite on macOS | 653 discovered: 640 passed, 10 skipped, 3 Linux-fixture platform errors |
| The three mocked Linux sandbox fixtures with their platform explicitly set to Linux | 3/3 passed; no real Linux sandbox executed |
| Main JavaScript suite | 197/197 passed; 4 bundle-dependent skips reported by the runner |

The full macOS Python invocation is retained as an unsuccessful invocation,
not relabelled as an all-green suite. Its three remaining errors came from
fixtures that construct a Linux `bwrap` runner without declaring their platform
assumption. The production platform rejection was correct. The separate focused
run makes that fixture assumption explicit without changing production code or
the tests in the repository.

Validation also restored the staging taskpack permissions to the frozen
manifests after a private extraction had changed their modes. File contents,
manifests, and the canonical runtime taskpacks were unchanged. A loopback-only
proxy exclusion was applied to the test processes. The actual runtime retains
its existing environment and its existing Codex-child loopback handling.

Validation log SHA-256s:

- Research JavaScript: `ddca842628870fc8f94be8a084a03f2dea38e68f76df31456afa84740a069a1a`.
- Research Python on macOS: `94d8dfb893bc67d6541339c0506d0dc296012167b3c01f82c0a0363ab4da70f6`.
- Explicit Linux unit fixtures: `151dea9d43b92b893c79f236ac321dae449ae8569dc2ec79fd271086439bf1bc`.
- Main JavaScript: `ab0b45c5eef981462ad0a5788b6f11ce13d7c6b8cf9f54d4d0d31226a06d0982`.

The diagnostic fixture failures were reproduced before correction: first a
missing policy dependency, then missing S1 replay inputs, then the obsolete
two-attempt assertion. These checks exercise implementation contracts and are
not experimental method results.

Reviewed wrapper SHA-256:
`9df4380efddcec33f807cf5d86d022877fe118beb113230a28e95c442de2fa24`.

Diagnostic test SHA-256:
`364ab89d8f288dd7c95bd9a944dca436a73486c1cfb9e93a68381d43b2c18037`.
