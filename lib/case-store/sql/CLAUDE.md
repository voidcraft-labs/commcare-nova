# lib/case-store/sql — AST → Kysely compilers

Lowers `Expression` / `RelationPath` AST nodes into Kysely typed-builder calls Postgres executes natively. The test harness is documented in the parent `lib/case-store/CLAUDE.md`; this file holds the compiler-stack contracts.

## Dispatch + the cycle break

Every operand is one `Expression`; condition arms dispatch through the predicate compiler and value arms through the expression compiler. Each dispatch (`compileExpression`, `compileTerm`) is exhaustive: its `never`-typed default throws `unhandledKindMessage`, so a new arm is a compile error. A `choice` term never arrives, because the operation program builder resolves it to the text the XForm prints before the program reaches the store. A `case-type` term compiles to its name as text, and `case-row-type` to the row's `case_type` column. `expressionContextFor` lifts a predicate context into an expression context by attaching a `compilePredicate` callback — that callback is the cycle break letting the expression compiler's predicate-bearing arms (`if.cond`, `count.where`) recurse back without an import cycle. The per-data-type cast/read-operator tables live in one data-only module so extending the `data_type` enum surfaces a single `Record` exhaustivity error. An arm no profile with a Postgres target admits, and a read no reading holds (`closed_on` outside `search`), throws an invariant through `lib/domain/expression/errors.ts::compilerBugMessage`, whose sentence names the profile rule that keeps it out: among them a `session-datum` other than a `selected-case`, and a `project` other than of the chosen case. A case-list filter that reads the case chosen in an earlier menu compiles its id as a bound parameter from the entry's session map (`TermBindings.chosenCaseIds`, module UUID to case id), and a property of it as a correlated read of that case's row (this app, its Project, the menu's case type, not held, inside the restore scope), under the slot's reading; an id that names no such row reads the property as absent. `lib/domain/expression/chosenCase.ts::readChosenCaseProperty` is the one recognizer of that read.

Every type-dependent SQL decision uses `recordQueryContextFor`: a `RecordQueryContext` derived from the current row schemas, lookup-row scope, form field types, search input declarations, and resolved operation identities. This runtime context has no authored slot or device profile. It is rebuilt after lexical rebinding rather than cached beside mutable compiler metadata.

The generic AST also carries contextual case-operation leaves: `field { uuid }`, `id-of { opUuid }`, `acting-user`, and `unowned`. SQL callers that genuinely evaluate an operation must supply `TermBindings.formFields`, `TermBindings.operationIds`, and a server-resolved `TermBindings.actingUserId` when referenced; each runtime identity is bound as data, never interpolated. `formFields` alone admits the real multi-select answer shape (`readonly string[]`); the term compiler serializes that array and casts it explicitly to JSONB, rather than letting node-postgres turn it into a Postgres text array. Other binding namespaces remain scalar. `here` binds `TermBindings.viewerLocation` as one text parameter: the text a CommCare location handler given a browser position returns, two Java `Double.toString` values (`lib/preview/engine/runtimeBindings.ts::viewerLocationText` builds it on the server from the client's checked `{ latitude, longitude }`); `null` or absent compiles to `''`, as both runtimes give before a fix. A `within-distance` center therefore accepts Java's E-notation (`5.0E-4`). `unowned` resolves only to Nova's fixed CommCare `-` sentinel. Case-list/search callers omit submission bindings and the compiler throws a missing-binding invariant if a contextual leaf escapes its admitted context. A worker-record `session-user` or `session-user-property` read is a correlated read of the worker's own case row (`commcare-user`, this app and Project, not held, `hq_user_id` the bound worker id): the row answers when there is one, a property it lacks reading `''`, and with no row the read is the caller's derived record (`TermBindings.workerRecordWithoutRow`, which Preview binds so a viewer whose row was never made reads in a list what a form reads), else `''`. A `session-context` field binds from `TermBindings.sessionContext`, `''` when the identity does not supply it. A session read of worker data (`session-user`, `session-user-property` with no `worker-record` source) binds from `TermBindings.sessionUser`; where the caller states `sessionUserAbsent`, a key the map lacks reads `''` if it is in `readsBlank` (a key every device holds that the caller does not know yet) and otherwise throws `AbsentWorkerFieldError` as the read compiles, as Core refuses a read of a key the device lacks (`XPathNodeset.unpack`). Preview's reads and submissions state it (`lib/preview/CLAUDE.md`); a caller that does not keeps the missing-binding invariant. There is no fallback to UUID text or client-provided identity.

## Relation walks

- Every JOIN-ed `cases` row inside `compileRelationPath`'s subquery applies the `(app_id, project_id)` tenant filter — a missing filter on any intermediate hop would let a walk reach another Project's row. (`owner_id`, the CommCare case-owner, is a separate axis and is NOT a relation-walk filter.) Each JOIN-ed row also applies the HOLD filter (`whereNotHeld` — no active `parked_case_values` entry), the join-side twin of the outer scan's `QueryArgs.includeHeld` exclusion: relation predicates, count-of-related projections, and calculated columns must see the same population as the list beside them, and the opt-in readers never compile relation walks.
- `compilePredicate` first consumes the domain's `normalizeRelationEvaluationScopes`. A scalar leaf with one relation scope becomes one correlated related-row `EXISTS`, so every property in that leaf reads the same row. Separate leaves quantify independently; generic `between` lowers to independent bound comparisons. An explicit `exists(via, where: between(prop(self), ...))` is how an author requires both bounds on one row.
- Any non-self `PropertyRef` surviving predicate normalization is a compiler bug and throws. Predicate compilation never falls back to a scalar `LIMIT 1`, pairwise node-set comparison, or a relation cross-product. `compileTerm` retains its correlated scalar-subquery path only for standalone expression compilation outside the normalized predicate entry point.
- Standalone relational terms (calculated columns, sort expressions, and defaults) canonicalize the walk from `currentCaseType` before both resolving the destination schema and compiling joins. This materializes every inferable `parent` qualifier, treats `any-relation(parent)` as parent-plus-children, and preserves explicit custom-index destinations; SQL must never re-infer a custom identifier from `parent_type` or omit a same-identifier case-type filter that the on-device wire applies.
- `count(self)` reduces to `1`, or `CASE WHEN <where> THEN 1 ELSE 0`; it does not enter the relation-path compiler.
- Every non-self scalar `count` correlates the relation leaf's `anchor_case_id` to the current anchor's `case_id`, before applying its optional leaf predicate. The relation-path subquery contains walks for all anchors; tenancy and leaf filtering alone cannot make a count row-specific. Nested counts use the depth-specific leaf alias for the same correlation.
- **Leaf-alias depth thread.** Hop aliases are isolated by SQL subquery scoping, but the leaf alias is NOT for inner→outer correlation: an inner subquery reusing `rp_leaf` shadows the outer leaf and the correlation collapses into self-equality on the inner row. `relationPathDepth` increments on every recursion into a walk's inner predicate, and `leafAliasForDepth` derives `rp_leaf` / `rp_leaf_<N>` so inner blocks never shadow outer ones. `compileTerm`'s non-self via reads inherit the same depth.

## No raw-SQL escape hatches

The stack emits no `sql.raw`. `sql` tagged templates appear only in `compilePredicate.ts`'s dynamic fuzzy-date helpers, where every interpolation is a typed-builder expression. Three Postgres features that look like they need raw emission are routed through typed-builder primitives instead:

- `today` takes the date of `timezone(viewerTimeZone, now())`: the transaction-stable instant in the viewer's local calendar, matching form/device `today()`, in the same viewer zone as `format-date`. The database session timezone cannot change overdue decisions. A CSQL slot arrives folded: the day there is the one Core's `today()` gives in the viewer's zone, which is the same day.
- `interval` isn't in Kysely's castable types → `date-add` builds through `make_interval(...)`, which returns interval directly. Fixed-duration units multiply a one-unit interval by a `float8` quantity so fractions remain representable. Calendar units check `q = trunc(q)` before adapting to `make_interval`'s integer slot: integral decimal spellings such as `1.0` work, while `1.5` raises instead of Postgres silently rounding it. The compiler resolves the base through the canonical temporal type rules: date bases cast the shifted result back to `date`, while datetime bases remain `timestamptz`, matching CCHQ's distinct `date-add` / `datetime-add` results.
- `datetime-coerce` must match CCHQ CSQL rather than Postgres's session defaults: every NAIVE value — a date-only string AND a zone-less datetime-with-time — resolves as UTC even when the connection `TimeZone` is not UTC (CCHQ parses naive values on its UTC servers). Offset-bearing values still use `timestamptz` parsing so an explicit `Z` or numeric offset wins. Naive `data_type: "datetime"` literals pin the same way, statically, in `compileLiteral`. A custom `datetime` property read is strict (`compileTerm.ts::compileStoredInstant`): its text names an instant only in the shape a writer stores (`yyyy-MM-ddTHH:mm:ss`, any fraction, then `Z`, `±HH`, `±HH:MM` or no offset) and where `pg_input_is_valid` reads it, a naive value as UTC; any other text, padded text included, is `NULL`, so it neither fails the query nor follows the session `TimeZone`. `today` and `format-date` use the viewer's local calendar; `format-date` it parses naive operands and renders wall-clock tokens in the viewer's timezone (`TermBindings.viewerTimeZone`, browser-supplied, no id meaning UTC) because the device formats in ITS local zone and the browser stands in for the device — this keeps calculated columns and client-side date columns showing the same wall time. Every such device reading of the viewer's zone goes through `javaZone.ts`, which reads it as `java.util.TimeZone` does rather than as Postgres's `timezone()` does: an instant's wall clock (`javaLocalTimestamp`), its `%Z` offset (`javaOffsetMinutes`, whole minutes truncated) and a wall clock's instant (`javaWallInstant`, a repeated clock at its later reading, a skipped one forward by the gap) all take the zone's standard offset before 1900-01-01T00:00Z, where the tzdb would give local mean time (`lib/domain/javaZoneOffset.ts`). HQ's readings stay at UTC, where the two agree. Keep the non-UTC Postgres harnesses for the coercion, the literal, the exact/range calendar-search lowerings, and the viewer-zone rendering. The viewer's zone is read exactly as Preview reads it (`viewerTimeZone.ts::resolveViewerTimeZone` over `lib/domain/deviceTimeZone.ts::resolveDeviceTimeZone`): the server's `Intl` names an `Area/Location` zone, `UTC`, or a fixed offset (`+05:30`) for every id a browser reports, slashless names (`CET`, `EST5EDT`, `GMT`) and offsets included, and an id it cannot read refuses with Preview's own message (`ViewerTimeZoneUnreadableError`) instead of reading the worker's dates as UTC. SQL takes `sqlViewerTimeZone`, the same zone as Postgres spells it: a slashless name must never reach Postgres bare, because `timezone()` looks a name up in its abbreviation table first (a bare `CET` is a fixed +01:00 all summer), and a fixed offset is written as a POSIX zone, whose sign is the opposite of ISO 8601's (`+05:30` is `<+0530>-05:30`). A JavaScript reader of the same zone (the submission's numeric comparison, saved Search ranges) takes `resolveViewerTimeZone`. `__tests__/viewerTimeZone.postgres.test.ts` holds both against Preview at instants where each zone's offset changes the day.
- `geography` isn't castable either → `within-distance` builds via `ST_GeogFromText('POINT(lon lat)')` (SRID 4326 default per postgis.net docs), with the WKT composed through `concat(...)` so numerics stay typed-builder arguments.
- `concat` casts every part to `text` explicitly, which is already the AST's per-part coercion rule. Do not rely on Postgres's variadic `concat(any...)` overload to infer prepared-parameter types: the valid one-part editor draft `concat(literal(""))` otherwise fails with `42P18` before the live row sample or match count can run.

A new arm needing an off-surface Postgres feature follows the same shape: find the function-call form that returns the typed value directly; never reach for `sql.raw`.

## Readings

Every compile site states what the rows it reads stand for, in a required
`TermCompileContext.reading: CaseReading` (`lib/domain/expression/temporalType.ts`):

- `casedb`, a device evaluating over its casedb: a browse list's filter,
  calculated columns and sort keys, the filter preview of a module without an
  effective Search, and case operations (`postgres/submissionEnvelope.ts`).
- `results`, a device evaluating over HQ's search results instance: the
  calculated columns and sort keys of an effective Search's results.
- `search`, HQ's case search: an effective Search's composed query, a count,
  and every tenant-wide authoring read (the case workspace, sample data, the
  rename preflight, internal fixed filters), which read the stored truth.

One case-list read can hold two readings, so `QueryArgs.reading` is a
`CaseQueryReading { filter, columns }`: `CASEDB_READING` is casedb throughout,
`SEARCH_READING` is `search` for the filter and `results` for the columns. A
count takes only the filter half (`CaseFilterReading`).
`caseQueryReadingFor(module)` chooses from the module's effective Search,
through the projection `lib/commcare/suite/case-search/xpathQuery.ts` reads for
the wire. Calculated columns and sort keys, ordinary and grouped, compile under
the columns half, the filter under the filter half.

Under `casedb`, `date_opened` and `last_modified` read as the date of
`javaLocalTimestamp(viewerTimeZone, stored_timestamp)`, Core's casedb `DateData`. Under
`results`, `date_opened` is the UTC calendar date of `opened_on` (HQ's
`json_format_date`) and `last_modified` its instant, whose text (a sort key,
an interval column's key) is HQ's `json_format_datetime` built at UTC
(`compileExpression.ts::compileReadingText`), never the session-zoned
`timestamptz` cast. Under `search`, both are
the stored instants, and `closed_on` is readable only there
(`compileTerm.ts::reservedColumnFor`); under any other reading it is an
invariant, because the checker admits it only in an advanced search predicate. The reading follows self, parent and
nested predicate reads, and it decides how a number becomes a date ("Day
numbers") and how a date and time becomes one: under `casedb` and `results`,
`date-coerce` of a date and time is the viewer's day of its instant
(`compileExpression.ts::compileDeviceDay`), the day a device gives once it
reads the text in its own date and clock
(`lib/commcare/xpath/wire/instant.ts::deviceInstantText`), as `format-date`
renders it; under `search` it is the written day, as HQ's search reads it.

Temporal result inference (`resolveCaseListTemporalType`, which takes the
reading) does not revalidate an admitted expression against different property
types. It follows value branches independently of conditions. Under `casedb`, a
mixed date/datetime branch, and a system date compared with an instant, promote
the calendar value to midnight in the validated viewer timezone before
PostgreSQL merges or compares them, because the `Date` Core holds is local
midnight; connection timezone must not decide that instant. No other implicit
promotion exists: the checker refuses an uncoerced date against a date and time
in every profile. Calendar-only branches and custom datetime values retain
their existing shapes.

## Datetime comparisons

Every comparison of two datetimes compiles as an instant comparison, equality
included. A custom `datetime` property is the strict stored-instant read, and a
naive literal pins to UTC; `now` is the transaction instant; `datetime-coerce`
of text or a date is `compilePinnedInstant(value, "UTC")`, so a date is UTC
midnight, HQ's meaning; `datetime-coerce` of a number is that many days of
elapsed time after the UTC epoch (`coreDayNumber.ts::compileEpochDayInstant`,
24-hour intervals, which no zone's daylight saving moves). A `casedb` system
date is the viewer-midnight instant of the `DateData` a device holds, a
`results` `date_opened` is the UTC date the results instance holds, and a
`search` system date is the stored instant.
`__tests__/instantOrdering.postgres.test.ts` computes each verdict of the
operand and pair table Core's `InstantOrderingRuntimeTest` reads from the
operands' instants, and holds Postgres to it under every reading, in four viewer
and session zones chosen apart.

## Two-valued predicates

A predicate over a missing value is false, never SQL `NULL`. So `not`, `!=` and
`= ''` keep a case that lacks the property, as a device (an absent node unpacks
to `''`, and `!=` negates `=`) and HQ (`!=` and `not` are `NOT` of the match)
both keep it. The compiler maps unknown to false at each negation point,
`NOT coalesce(<clause>, false)`: under `not`, under `missing(self, where)`, and
for `neq`, which is the negation of the `=` atom at the leaf, after relation
normalization (rewriting first would turn `exists(R, p != x)` into
`not(exists(R, p = x))` and flip the empty relation). A positive atom stays
bare, where `NULL` and false both exclude the row, so its expression index
still applies; `and`, `or` and `CASE` are monotone, so mapping unknown to false
at the leaves equals mapping the whole. A condition read as a value
(`compileExpression`) is `coalesce(<condition>, false)`.

Equality is `compilePredicate.ts::compileEquality`. A comparand decided before
the query runs (a literal, a bound term, `here()`'s bound position) that is
blank makes the comparison the absence check of the other operand, whatever its
type, decided in JavaScript so the positive comparison keeps its index. Two
operands read per row that both read as device text are also equal when both
are blank, as `'' = ''` is on a device; numbers and temporal values are not,
because a device compares a blank number as `NaN` and the instant lowering reads
a blank as no instant. An ordering against a decided blank comparand is false.
A literal `null` is a decided blank comparand, the same as `''`: the device's
wire (`lib/commcare/xpath/wire/fromExpression.ts::wireLiteral`) and a CSQL
search (`lib/commcare/csql/emitter.ts`) both print it as `''`, so
`p = null` is the absence check of `p`, `p != null` its two-valued negation,
an ordering against it is false, and an `in` member that is `null` keeps the
cases that lack the property.
`is-blank` is `coalesce(text, '') = ''`, so absent, JSON `null` and empty text
all read blank.

A read standing where a condition belongs is Core's `toBoolean` of the value it
unpacks to (`compilePredicate.ts::compileBareRead`): a form answer's truth is
decided in JavaScript from its binding and what CommCare holds it as
(`TermCompileContext.formFieldHeld`, else its type), so the text `false` of a
yes or no is false while the same text typed as an answer is true, a number is
true where it is not zero, and a blank, which an answer left out of the form
binds, is false; a read the row holds is true where its text is not blank. The
record rule set admits only the yes or no; a form's own open and close
conditions take Core's coercions and admit any read.

Two equalities of types the checker otherwise keeps apart lower as Core
compares them (`compilePredicate.ts::coercedEqualityOf`, over the domain's
`coercedEquality`). A whole number against the text of one compiles as the
number comparison, the literal read as its number. Text against a number
literal compiles `compileTextAsNumberEquality`: the device text trimmed as
Java trims, read as a `float8` where it has `toNumeric`'s plain decimal shape
and equal within `1e-12`, else, for a whole-number literal in `int` range, as
a `year-month-day` text whose fields are those of the day `date(n)` gives
under the reading (`coreDayNumber.ts`), else no number, which equals nothing.
Every cast sits behind its shape guard, so no text fails the query.
`__tests__/recordCoercions.postgres.test.ts` holds both to the control
`proof/native/core/resources/numeric-coercion/comparisons.json` that
`NumericCoercionRuntimeTest` holds Core to.

## Day numbers

`coreDayNumber.ts::compileCoreDayNumber` compiles `date-coerce` of a number by
reading. Under `casedb` and `results` it is Core's, in the validated viewer zone
`z`: `n` truncated toward zero as Core's `toInt` does, then
`javaLocalTimestamp(z, E + n * interval '24 hours' + interval '12 hours')::date`, with
`E = timezone(z, timestamp '1970-01-01 00:00:00')`, as `DateUtils.dateAdd`
computes it; the `integer` cast refuses a day outside the `int` range as Core
does. Under `search` it is HQ's calendar arithmetic,
`date '1970-01-01' + trunc(n)::integer`. The two agree except in the five Pacific
zones whose offset moved by more than twelve hours after 1970, where a device's
list and HQ's search differ by a day and Preview shows each as its runtime does.
A date read as a number is reached once, by text compared with a whole
number (above), which compares the text's fields with the day `date(n)` gives
rather than counting the text's day; it parts from Core only before
1582-10-15, which Java counts in the Julian calendar, and, in Web Apps, in a
zone twelve or more hours from UTC, where Formplayer counts from UTC's 1970.

## CSQL slots arrive folded

Preview evaluates a Search's runtime segments, runtime choices and obligations
in the browser, and `lib/commcare/csql/fold.ts::foldCsqlRuntime` replaces each
with a literal, its chosen branch or `match-none` before this compiler runs, so
no runtime leaf reaches a CSQL compile. Preview folds the rows of the case list
filter and the advanced inputs' predicates (`lib/preview/engine/searchCsqlRuntime.ts`);
a simple input arrives as the literal its answer is. A row neither Preview's
evaluator nor its XPath worker could work out never reaches this compiler: the
Results read refuses the search (`SearchCsqlRuntimeWire.unevaluated`), as it
refuses a row left holding a device-only read no value arrived for. Any other
node no value arrived for compiles through the ordinary bindings
(`TermBindings.searchInputs`, `sessionContext`), which leave the CSQL path
otherwise. A read keyed by case ids (the registered case) compiles no row of
the search. Equality with a safely representable whole-number literal on a
custom date field reads its exact stored text. HQ parses the number in the
server query, so the worker's 32-bit integer bound does not apply. For
example, `dob = 3` matches a retained `3`, and `003`, `3.0` and calendar
dates have different spellings.
`value-list` compiles to `<anchor's stored text> in (<item>, …)`,
HQ's exact `terms` on the text a case holds (`compileTerm.ts::compileStoredText`:
`properties->>'p'` uncast, a system anchor its column, a multi-select its
choices joined by spaces), each item bound as the text the device sends and
none dropped; a `''` item matches the property absent or empty, and `!=` is
the two-valued negation (`compilePredicate.ts::compileValueListEquality`). A
number property and a time property are the two respellings, because Nova
stores neither as the text a device wrote
(`submissionEnvelope.ts::storageValueFromEvaluation`). A number's stored text
is its canonical spelling (`formatNumeric`), and each item that reads as a
number is compared as the text Nova would store for it (`'1.10'` as `'1.1'`,
as HQ finds the case a device wrote `1.10` for). A time is stored as its wall
clock with the `Z` storage tag (`10:00:00.000Z`; `10:00:00Z` from before the
millisecond rule), where a device writes the bare `HH:MM:SS.mmm` that HQ
holds, so each item that reads as a time is compared as the typed `time` a
single value's equality compares (`'10:00:00.000'` finds that case, as HQ
does), and an item that reads as no time matches no time. A date needs no
respelling: a device writes `yyyy-MM-dd` and Nova stores that text. The
divergence left: HQ matches only the exact spelling, so where the item or the
device's text is not the canonical one (a case a device wrote `05`, an item
`'5.0'` for a case written `5`, an item `'10:00'` for a time written
`10:00:00.000`), HQ finds nothing while Nova finds every spelling of the
same number or clock.
A blank item is the other: HQ reads a list with a terms query and never as
its missing-property check (`es/case_search.py::case_property_query` takes
the `case_property_missing` branch only for a bare `''`), so it finds a case
whose property a device wrote blank and not one that never held the property.
Nova stores both as the key's absence, so a `''` item, fixed or a runtime
value that is blank, finds both, the same blank `= ''` reads everywhere in
Nova. A Search field's condition authors lists in the builder, the record
dialect and MCP, so an authored search meets both divergences; a list item
that is the field's own answer, read inside its `when-input-present`, is never
blank. A
`within-distance` whose radius or unit is a value (a browse list's filter can
hold one; a CSQL slot's fold makes both literal) compiles as a `CASE` over the
nine units' meter factors (`lib/domain/expression/distance.ts::METERS_PER_DISTANCE_UNIT`),
the radius read as Core's `number()` reads plain decimal text; an unknown unit
or a radius not above zero matches nothing. `if` and `switch` over clauses
compile as `CASE WHEN` (`compileExpression.ts::compileIf`), a null condition
taking the else branch. `datetime-coerce` of a number is epoch days as an
instant (`coreDayNumber.ts::compileEpochDayInstant`).

## Case-list sort keys

A Results read orders by the case list's order plan
(`lib/domain/caseListOrder.ts`), each rule one `SortKey` of `lib/case-store/store.ts`. Each key compiles under the read's columns reading (`QueryArgs.reading.columns`, "Readings").
Most keys are an `Expression` this compiler already compiles (a property,
a calculation, a select's label `switch`, a link's markdown `concat`), read as the text a device reads
(`compileExpression.ts::compileDeviceTextExpression`): a multi select's stored
JSON array is its tokens joined by one space, blank when none is selected. A
custom date-and-time property reads as the text a device holds, CommCare HQ's
text of its instant (`HQ_DATETIME_PATTERN` at UTC over `compileStoredInstant`),
and its stored text where it names no instant, so rows saved in either
spelling order by the moment, whatever the session's zone. The
comparator is applied where a key becomes
`ORDER BY`, in `lib/case-store/postgres/store.ts::query` and `queryGrouped`, as
typed-builder expressions: text is the value lowercased with Unicode case
mapping and compared by code point (`lower(coalesce(... ::text, '') collate
"pg_c_utf8") collate "C"`, Postgres 17 and later, no ICU), as Core compares
`toLowerCase()` strings; integer and decimal read a number only where the
trimmed text is a plain decimal (`^-?[0-9]+(\.[0-9]+)?$`), truncated toward zero
for integer, with anything else sorting after every number ascending. A leading
blanks term puts a blank and a missing property first or last as the rule says,
whatever its direction, because Postgres puts `NULL` last ascending and Core
places blanks by the rule's `blanks`, which is the rule's own and follows its
direction only where the author says nothing.

A mapping's position is a key of its own (`mapping-position`): the device
orders an ID mapping or an image map by `selected()`, which finds an entry as
one space-separated token of the value, so `store.ts::compileMappingPosition`
tests each entry with `strpos` over the padded device text.

The other key that is no `Expression` is an interval column's shown text: a
date difference, which `arith` refuses. `compileIntervalText.ts` is its own
compiler entry, built from typed-builder calls, spelling the branches the
device evaluates and `formatIntervalForPreview` shows. It reads the stored
value as text and guards it before any cast: a value is a date only where it
has the shape Core's `date()` reads (`year-month-day`, alone or before `T`)
and `pg_input_is_valid` (Postgres 16 and later) reads it as an instant, so
malformed text and the words Postgres reads as instants and a device does not
(`infinity`, `epoch`, `today`, ...) yield their raw text and never fail the
query. Its calendar day is the one Core's `date()` gives: the authored
`year-month-day` is kept, a time without an offset is a wall clock in the
viewer's zone, and a time with an offset moves only its clock into the viewer's
zone (`DateUtils.parseDateTime`), so `2026-10-22T02:30:00Z` counts as 22
October in Los Angeles, as Preview's `XPathDate.parse` counts it. An instant's
own local day (`compilePinnedInstant`) would count that one day earlier.

## Numeric expressions

Numeric and boolean literals carry their SQL type explicitly, so expressions such as
`1 + 2` work as prepared statements. Whole numbers in int4 range use `integer`;
fractions and wider numbers use `numeric`. Explicit authored types still win.
`div` is real division; `quotient` is explicit truncating division. `negate` negates its operand read as `numeric`. Every arithmetic node preserves its grouping, including a nested right operand
with the same precedence: `10 - (5 - 2)` must return `7`.

Numeric coercion binds its input through `text` before the numeric cast. Inside
`if`, `switch` and `coalesce`, the operand's text value is also gated by the
enclosing branch conditions before casting. An outer `CASE` alone is insufficient:
PostgreSQL can fold invalid constant arithmetic during planning even when a
row-backed condition never chooses it. Carry every enclosing condition, preserve
the first matching switch case and the first nonblank coalesce value, and treat a
null condition as the else/fallback branch. Executing arithmetic on invalid
numeric text still fails, as does division by zero; this is not a general
null-on-error rule.

A helper that reads its operand more than once binds it first (`bindOnce.ts`):
the operand is projected once in a private one-row subquery with `OFFSET 0`, and
the body reads the projection. Compiled operands are SQL text, so a helper that
names its operand twice doubles it, and nested helpers multiply: before the
binding, `format-date` over a stored date and time compiled to 350 KB and 4,194
parameters. The Java zone helpers (`javaZone.ts`), `compilePinnedInstant`,
`format-date`'s instant, wall clock and `%Z` offset, a stored instant's text,
`coreSortNumber`'s trimmed text and day, a time-since column's text and elapsed
days, text compared with a number (`compileTextAsNumberEquality`), a month or
year quantity, and a case mapping's value each bind their operand. Bind only an
operand the body reads on every path, so the subquery, which runs wherever the
operand stood, evaluates nothing the inline form skipped; a value read only
under a guard is bound inside that guard. `readOnce` skips a value that already
is a bound reference.

A predicate whose arms each read one operand (`in`'s equalities, `between`'s
two bounds, the typed and both-blank arms of a two-operand `=`) compiles it
once for all of them (`compilePredicate.ts::compileSharingOperands`,
`bindOnce.ts::SharedOperandScope`): `compileExpression` hands each arm a
reference and records what the operand compiled to, and the predicate binds it
around the arms only where every arm compiled it to one same SQL at the same
row; otherwise the arms compile again without it. An arm that reads an operand
only under a guard (a search bound's `case when <uncertain>`) compiles it
outside every sharing scope, so it is never bound: a binding would compute it
where the guard skips it. A term is never shared: it reads a column, a stored
property bare where its index applies, or a value decided before the query
runs. A list's sort key's value is a hidden select-list column of the fully
filtered read, so a value that reads the row, or a stable function such as
`today()`, is computed once for each row the list holds and never for a row a
join or filter removes (a held case, a case the restore leaves out) or for a
list that holds none. A value Postgres folds while it plans (literals and bound
inputs under immutable operators) is computed then, whatever the list holds,
so one that fails fails every read of the list. The read is wrapped with
`OFFSET 0` and the query around it orders, windows and pages by terms that read
those columns (`postgres/sortKeys.ts::sortedBy`). A datum's own order, where a
completed Search gives one, is the first such column, and creation time then
the case ID are the last, so the order is total and pages of one list never
show a row twice or skip one. A page of a list (`postgres/store.ts::readCasePage`
with a limit or a positive offset, `readsAPage`, and every grouped read,
`readCaseGroups`) chooses, orders, clusters and windows its rows with no
display column, then computes the calculated, related-case, count, distance and
held-on-device columns in a query around those rows alone, ordering them again
there: a display column costs only what the page holds, and one that fails for
a row outside the page cannot fail it. That outer statement declares the
restore's CTEs; the reads beneath it name them (`withoutCtes`), so the closure
is computed once.

`__tests__/operandBinding.test.ts` holds every date operand, in every
`format-date` token family, in each filter shape (compared with text and with a
number, in a list, between two bounds), a column, and a list's whole order as
the store composes it, to one property read, one embedding of the operand's
SQL, and a size bound.

Selected branch indices and preceding coalesce values use private one-row projections
with `OFFSET 0` to prevent planner flattening. Guards refer to projected columns,
so numeric fallback chains do not recursively duplicate parameters and a switch
relation count executes once per row. Keep nested projection aliases distinct.
Keep the final coalesce fallback inside `COALESCE`, where an unknown bound input
inherits the preceding SQL type. Switch dispatch retains its authored comparison
context; numeric question discriminators carry an explicit numeric cast and a
literal null discriminator selects the fallback.

## Blank semantics

`is-blank` matches absent-or-empty, the one absence meaning Nova's Postgres runtime and every CommCare wire target can preserve identically. A comparison with the literal `''` compiles as the same check ("Two-valued predicates").

Computed and bound scalar operands check their text projection for null or empty.
Comparing a numeric, boolean, or timestamp value directly to `''` makes Postgres
cast the empty string into that type and can fail before filtering any rows.
Property checks retain their storage-aware blank semantics.

`coalesce` skips null and empty values, preserving the selected value's type. The last argument is the fallback even when blank, matching the form runtime.

For `if`, `switch` and `coalesce` result branches, an unanswered bound `int` or
`decimal` question projects to typed numeric `NULL`; an answered question keeps
the same numeric result type, including inside nested branches. Submission storage omits
that property on create and removes it on update; a false per-write condition
preserves the old value instead. Text blanks remain empty strings and zero
remains numeric. This projection is confined to direct result branches;
arithmetic retains the coercion contract above.

Typed temporal literals are the one intentional editor-draft exception: an optional date, time, or datetime control commits `""` while unset, and the live Results preview executes that AST immediately. `compileLiteral` must pass temporal strings through `nullif(value, '')` before the cast, so the unset draft becomes typed SQL `NULL` (and therefore no match) instead of a raw Postgres `22007` error. Non-empty malformed values still reach the cast and fail; this is not a general parse-error catch or a widening of valid temporal syntax.

## Tenant-scope contract

No dispatch entry point emits the outer-query `(app_id, project_id)` filter — the caller that emits the outer `selectFrom('cases')` owns it (`PostgresCaseStore`). The compiler stack owns only the JOIN-side `project_id` filter inside relation walks. The two halves together make cross-Project reads structurally impossible.

## Barrel-only surface

External consumers import from the package barrel. Internal helpers stay package-private — their existence is the dispatch shape, not part of the public contract.

## Compiler test boundaries

Execute value semantics against Postgres: assert returned values and rows, and use
`pg_typeof` when the SQL type is itself the contract. Parameter counts and SQL
fragments cannot prove tenant filtering, relation direction, casts, or correlation.
Keep compile-only tests for preconditions and parameter binding; the large restore
plan test intentionally inspects the planner, and `operandBinding.test.ts` counts
the property reads and bytes of compiled date operands, because each protects a
measured query cost regression.

Adversarial tenant fixtures may explicitly defer only `cases_project_app_tenant_fk`
inside the rollback harness to test compiler filtering independently of storage
constraints. State that the rows are intentionally invalid and never commit them.
Ordinary fixtures retain immediate constraint checking. At each relation hop,
make a wrong identifier, depth, type, app, or Project change the expected result;
do not use an alternate valid path that reaches the same destination.

### Submission value bindings

A form field binding follows its canonical semantic type, including Hidden
Values whose calculation inherits multi-select. The instance carries such
calculations as space-separated text; the term compiler converts that lexical
value to a JSONB array before SQL evaluation, just as it does visible
multi-select arrays. Other text bindings remain text.

An empty temporal operand is SQL NULL before date, datetime, and date-add
casts, including constant operands in untaken branches. A nonempty malformed
operand still fails. Submission evaluation attributes SQL temporal format and
range failures to the operation, property slot and source field identities,
retaining the original database cause and rolling back all effects.

Core trims restored property text through U+0020 at either end. Queries over the device case database and signed form openings apply that rule before comparing or copying a leaf. A saved property named `case-id` reads as the opaque case ID. The effective owner comes from the restored `userid` entry. Online Search still reads indexed values with their stored spelling.
