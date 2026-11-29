# Human contributions, authorship, and AI-use worksheet

**NOT READY — one proposed human author is recorded, and recovered contemporaneous evidence supports human problem framing and evaluation requirements. Specific P1 method/analysis provenance, complete authorship conditions, and final review remain separately unresolved.** Updated 2026-11-29. The original intake remains in [the author/account snapshot](artifacts/native-supplement-02/author-account-status.json) and [account-readiness note](artifacts/native-supplement-02/account-readiness.md); the subsequent [contribution evidence review](CONTRIBUTION_EVIDENCE.md) and [follow-up status](artifacts/contribution-evidence-01/author-contribution-status.json) update the contribution field. Identifying and contact details remain private. This worksheet distinguishes supported contributions from work not established by the available records. It is a controller-side preparation document and is excluded from the anonymous review-source ZIP.

## 1. Documented contributions and unresolved conditions

TMLR's current editorial policy permits general-purpose LLM assistance, places responsibility on human authors, and excludes LLM authorship. Its FAQ additionally calls for a first-page disclosure and expects the ideas, claims, and results to be human-sourced. The two statements are retained together here; we have not found a primary-source statement explicitly withdrawing that FAQ expectation. A disclosure or signature alone does not resolve the origin of the research. [T1][T2]

The current record documents substantial AI assistance in research formulation, literature/source inspection, drafting, implementation and review, test execution, source acquisition, and packaging. The 2026-11-29 intake records one proposed author, with name, affiliation, and contact details retained privately, and user-declared absence of funding, related interests, and related published, submitted, or preprint work. These are supplied facts, not independent identity verification or evidence of qualifying intellectual contribution. The initial contribution template was left unchanged; this was missing information, not a declaration of no contribution. The author subsequently identified a prior project conversation. Its recovered contemporaneous messages now document substantive human input into problem framing, evaluation priorities, benchmark reproducibility requirements, and requested empirical scope. They do not establish personal implementation, experimental execution, statistical analysis, manuscript drafting, or independent scientific review. Specific P1 provenance and the complete set of authorship conditions must be evaluated from their respective records. Do not replace that uncertainty with “the authors verified everything,” “AI was used only for grammar,” or an invented contribution statement.

Project ownership, authorization to carry out work, selection among proposed options, and approval of a final file are not by themselves a record of substantial intellectual contribution. Record the actual human reasoning and work, including its timing and evidence. Later human analysis may be valuable, but it must be described as later analysis rather than retroactively changing how an idea or result originated.

## 2. Single proposed-author record

The user has specified one proposed human author. Reuse the supplied identity, affiliation, contact information, and declarations from the private intake; do not request them again or publish the private fields here. Recording a proposed author does not establish qualifying contributions or final scientific review.

| Field | Current value / evidence to supply |
|---|---|
| Person identifier | PROPOSED_AUTHOR_1 — one proposed human author recorded; identifying details retained privately |
| Name and current affiliation | User-provided and retained privately; independent identity verification is not asserted |
| OpenReview profile and usable submission quota | User reports no account; registration is not complete and usable quota is not yet verified |
| Research role actually performed | DOCUMENTED within scope: research-priority correction concerning repeated-compaction information loss and hallucination risk; benchmark stabilization/retesting requirements; requested large-scale effectiveness testing. See [evidence review](CONTRIBUTION_EVIDENCE.md). |
| Intellectual contribution evidence | Contemporaneous human problem-framing and evaluation-requirement input is documented. The source does not establish all later P1 method/analysis origins or, by itself, the complete authorship conditions. |
| Drafting or substantive revision | UNKNOWN; identify the sections, changes, and reasoning |
| Independent correctness/integrity review | NOT RECORDED; identify scope, findings, and corrections |
| Accountability for the full work | NOT RECORDED; confirm only after understanding and reviewing the actual work |
| Agreement with proposed author list and order | Single-author instruction recorded; qualifying authorship and exact final-manuscript approval remain unresolved |
| Awareness and authorization of the exact eventual submission | NOT RECORDED; no submission has occurred |
| Competing interests, funding, and relevant ethics information | User reports no funding or related interests; detailed private COI and applicable ethics information still require review |
| Related publications, submissions, and preprints | User reports none; preserve this attribution and reconcile it with the actual research record before submission |
| Evidence review and date | AI-assisted exact-source attribution review, 2026-11-29; all 26 real user inputs and 52 adjacent assistant messages inspected, with key messages separately checked by a second AI assistant. This is not independent human scientific review. |

TMLR describes authorship as a conjunction of intellectual contribution, writing/revision, and responsibility. The complete real author set must be entered at submission; its policy does not allow later additions or removals. Author order is left to the authors. These rules make an early truthful record useful, but the supplied identity and declarations do not resolve the remaining contribution, origin, and review fields. [T1]

## 3. Research-origin ledger

This is not a scorecard for awarding authorship. For each item, retain the earliest available records, distinguish human reasoning from tool assistance, and identify what a human subsequently checked. Do not infer provenance from a polished final paragraph.

| Research element | Documented assistance / present state | Missing human-origin or review evidence |
|---|---|---|
| Research question and comparison with existing methods | MIXED at the documented scope: human messages on 2026-11-25 redirected Memex toward repeated-compaction information loss, long-conversation capability, and hallucination risk; AI assisted detailed framing, overlap inspection, and articulation of the proposed P1 increment. | Human derivation and review of the precise P1 comparison and novelty claim remain separately unresolved; project-level motivation does not establish every later method detail. |
| Verification and freshness method | AI assisted method formulation, code implementation, regression tests, and boundary analysis. | Human derivation/analysis of the contract, assumptions, counterexamples, and unresolved cases. |
| Task and source selection | Assistants inspected official source records and helped execute source/environment qualification. Candidate acquisition is not accepted P1 task construction. | Human rationale for the target population, sampling, independence, and intended use; independent source checks. |
| Experimental design and statistics | Human messages required benchmark stabilization, repeated measurement of an existing target, and actual effectiveness testing of claimed large-scale context capability. Detailed plans and parameters in that conversation were assistant-proposed; the manuscript specifies further endpoints and analysis choices. Confirmatory method-effect results remain unmeasured. | Human reasoning and review for the specific P1 estimands, task denominator, uncertainty analysis, noninferiority margin, and stopping rules are not established by those earlier requests. |
| Program execution and engineering observations | Logs record actual commands, output, tests, and component attempts. An executed command is distinguishable from an invented result. | Human interpretation, reproduction, and review of the records; attribution of who designed and validated the experiment. |
| Natural-task labels and adjudication | Independent P1 human annotation is not established in the current draft. | Real annotators, independent labels, disagreements, adjudication, and separation from the method. |
| English manuscript and submission preparation | AI substantially drafted and revised text and prepared the official-template derivative. | Human substantive revision, source verification, and acceptance of the exact final scientific statements. |

For each completed ledger item, add a record using this structure:

```text
Element / section / claim:
Earliest dated record and exact artifact hash:
Initial origin: HUMAN / AI / MIXED / UNKNOWN, with evidence:
Named human's actual intellectual work:
AI tools, version identifiers if known, and specific assistance:
Independent human check: procedure, observations, and limitations:
Corrections or claims removed after that check:
What remains unresolved:
Recorder, reviewer, and dates:
```

Real outputs from software do not by themselves settle the origin of the ideas, claims, or research interpretation. Likewise, a repeated program test is not independent human annotation, and a model's schema-valid response is not evidence that every decision obligation was extracted. Keep these categories separate when filling the ledger.

## 4. AI-use inventory to complete from actual records

The list below is an evidence inventory, not a declaration of human authorship. Exact model versions are not uniformly exposed in all assistance sessions; mark them unknown where the record does not establish them. Requested model identifiers in experiment logs must not be presented as authenticated backend identities unless separately established.

| Workstream | Assistance known from the working record | Information still required |
|---|---|---|
| Literature and policy checking | AI assistants queried and inspected primary sources, compared related work, and drafted summaries. | Session/date range, source-check ownership, and independent human verification. |
| Method and protocol | AI assisted formulation, assumptions, implementation boundaries, and experimental design prose. The recovered record separately establishes human problem-framing and evaluation requirements. | Specific method/analysis origin and subsequent substantive human review, beyond the documented project-level inputs. |
| Research software | AI wrote/reviewed portions of verifier, observer, adapter, controller, tests, and tooling. | Exact code revisions, review scope, and human audit findings. |
| Data/source preparation and reproduction | AI-assisted orchestration collected source metadata and ran documented program checks. | Human selection rationale, rights review, and independent reproduction/inspection. |
| Model-under-study components | Separate execution receipts record the development host and extraction attempts. | Preserve them as experimental/component records; do not merge them with general writing-assistance usage. |
| Manuscript and formatting | AI substantially drafted English text, derived the TMLR-format version, and checked rendering. | Human editorial and scientific review of the exact eventual submission. |

No tool is listed as an author. The existence of tool-generated code, tables, prose, or this worksheet is not evidence that a human made the corresponding intellectual contribution.

## 5. First-page disclosure now used in the format draft

The generated review draft uses this transparent working disclosure:

> AI-use disclosure: ChatGPT/Codex systems assisted with literature and source inspection, method and protocol formulation, English drafting, code implementation and review, testing, source acquisition, and document preparation. This assistance was not limited to language polishing. Human intellectual contributions and independent verification are not yet documented sufficiently to establish TMLR's stated human-sourced expectation. That condition remains unresolved; no AI system is an author. This is a NOT READY working draft.

The recovered contribution evidence narrows the previously missing human-origin record to documented problem framing and evaluation requirements. It does not yet establish all specific P1 method and result origins or independent review. The existing first-page disclosure and compiled artifacts have not been rebuilt for this source-only update.

The eventual disclosure must reflect the final record, including substantial AI assistance that occurred earlier. Resolving a genuine gap requires actual evidence and work; deleting the warning or signing this worksheet would not resolve it. If the human-origin condition cannot be truthfully established, the package must not be represented as satisfying that condition. Any request for editorial clarification would be a separate, explicitly authorized human communication; none has been sent.

## 6. Independent human verification record

Record findings, not just checkmarks. Separate the reviewer from the original execution or drafting role where feasible.

| Review area | Required traceable record | Current state |
|---|---|---|
| Central claim and novelty | Human comparison with primary sources; what was retained, narrowed, or removed. | NOT RECORDED |
| Verifier/observer correctness | Reproduction of important counterexamples and tests; residual assumptions. | NOT RECORDED |
| Task and label integrity | Independent source/task review, private/public separation, and adjudication evidence. | NOT RECORDED |
| Main empirical tables | Recalculation from a frozen denominator and retained records. | BLOCKED — no confirmatory method results |
| Costs and uncertainty | Reconciled meters/rates and analysis, or removal of unsupported cost claims. | BLOCKED / UNKNOWN |
| References and quotations | Primary-source checks, attribution, and correction of errors. | NOT RECORDED |
| Rights and anonymity | Allowed release scope, necessary notices, identifying links/metadata, and review access. | NOT RECORDED |
| Final manuscript | Exact PDF/source/ZIP hashes and each real author's substantive approval. | NOT RECORDED |

## 7. Supported contribution wording and eventual declaration

The [evidence review](CONTRIBUTION_EVIDENCE.md) provides a present, limited-scope statement for problem formulation and evaluation requirements. That supported contribution is recorded now; no further confirmation is needed simply to acknowledge what the source contains. The remaining writing/revision, independent review, and final responsibility fields must reflect work actually completed. For the eventual full statement, replace every bracket with verified facts and follow the venue's timing for non-anonymous contribution and acknowledgment sections:

```text
[Name from the private author-intake record] contributed
[specific conception/design/analysis work], supported by [dated records],
and [specific drafting/revision work].
AI assistance comprised [accurate scope], with [actual human verification].
The sole human author [only if true: approved the exact final version and accepts
the responsibilities required by the venue].
```

The official template places named contributions and acknowledgments in the accepted, deanonymized version. Keep this controller worksheet out of the anonymous package. The intake already records the user's declarations of no funding and no related interests; preserve that attribution and keep private OpenReview COI details separate. Those declarations do not establish ethics clearance or final scientific review. [T3]

## Primary sources checked on 2026-11-28

- **[T1]** [TMLR editorial policies](https://jmlr.org/tmlr/editorial-policies.html), sections on LLM use and authorship.
- **[T2]** [TMLR FAQ](https://jmlr.org/tmlr/faq.html), author LLM-use disclosure and human-sourced expectation.
- **[T3]** [Official template at the pinned commit](https://github.com/JmlrOrg/tmlr-style-file/blob/7bf90efe3a0debbba703c05c43f3ff7e4d4a2992/main.tex), contribution and acknowledgment instructions.

The policy pages can change. This check does not establish current form availability, author-account eligibility, or acceptance by the venue.

