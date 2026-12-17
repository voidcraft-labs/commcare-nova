# Whole-app answers in step with the app

How Nova derives answers about a whole app from its document, what is still
wrong with how it does so, and the order the rebuild lands in. This plan holds
only what is not built yet. Each stage removes its own section when it ships.

## The problem

Many answers come from the whole document: each form's case links, the app's
entry routes and the case types carried along them, the relation catalog,
expression types, the reference index. Since the work that brings CommCare HQ
apps in, a question about one form needs those whole-app answers.

Four things were wrong with how they are derived. The first three are fixed.

1. **An answer was remembered for one exact frozen object.** Fixed: a
   whole-app derivation takes a `BlueprintDoc`, which only a settled document
   is (`lib/domain/CLAUDE.md`), and the doc store holds the document itself,
   the one the commit gate checked.
2. **A mutation batch asked whole-app questions of the draft it was
   writing.** Fixed: the reference index is an answer of the document, and a
   batch reads its whole app a fixed number of times whatever its length
   (`lib/doc/CLAUDE.md`).
3. **Each derivation kept its own memo, under its own rule for when to
   remember.** Fixed: every answer derived from a document or a part of one is
   kept in one table (`lib/domain/answers.ts`), which alone decides when an
   answer is kept, freezes what it keeps, and refuses a derivation that asks
   for itself. A lint rule refuses a `WeakMap` keyed by a document outside it
   (`lib/domain/CLAUDE.md` § The table of answers).
4. **The analysis is question-driven.** A narrow question re-enters whole-app
   work, the same per-form walk runs from four callers, and little carries
   from one version of a document to the next, so an edit derives most
   whole-app answers again.

## Measured

Counts of the app's route derivation (`retainedCaseChoices.ts::caseFrames`) at
6, 12 and 24 menus of one 20-question form each. A flat count is in step with
the app. `lib/doc/__tests__/wholeAppDerivationCost.test.ts` holds each row at
two sizes (4 and 16 menus, one question a form), where the counts below
marked "now" are the same.

| What runs | Before | Now |
| --- | --- | --- |
| Expression facts of every form, asked of the builder's live document | 145, 577, 2,305 | 1, 1, 1 |
| The same after one edit | 145, 577, 2,305 | 1, 1, 1 |
| The link a parent read follows, once per question, live document | 2,880, 11,520, 46,080 | 0, 0, 0 |
| The commit gate on a batch that removes half the forms, app with a write to a parent case | 29, 56, 110 | 2, 2, 2 |
| The birth batch of a bring-in (139, 271, 535 mutations), prepared for the gate | 52, 106, 214 | 0, 0, 0 |

Two counts of other work, at 4 and 16 menus with a batch as long as the app:

| What runs | Before | Now |
| --- | --- | --- |
| Reference index builds while the gate judges a batch, asking the index of its base and its result | a maintenance pass at every mutation of the batch | 2, 2 (one for each document) |
| Reads of whether every form listed from a menu above opens one chosen case, in a batch of menu and form writes | 2 at every mutation (8, 32 at 4 and 16 mutations) | 2, 2 |

One builder edit through the commit path (reduce, gate, history step), in
milliseconds, on an app of 30, 60 and 120 forms of 40 questions each with a
second language (about 36 translations a form): each edit's second run in
one process.
"One batch": a batch is applied once, in two steps (`lib/doc/CLAUDE.md` § A
batch is applied by one function), the gate judges the very document the
batch's closing prune asked its answers of, and the undo step applies
nothing it already holds. "Slices": a form's own answers stand on its slice
(`lib/domain/CLAUDE.md` § The table of answers, A form's slice), measured in
one process with the column before it.

| Edit | 30 forms, before | one batch | slices | 60, before | one batch | slices | 120, before | one batch | slices |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A question's label | 63 | 49 | 44 | 124 | 88 | 90 | 266 | 185 | 174 |
| A question's display condition | 66 | 50 | 45 | 122 | 87 | 84 | 247 | 191 | 178 |
| An added question | 179 | 110 | 105 | 297 | 211 | 202 | 605 | 433 | 413 |
| A case property's name | 135 | 112 | 110 | 250 | 220 | 216 | 523 | 446 | 432 |
| An added form link | 181 | 107 | 93 | 255 | 189 | 185 | 518 | 394 | 366 |

The answers of one form a label edit derives at 120 forms, one batch then
slices: the submission layout, the form structure, the enclosing repeats and
the write views 120 then 1; the case slot facts and the basic case slots 92
then 1; the authored case change paths, the repeat count names, the query
repeat names and the case scalar text 84 then 1. An added question derives
each for its one form, twice where the undo step's replay makes a document
of its own. The walk that finds a form's slice runs once per form an edit
(120), and finds the very slice of every form the edit left. What a label
edit still costs at every size is the answers keyed by the document below.

The translation units, expression types and relation catalog each edit
derives, at every size: 2 for a label or display condition before, 1 now; 4
for an added question or form link before, 2 now (the gate's, and the undo
step's replay of the inverse's structural part, a document of its own); 2
units and 3 of each other answer for a case property's name before, 1 and 2
now. The reference index is built once for each edit, before and now.

## Where it is going

Five rules. Each makes a slow path impossible to write, not merely absent.

1. **A document a reader holds is a value.** Nothing outside a reducer holds a
   document that can still be written. The doc store holds the document as one
   frozen value, the one the commit gate checked.
2. **An answer is derived once per settled document,** in one table. No
   derivation keeps its own memo or decides for itself when to remember.
3. **A reducer writes a draft and reads only the structure beside what it
   writes.** Everything derived is computed from the batch's result.
4. **The link and route analysis is one staged pass:** a summary per form,
   then the route graph and its one fixpoint, then lookups. An unchanged
   form's summary carries to the next version, so an edit costs what it
   changed.
5. **No loop makes a document per entity.** A what-if question is a parameter
   of the analysis.

## Stages

**Stage 4. The staged analysis.**
- `caseLinkOwners.ts`, `retainedCaseChoices.ts`, `advancedModule.ts`,
  `advancedEntryDatums.ts` and `appCaseRelations.ts` become stage bodies that
  take the stages above them and never a document to recurse on.
- The link analysis answers in one scope per document
  (`lib/domain/CLAUDE.md` § The link scope). A document that reads its chain
  indexes and where a type carried along a form link adds an index name takes
  two rounds. The second shares every answer that reads no index; it derives
  again each answer that does, whole, under its own indexes, where only the
  part that reads an index name can differ. Before its first round the solve
  types every form's operations with nothing carried in, under the indexes
  of the forms no layout decides: answers there that read an index are
  derived once more, and kept for indexes the rounds may never assume.
- The case types carried along form links are one answer per entry
  (`caseLinkOwners.ts::carriedAt`), which takes settled types from the
  entries upstream of it. Entries that link to each other in a ring each
  walk the whole ring, so a ring of k entries costs k walks of it. As a
  stage over route summaries the ring is walked once.
- `formLinkProjectionContext` becomes an answer of the document, with its
  three observer callbacks turned into data so a remembered projection still
  reports. Today it is one of the workspaces the table keeps unfrozen
  (`answers.ts::documentWorkspace`), and a context asked with an observer or
  a function option is made fresh at each ask.
- A form's plan of generated nodes (`xform/generatedNodes.ts::
  planGeneratedNodes`), another workspace, allocates a clock node's name
  when the emitter first asks for it; it becomes an answer once the clock
  reads it names are derived with the rest of the plan.
- An expression context holds its asker's lookup index, which a kept answer
  would freeze under its owner, so the reader's and the editor's slot
  contexts are workspaces of the table and no answers.
  A lookup index its maker freezes when it makes it can be held by an
  answer, and the contexts become answers then.
- The answers that still cost a walk per ask because their key is a function
  or an object made per call: `caseScalarTextGuards` and its siblings asked
  with a placement predicate, the type checker's outcomes under a context
  `resolveSlotContext` makes per check, and the case change edit verdict,
  keyed by its candidate operation's JSON text.
- One definition each of "this menu is Advanced" and "this menu owns this
  form".
- Three reducers derive whole-app answers on a settled copy of the draft
  mid-batch: `rebaseSourceLanguage` (`lib/doc/mutations/app.ts`),
  `updateForm`'s entry change (`lib/doc/formEntryMutations.ts`) and the case
  property rename (`lib/doc/mutations/index.ts::dispatchMutation`). Each copy
  is a document of its own, whose answers the batch's end does not share.
- The old functions stay as the oracle over the proof corpus until they agree
  everywhere, then go.
- Four more walks of a form's tree fold into the slice's walk
  (`fieldWalk.ts::walkFormTree`), each reading the slice's tree in place of
  the document's records: the structure's, which descends only into a group,
  section or repeat (`expression/formStructure.ts`); the layout's, which
  descends only into a field it holds (`submissionLayout.ts`); the doc
  walk's, which descends only into a container (`lib/doc/fieldWalk.ts::
  buildFieldTree`); and the preview's, which descends where an order entry
  is present for a field it holds (`lib/preview/engine/fieldTree.ts::
  buildFieldTree`).
- The reconciler's refold commits a document folded from the confirmed
  lineage (`lib/collab/reconciler.ts::refoldDisplayed`), so after a peer's
  edit every part touched locally since load is a new object, and every
  slice of a form touched locally since load changes identity with it, its
  answers derived again though its content is the same.
- Check: a structural edit derives the summaries of the forms it touched and
  the graph stages only when a summary changed; export bytes unchanged.

**Stage 5. No what-if loops.**
- A field move's verdict makes a candidate document per destination it is
  offered and checks every reader of the moved subtree in it
  (`lib/doc/formSectionVerdicts.ts`). It carries the document's inference to
  each candidate by a proof of its own (`answers.ts::carryAnswer`); as a
  parameter of the analysis the move needs neither the candidate nor the
  carry.
- Case change move candidates
  (`lib/doc/caseOperationReview.ts::caseOperationMoveVerdicts`, through
  `lib/doc/caseOperationMutations.ts::targetTypeViolations`): each
  destination is a candidate document, and in an app with a menu that
  chooses its case under a parent with no saved parent link each candidate
  runs the link scope solve. Its menu's true kind reads the chain indexes,
  and each candidate's placement plan asks the effective case types, whose
  inference reads the relation catalog, which asks every menu's kind. On
  shape i of `linkScopeFixedPoint.test.ts`, moving one of four updates after
  a form's own case: 4 solves and 4 route analyses (the form as it stands,
  then each of the three destinations below its own case), whether the form's
  own menu chooses under a parent or not.
- The reader's per-link probes (`reader/menus/afterSubmit.ts`), the validator
  rule that prints the whole app per menu and installation profile
  (`rules/queriedChoiceSource.ts`), the agent workspace's re-reduction of
  every pending step, admission's replay of a batch one mutation at a time.

## Found by measuring one edit, not yet fixed

- Per-form answers still keyed by the whole document, which an edit of one
  form derives again for every form: form expression facts, entry datum
  supplies, the case placement plan and what stands on it, the generated
  node plan, the form node graph of a form-link slot's context (a spread of
  the form's facts, `context.ts`), and the query repeat node reads
  (`xform/builder.ts::queryRepeatNodeReads`), which read each field's
  translated prose through `referenceSlots.ts::expressionSlotValues`, so
  they take the localization beside the form's structure.
- Validation rules that run over the whole app outside the table at every
  gate (`lib/commcare/validator/runner.ts`: the app rules, the lookup
  references).
- A field edit's validation scope takes in every form with a form link
  (`lib/doc/incrementalValidationScope.ts::addFormLinkSources`), so a scoped
  gate costs about what the whole one does.
- The two parent-selection rules and `groupedRootCaseNeverChosen` build a
  fresh link projection at every gate (`formLinkProjectionContext` asked
  with a callback, and a `lookupWireNaming` made per call).
- The reconciler's echo applies a batch the store already applied, and on
  equal documents keeps its own object, not the fold
  (`lib/collab/reconciler.ts::refoldDisplayed`), so the echo's answers are
  never the store document's.
- The server runs the full gate on the stored base and target admission
  twice per commit (`lib/db/canonicalCommitKernel.ts`: the base gate of
  `loadStrictAppSnapshotFromRowInTransaction`, and `mutationTargetsInvalid`
  before `prepareMutationCandidate`, which runs it again).

## Not yet measured

- Each stage of the analysis on an app the size of the largest brought in.
- How often the reader rebuilds a whole-app answer per read.
