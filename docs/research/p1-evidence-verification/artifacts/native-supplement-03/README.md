# P1-S3 review package — unapproved

This package fixes the exact next development proposal after S2 stopped at its
first failure. It does not activate or run an experiment. The sole new native
scope is `p1-native-s3-2e93012b07c42ac45a661a29`, for `w-101 / replicate 1`.
Only a successful, confirmed seal may lead to the original unused A → C → D
method units. B remains planned, blocked and unscored.

## Reviewable bindings

- [Proposal](../../NATIVE_SUPPLEMENT3.md), including limits and stop conditions.
- [Unapproved candidate](../authorized-batch1/native-preparation-supplement3.json).
  Its SHA-256 is `a5852cd5eb1507364ced633104e160b074ecb6ee11fec229b848260c7f85a5a9`.
  `approval` is null and `execution_authorized` is false.
- [Implementation manifest](implementation-manifest.json): 75 production,
  profile and required historical/price bindings, including the shared S2 export
  helper. Its SHA-256 is `c02b8c30309cc02b8b460110af114d7068171f7d4f3126935029d33dda6b8781`.
- [Price basis](deepseek-price-basis.json) and
  [conditional cash proof](../preparation-repair-01/s3-cash-proof.json): new
  reservations at most CNY 13.60; historical held CNY 19.80 remains unreconciled;
  maximum combined held amount CNY 33.40 under the original CNY 100 ceiling.
  These amounts are not verified spend or account balance.
- [Read-only candidate construction](candidate-readonly-check.json) and
  [scope review](scope-review.json).
- [Final integrated validation](../preparation-repair-01/validation-summary.json):
  Python 734 discovered / 725 passed / 9 unavailable-fixture skips; JavaScript
  123 passed; built project suite 197 passed. No formal results were produced.

## Actual-device check and remaining execution gate

The candidate was constructed using the existing canonical 96-event Mac ledger,
not the historical 50-event public snapshot. The journal and HEAD hashes were
identical before and after; original public-task bindings and method identities
were rechecked. A dry activation returned `s3_user_approval_required`. No ledger
event, approval record, reservation or model request was created.

The four-scope private configuration is prepared and its bytes compared on the
Mac. The new source is staged for review, not installed over the live runtime.
The new runtime constructor and execution preflight have not been asserted to
pass on that installed runtime. Once an actual S3 approval exists, installing
the exact reviewed source, checking current prices and dependencies, and running
the normal preflight remain mandatory before any dispatch. A cross-date price
check must use real current evidence, not an edited date.

The initial read-only builder staging omitted the adjacent `experiment.py`
dependency used for public snapshot hashing. The missing reviewed module was
added and the builder completed; the first attempt had written only new review
documents, with no candidate or ledger event. This staging repair is recorded in
the read-only report and is not a failed or successful model preparation.

There is deliberately no `user-approval.json` in this package. Configuration and
hashes identify the reviewed proposal; they do not manufacture user consent.
