# Hold the rest of a possible retype across every type (E3)

Decided 2026-12-09: the parts of
`questions/a-savetocase-change-of-a-case-s-type-another-change-of-the-form-may-read-as-its-earlier-type`
that Nova still refuses are to be held across every type the case may hold where the later change
runs, and matched on each runtime, as the 2026-12-08 retype ruling implies. Rows close only on a
native walk that ran and passed on every platform the row claims.

## What is refused today

`lib/doc/caseOperationOrder.ts::analyzeCaseOperationTargetOrder` reports a `retyped` violation, and
`validator/rules/caseOperations.ts::validateCaseOperations` refuses it as
`CASE_OPERATION_TARGET_TYPE_MISMATCH` reason `type-change`. A reading names the form under
`reader/caseManagement/operationOrder.ts::ORDER_CLAIMS.typeChange` (`index.ts::settleCaseChanges`).
The four parts:

1. A link (`links[].targetType`) to a case an earlier create or `case_type` row of the form may give
   another type.
2. A later block whose case id selects its case by type (`[@case_type = …]` in the id expression).
3. A later change that names its case directly and writes a property the possible types hold as
   different kinds other than text and a number (a choice, a date, choices that differ).
4. A `case_type` row in a repeat on a case other than the one its row creates, which may meet the
   type an earlier row gave.

## What to establish first, in the pinned sources

Cite `file::function` for each, in `PINS` (see `RULES.md`):

- Core: what `CaseXmlParser.indexCase` stores as the index's `case_type` when the target case has
  another type by then (it keeps the written type), and what a later read of the index through
  `casedb` and `instance('casedb')/casedb/case[@case_id = …]/index/*` gives.
- HQ: `update_strategy.py::_apply_index_action` and `CommCareCaseIndex.referenced_type` for the same.
- Core's casedb instance: whether `[@case_type = …]` filters on the type the case holds at the time
  the expression is evaluated during the form (the device's case storage is written at submission,
  so inside the form the earlier type is read), and Formplayer's equivalent.
- For part 3: what each runtime saves for a choice or date answer on a type that declares the
  property another way (both save the text; what reads differ is Nova's concern).
- For part 4: the row order of a repeat's blocks on each runtime, and HQ's `order_updates` for two
  rows' `case_type` updates of one case.

## What to build

- Gate: replace each refusal with a hold that types the change by every possible type
  (`directTargetTypes`), as `writesFitCaseTypes` with `possibleTypes` does for text beside a number.
  For part 3, extend the possible-types rule to choices and dates: a write keeps its own declaration
  and the case keeps what was written; Preview reads it as each runtime does. For part 1, keep the
  written `targetType` on the link and hold it across the possible types. For part 2, hold the
  selector and evaluate it as the device does in the form.
- Preview (`lib/case-store/postgres/submissionEnvelope.ts`, `lib/preview`): apply each change to the
  case of the type it holds then, keep the link's written type, and evaluate `[@case_type]` against
  the snapshot the form opened with.
- Builder: the change's settings name the earlier change and each type
  (`lib/doc/casePlacements.ts::caseChangeOrderNotes`), in Nova's voice.
- Reader: claim each held part under a HELD row only once its walks pass; until then a HELD-NEW row
  per part, with a reader claim that routes exactly that part.

## Evidence that closes each part

For each part: a variant in `proof/matrix/variants.json` with a named change in
`proof/matrix/variants/questions.py` (an HQ-made form that HQ's form builder keeps), holds on what
Nova reads, a Formplayer walk and an Android walk modelled on `proof/formplayer/test_type_met.py` and
`proof/android/test_type_met.py` that assert the submitted block order, the device's case and HQ's
case, on the app as HQ made it and after Nova's publish. Dispatch
`proof-slice.yml` with `readers=formplayer` and `readers=android` (split the Android files so no
slice times out) and `readers=0 proof/matrix/test_retained.py -k <variant>` at the exact head, and
read each slice log's own `failed:` lines.

Unit and Postgres tests: `lib/commcare/reader/caseManagement/__tests__/typeChangeMet.test.ts`
(gate verdict and read-back per part), a signed case per part in
`lib/preview/engine/__tests__/submissionProgramAcceptance.postgres.test.ts`.

## Not in scope

The changes held across types today (`changesHeldAcrossUnlikeDeclarations`, under
`questions/a-change-of-a-case-that-may-hold-several-types-writing-a-property-they-declare-unlike`)
need their own walks before that row closes: a change after a conditional or calculated type change,
a text write in such a type change's own block (held since 2026-12-10), a met type's text beside a number, and Case Management's own change where the other type declares the
property as another kind.
