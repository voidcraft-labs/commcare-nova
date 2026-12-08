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
  its case-store compiler group and whether the worker's Search settings
  evaluate it.
- `csqlFunctions.ts` — the functions HQ's case search registers.
- `names.generated.ts` — `CORE_FUNCTION_NAMES` and the stored
  `CALL_FUNCTIONS` enum, whose bytes the served tool schemas carry.
  `__tests__/surfaceParity.test.ts` rewrites it with
  `NOVA_WRITE_FUNCTION_NAMES=1`.
- `sites.ts` — where CommCare evaluates a slot, as far as admission needs it:
  which sites install `here()`, read a pattern with the device's Java
  Pattern engine, or evaluate a Search prompt before the query is sent.
- `cells.ts` — the cells: a `call` at each record reading, `here()`,
  `matches-pattern` and an `if`/`switch` as a record condition. A cell is
  held, refused by CommCare (naming the surface key that shows it), or
  refused by a named Nova checker rule. `typeChecker.ts::admission` and the
  builder's menus read cells and nothing else for these decisions.
- `admission.ts` / `admission.generated.json` — every cell in one record.

Projections under their historical names: `expressionFunctions.ts`
(`FUNCTION_REGISTRY`, the `CASE_*` sets, `WORKER_SEARCH_SCALAR_CALLS`, the
Core half of `QUERY_FUNCTIONS`) and `lib/commcare/xpath/functionCapabilities.ts`.

## Moving a cell

`__tests__/characterization.test.ts` holds every verdict, error reason and
reader entry of every probe in every registered slot to
`baseline.generated.json`, recorded before the table replaced the hand-kept
lists. `__tests__/cells.test.ts` holds `admission.generated.json` to the
derivation and lets its Nova refusals only shrink. A change that moves a
cell rewrites both records (`NOVA_WRITE_ADMISSION_BASELINE=1`,
`NOVA_WRITE_ADMISSION=1`) in the same pull request as the witnesses for it:
for a cell moved to held, its surface key, the function's Core behavior, a
walk at each site and an HQ-authored variant; for a cell moved to refused, a
failure witness and an accepted neighbor.
