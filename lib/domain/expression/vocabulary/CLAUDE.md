# Expression vocabulary: the admission table

One table says which functions an expression can hold and where each may
stand. Every other function list is a projection of it; no consumer keeps a
list of its own.

- `functions.ts` — one row per function: each Core function
  (`jr-fn:*`), each handler a Core site installs (`jr-handler:*`, with the
  site that installs it), each Nova spelling printed through other Core
  functions (a lowering, with its targets) and the two path initializers.
  A row carries the Core signature, its effect (Core's
  `VolatileXPathFuncExpr` classes), whether a document stores it as the
  `call` arm or as arms of its own, whether the record dialect parses it,
  its case-store compiler group, whether a form's case change computes it
  (and in which members), and whether the worker's Search settings evaluate
  it. `finiteNumber` marks calls whose numeric result is always finite.
  A restored Search filter uses this to stop at a present value in
  `coalesce`. The `integral` flag alone allows NaN, as with `int`.
  `textArguments` names the positions Core reads as text and nothing
  else, where a number, a yes or no or a date fails for every input
  (`__tests__/textArguments.test.ts` holds each to Core's failure in the
  function vector golden). No cell refuses such a value: CommCare holds it
  and fails when it runs, so Nova holds it, every evaluator fails the run
  as Core does, and the function card, the authoring guide and the function
  reference say so.
- `csqlFunctions.ts` — the functions HQ's case search registers.
- `names.generated.ts` — `CORE_FUNCTION_NAMES` and the stored
  `CALL_FUNCTIONS` enum, whose bytes the served tool schemas carry.
  `__tests__/surfaceParity.test.ts` rewrites it with
  `NOVA_WRITE_FUNCTION_NAMES=1`.
- `sites.ts` — where CommCare evaluates each slot. `SLOT_SITES` names a site
  for every slot (the compiler holds it total over the slot names), and each
  site states the rule set the slot starts in, whether Core installs `here()`
  there (with the surface registrations that show it), whether the device's
  Java Pattern engine reads a pattern, whether the device chooses between
  clauses before a search is sent, whether CommCare HQ's case search reads
  the slot, which calls a record rule there holds, and whether `position()`
  reads a row there.
- `cells.ts` — the cells: a `call` at a slot with the facts of the place it
  stands (the rule set at that node, a test of each device case row, which
  search reads it, and the argument shapes the checker recognizes),
  `here()`, `matches-pattern` and an `if`/`switch` as a record condition. A
  cell is held, held within a scope the checker still finds (a row
  position, a Date and time starting value, supplied Search results),
  refused by CommCare (with evidence from the surface) or refused by a named
  Nova checker rule. `typeChecker.ts::admission` reads one cell for every
  `call`, `here()`, pattern match and record conditional; the scope a held
  cell names, and the collection, scope, supply and type rules, stay in the
  checker. The builder's menus read the same cells. A device list's filter
  (as a test of each case) and the calculated sort on any menu
  (as each case's value) hold the functions Core evaluates again for every
  case (`caseRowDraws.ts`): `random()` and `uuid()`, which draw, and
  `sleep()`, which waits and returns its second argument; a record rule types
  `sleep(ms, value)` as `value` (`typeChecker.ts`), and the case store
  returns that value without waiting. If Search also sends the list filter
  to HQ, the filter cannot use any of these three calls. This restriction
  leaves the device's calculated sort unchanged.
  Search prompts also use record rules, but Core runs their required
  conditions and validation before sending the search
  (`RemoteQuerySessionManager.validateUserAnswers`). Preview evaluates the
  same printed XPath, even for reads of restored cases. A prompt check can
  therefore use `sum` and a draw together. The case store cannot
  (`caseRowDraws.ts`, `__tests__/caseRowDraws.test.ts`).
- `admission.ts` / `admission.generated.json` — every cell in one record,
  site by site with the slots each site holds.
- `vectors.ts` — the function vectors: every Core function's base calls,
  each argument replaced by every input class, and the bracket's result
  classes. CommCare Core answers them in the proof lane
  (`proof/native/core/FunctionVectorRuntimeTest.java`) and its answers are
  the committed golden (`proof/native/core/resources/function-vectors/`);
  `vectorWitness` says what witnesses each row.

Projections under their historical names: `expressionFunctions.ts`
(`FUNCTION_REGISTRY`, the `CASE_*` sets, `WORKER_SEARCH_SCALAR_CALLS`, the
Core half of `QUERY_FUNCTIONS`), `lib/commcare/xpath/functionCapabilities.ts`,
and `ruleSets.ts::workerSearchValue` / `profiles.ts::isSearchPromptConstraint`
/ `isSearchPromptDeviceExpression`, which read the slot's site.

## What holds the table

- `__tests__/characterization.test.ts` holds every verdict, error reason,
  reader entry and admitted type of every probe in every slot to
  `baseline.generated.json`, recorded by the checker as it stood before the
  table replaced its hand-kept lists. The probes are data
  (`probes.generated.json`, written from the hand-kept registry at the
  same point: each call at its least arity with literal and typed
  arguments, below its least, at and above its most, and as a test of each
  device case row), so no probe is rebuilt from the row it tests. It also
  holds each site's rule set and HQ search reading to what `slotContext`
  gives each fixture slot.
- `__tests__/registrySnapshot.test.ts` holds every projected list (arities,
  types, the argument sets for 0 to 12 arguments, result typing, each
  function set and the `CALL_FUNCTIONS` order) to `registry.generated.json`,
  written from the hand-kept lists. It has no write mode.
- `__tests__/cells.test.ts` holds each cell a fixture slot's probe reaches to
  that probe's recorded verdict, every CommCare refusal to surface evidence
  (no registration of the handler evaluates the site; HQ's case search
  registers no such function), `admission.generated.json` to the
  derivation, and the Nova refusals to `novaRefusals.frozen.json`.
- `lib/preview/xpath/__tests__/functionVectors.test.ts` and
  `lib/case-store/sql/__tests__/functionVectors.postgres.test.ts` hold
  Preview's evaluator and the case store's compiler to Core's golden. A
  difference either fails or is named, with the lane that owns its fix, in
  the test's `LANES`; a named function must still differ, so its fix
  removes the line. The case store compares every function the table gives
  a case-store group or a value arm the test builds, and names the rest
  from the table.
- `lib/commcare/reader/expressions/__tests__/callFunctions.readBack.test.ts`
  pins the calculated column's calls by hand, apart from the table.

## Moving a cell

A change that moves a cell to held rewrites `admission.generated.json`
(`NOVA_WRITE_ADMISSION=1`) and the baseline
(`NOVA_WRITE_ADMISSION_BASELINE=1`), removes the moved entries from
`novaRefusals.frozen.json` by hand, and lands in the same pull request as
its witnesses: the surface key, the function's Core behavior, a walk at each
site and an HQ-authored variant. No write mode touches
`novaRefusals.frozen.json`, so a new Nova refusal is a hand edit made only
with the user's decision; the baseline's write mode refuses to record a
probe the baseline admits as refused unless `NOVA_ADMISSION_NARROWS=1` names
that decision. A cell moved to refused by CommCare names a failure witness
and an accepted neighbor.
