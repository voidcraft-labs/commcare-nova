# Whole-app answers in step with the app

How Nova derives answers about a whole app from its document, what is still
wrong with how it does so, and the order the rebuild lands in. This plan holds
only what is not built yet. Each stage removes its own section when it ships.

## The problem

Many answers come from the whole document: each form's case links, the app's
entry routes and the case types carried along them, the relation catalog,
expression types, the reference index. Since the work that brings CommCare HQ
apps in, a question about one form needs those whole-app answers.

Three things were wrong with how they are derived. The first is fixed.

1. **An answer was remembered for one exact frozen object.** Fixed: an answer
   is remembered for the document's value, which every holder of the same
   settled parts shares (`lib/domain/settled.ts::documentValue`). A document
   with a part still open, and a draft, still get none.
2. **A mutation batch asks whole-app questions of the draft it is writing.**
   They exist only to keep the reference index current between mutations,
   which no reducer reads. Each costs a pass over everything written so far.
3. **The analysis is question-driven.** A narrow question re-enters whole-app
   work, the same per-form walk runs from four callers, and nothing carries
   from one version of a document to the next, so every edit derives every
   whole-app answer again.

About sixty derivations each keep their own memo, under four different rules
for when to remember. The domain layer's now share one rule. The rest
(`lib/commcare`, `lib/doc`, `lib/preview`) remember per object asked, which is
in step with the app but derives again for each object that holds the same
document.

## Measured

Counts of the app's route derivation (`retainedCaseChoices.ts::caseFrames`) at
6, 12 and 24 menus of one 20-question form each. A flat count is in step with
the app. `lib/doc/__tests__/wholeAppDerivationCost.test.ts` holds the first
four rows at two sizes.

| What runs | Before | Now |
| --- | --- | --- |
| Expression facts of every form, asked of the builder's live document | 145, 577, 2,305 | 1, 1, 1 |
| The same after one edit | 145, 577, 2,305 | 1, 1, 1 |
| The link a parent read follows, once per question, live document | 2,880, 11,520, 46,080 | 0, 0, 0 |
| The plan features of a document copied at its root | 6,198, 24,780, 99,096 | 0, 0, 0 |
| The commit gate on a batch that removes half the forms, app with a write to a parent case | 29, 56, 110 | unchanged |
| The birth batch of a bring-in (139, 271, 535 mutations) | 52, 106, 214 | unchanged |

The last two rows grow with the batch, and each derivation walks the app, so
their time is the square of the app. Stage 2 removes them.

## Where it is going

Five rules. Each makes a slow path impossible to write, not merely absent.

1. **A document a reader holds is a value.** Nothing outside a reducer holds a
   document that can still be written. The doc store holds the document as one
   frozen value, the one the commit gate checked.
2. **An answer is derived once per document value,** in one table per layer.
   No derivation keeps its own memo or decides for itself when to remember.
3. **A reducer writes a draft and reads only the structure beside what it
   writes.** Everything derived is computed from the batch's result.
4. **The link and route analysis is one staged pass:** a summary per form,
   then the route graph and its one fixpoint, then lookups. An unchanged
   form's summary carries to the next version, so an edit costs what it
   changed.
5. **No loop makes a document per entity.** A what-if question is a parameter
   of the analysis.

## Stages

**Stage 2. A batch asks nothing whole-app of its draft.**
- The reference index of a batch's result is patched from the base's index and
  the carriers the batch touched, after the batch. `applyOne`'s maintenance
  bracket, `relationEvidence` on a draft, `withHeldDraftReads` and the draft
  branch of expression inference go.
- The reads that must see the same batch's earlier writes stay as named
  structural functions: the first-menu-case and after-submit reconciles
  (`mutations/modules.ts`), a form's layout, parents and anchors.
- The rename plans once, from the base. The translation prune and the
  write-mark drop run on the result.
- `fieldCaseWriteViews` stops reading `doc.refIndex`, so inference no longer
  depends on whether a document carries an index.
- Check: index parity fuzz (patched equals built) extended with renames and
  catalog adds; a batch-equivalence fuzz; the two rows above go flat; the
  bring-in's byte-cap read.
- Three reads to settle with tests first: an index edge whose property joins
  the catalog later in the same batch; a rename of a property only a writer
  declares; a multilingual birth batch whose catalog arrives last.

**Stage 3. One document value everywhere, one table of answers.**
- The doc store holds `{ doc, ...bookkeeping }`; the overlay merge and its
  list of bookkeeping keys go.
- Every birth is frozen (`emptyBlueprintDoc`, test `buildDoc`, the writable
  hydration's callers); the six private Immers with freezing off go.
- Each root spread becomes a frozen derived document or disappears with the
  key it added (`fieldParent`, `caseTypes ?? []`).
- A nominal type for a document value; every whole-app derivation takes it.
- Every memo keyed by a document moves into one table per layer, which alone
  decides when an answer is kept. The shelves in `settled.ts` then have
  nothing to do and go with the `isDeeplySettled` gates.
- Check: a typecheck file where a draft, a spread and a plain object are each
  refused; a lint rule against a memo keyed by a document outside the tables.

**Stage 4. The staged analysis.**
- `caseLinkOwners.ts`, `retainedCaseChoices.ts`, `advancedModule.ts`,
  `advancedEntryDatums.ts` and `appCaseRelations.ts` become stage bodies that
  take the stages above them and never a document to recurse on.
- `formLinkProjectionContext` becomes an answer of the document, with its
  three observer callbacks turned into data so a remembered projection still
  reports.
- One definition each of "this menu is Advanced" and "this menu owns this
  form".
- The old functions stay as the oracle over the proof corpus until they agree
  everywhere, then go.
- Check: a structural edit derives the summaries of the forms it touched and
  the graph stages only when a summary changed; export bytes unchanged.

**Stage 5. No what-if loops.**
- The reader's per-link probes (`reader/menus/afterSubmit.ts`), the validator
  rule that prints the whole app per menu and installation profile
  (`rules/queriedChoiceSource.ts`), the agent workspace's re-reduction of
  every pending step, admission's replay of a batch one mutation at a time.

## Not yet measured

- Whether inference types a document differently with and without its
  reference index (`caseWriteViews.ts::fieldCaseWriteViews` reads it).
- Each stage of the analysis on an app the size of the largest brought in.
- How often the reader rebuilds a whole-app answer per read.
