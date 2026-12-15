# P1-S2 execution and retrospective audit

Date: 2026-11-29 (Asia/Shanghai). Execution started at **13:08:00**.
Execution code: `6c7735af488c1e3001ca8f3d67cee9c26ec477ed`.

**The first preparation failed before producing a usable checkpoint. The approved first-failure rule stopped the batch. No A/B/C/D method unit was dispatched or scored. The manuscript remains NOT READY / NOT SUBMITTED.**

## Observed execution

| Item | Observed value |
| --- | --- |
| Attempted block | w-101 / replicate 1 |
| Preparation status | `capture_incomplete` |
| Actual provider dispatches | 14 |
| Completed responses with complete usage | 14 / 14 |
| Additional local rejection | 1; provider dispatch did not start |
| Remaining blocks | 3; not dispatched |
| A/C/D | Not dispatched because preparation was incomplete |
| Fixed B baseline | Not dispatched; required service dependencies not admitted |
| Method units | 0 dispatched; all 16 planned units remain unscored |
| Usable checkpoint / sealed checkpoint | None |
| New preparation reservation | CNY 4.00 |
| Total cash reservation upper bound | CNY 19.80 |
| Remaining cash reservation capacity | CNY 80.20 |
| Verified actual cash | Unknown (`null`); no reservation release inferred from tokens |

The granted sequence was w-101/r1, w-101/r2, w-102/r1, w-102/r2.
Although three native slots remain numerically unconsumed, the first-failure stop
does not authorize resuming those blocks or renaming/retrying the consumed scope.
No further provider call was made during the audit.

## Primary failure: cumulative preparation input

The prelude phase allows **262,144 cumulative reference-input tokens**.
Its 14 completed requests used **259,536**, leaving **2,608**. The next
candidate request would exceed that phase allowance and was rejected locally
with `phase_reference_input_budget_exhausted`, before provider dispatch.

| Token measure | Observed total |
| --- | ---: |
| Reference input used by the budget controller | 259,536 |
| Provider-reported input | 233,771 |
| Cached input, included in provider input | 213,504 |
| Provider-reported output | 1,446 |

The reference counter and provider counters have different measurement contracts.
They are not interchangeable with one another or with a cash invoice.

![Cumulative reference-input trajectory](p1-s2-budget-curve.svg)

The public tool trace contains one `list_files`, thirteen `read_file`, and one
`write_file` operation. After reading source and writing one change, the model
continued with progressively small reads. It did not call `run_current_tests`
or `record_review` before stopping. The edited source is therefore an unverified
preparation artifact, not a completed task result.

The fourteen request hashes and wire-request hashes are distinct; every
dispatched request completed with usage. The frozen host configuration disables
request and stream retries. The retained trace supports normal tool continuation
as the cause of cumulative-input growth, not an SDK retry loop. The actual macOS
sandbox probe passed before the model interaction.

## Secondary failure: evidence classification after copying

The original wrapper reports `backend_evidence_export_failed`. Retrospective
checks found that all **17 backend files** were copied and match their originals
byte-for-byte. The overall export manifest's **300 file entries** also match.
The audit does not rewrite the original failure result.

The accounting verifier treats any blocked scope as `relay_scope_accounting_blocked`.
The budget stop set `blocked=true`, while the fourteen dispatched requests and
the relay scope retained `usage_complete=true`. The exporter copied the backend
and wrote the transport inventory, then re-raised its accounting-verification
error. The driver converted that error to its generic export label, which took
precedence in the top-level stop reason.

This is a diagnosis supported by the copied files and source branches; the
original Python exception traceback was not retained. The manifest's top-level
transport list is empty because the export callback did not return successfully.
The separate transport inventory and raw relay records remain available privately.
Complete provider usage does not establish a complete preparation pipeline or
verified cash billing.

## Integrity and authorization

- Canonical journal: **96 events**, head
  `2e87efa67a511583a577215d4c2bcf5acc70bbb307d1916814ca541a6e2fc25f`.
- The original 50-event journal prefix remains byte-identical:
  `9665b7579605fdf04a1cccc7a886ed8650b2afeebd3f13c862d65b23b8219b41`.
- Exported terminal ledger and controller journals match the canonical files.
- Original authorization, S1 history, source plan, shared budget, common reader
  configuration, and approved S2 stage limits were preserved.
- Pre-activation venv compatibility work is documented in
  [venv-compatibility-repair.md](venv-compatibility-repair.md). The two installed
  venv aliases were then directed to their already-declared real interpreter;
  interpreter bytes, dependency snapshots, `pyvenv.cfg`, settings, and scope
  specifications were unchanged.
- This public report is a sanitized projection. The raw evidence and personal
  author intake are retained privately; the historical public ledger snapshot is
  not a replacement for the canonical terminal journal.

Machine-readable evidence and trajectory:
[execution-result.json](execution-result.json) and
[budget-trajectory.json](budget-trajectory.json).

## Research implications and next work

This failed preparation establishes an operational limit of this particular
development run. It provides no evidence about the relative quality or cost of
A, B, C, and D. No formal task acceptance, paired comparison, effect estimate, or
paper-ready result follows from the engineering tests.

A subsequent proposal should address both the small-window reading pattern and
cumulative-input accounting before purchasing another attempt. An offline review
can compare paging and budget-feedback designs using this retained trace, but
cannot establish that a revised prompt would finish. A new live attempt needs a
separately specified scope and explicit authorization under the existing overall
cash ceiling; it cannot be treated as a continuation of this stopped S2 batch.

The existing TMLR document build remains a protocol draft with pending results.
Author identity and user-stated declarations have been synchronized in the text
status files. Actual personal research contributions, final manuscript review,
OpenReview account completion, and eventual submission consent remain pending.
No submission or correspondence was performed.
