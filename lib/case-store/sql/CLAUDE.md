# lib/case-store/sql — AST → Kysely compilers

Lowers `Expression` / `RelationPath` AST nodes into Kysely typed-builder calls Postgres executes natively. The test harness is documented in the parent `lib/case-store/CLAUDE.md`; this file holds the compiler-stack contracts.

## Dispatch + the cycle break

Every operand is one `Expression`; condition arms dispatch through the predicate compiler and value arms through the expression compiler. Each dispatch (`compileExpression`, `compileTerm`) is exhaustive: its `never`-typed default throws `unhandledKindMessage`, so a new arm is a compile error. A `choice` term never arrives, because the operation program builder resolves it to the text the XForm prints before the program reaches the store. A `case-type` term compiles to its name as text, and `case-row-type` to the row's `case_type` column. `expressionContextFor` lifts a predicate context into an expression context by attaching a `compilePredicate` callback — that callback is the cycle break letting the expression compiler's predicate-bearing arms (`if.cond`, `count.where`) recurse back without an import cycle. The per-data-type cast/read-operator tables live in one data-only module so extending the `data_type` enum surfaces a single `Record` exhaustivity error. An arm no profile with a Postgres target admits, and a read no reading holds (`closed_on` outside `search`), throws an invariant through `lib/domain/expression/errors.ts::compilerBugMessage`, whose sentence names the profile rule that keeps it out: among them a `session-datum` other than a `selected-case`, and a `project` other than of the chosen case. A case-list filter that reads the case chosen in an earlier menu compiles its id as a bound parameter from the entry's session map (`TermBindings.chosenCaseIds`, module UUID to case id), and a property of it as a correlated read of that case's row (this app, its Project, the menu's case type, not held, inside the restore scope), under the slot's reading; an id that names no such row reads the property as absent. `lib/domain/expression/chosenCase.ts::readChosenCaseProperty` is the one recognizer of that read.

Every type-dependent SQL decision uses `recordQueryContextFor`: a `RecordQueryContext` derived from the current row schemas, lookup-row scope, form field types, search input declarations, and resolved operation identities. This runtime context has no authored slot or device profile. It is rebuilt after lexical rebinding rather than cached beside mutable compiler metadata.

The generic AST also carries contextual case-operation leaves: `field { uuid }`, `id-of { opUuid }`, `acting-user`, and `unowned`. SQL callers that genuinely evaluate an operation must supply `TermBindings.formFields`, `TermBindings.operationIds`, and a server-resolved `TermBindings.actingUserId` when referenced; each runtime identity is bound as data, never interpolated. `formFields` alone admits the real multi-select answer shape (`readonly string[]`); the term compiler serializes that array and casts it explicitly to JSONB, rather than letting node-postgres turn it into a Postgres text array. Other binding namespaces remain scalar. `here` binds `TermBindings.viewerLocation` as one text parameter: the text a CommCare location handler given a browser position returns, two Java `Double.toString` values (`lib/preview/engine/runtimeBindings.ts::viewerLocationText` builds it on the server from the client's checked `{ latitude, longitude }`); `null` or absent compiles to `''`, as both runtimes give before a fix. A `within-distance` center therefore accepts Java's E-notation (`5.0E-4`). `unowned` resolves only to Nova's fixed CommCare `-` sentinel. Case-list/search callers omit submission bindings and the compiler throws a missing-binding invariant if a contextual leaf escapes its admitted context. A worker-record `session-user` or `session-user-property` read is a correlated read of the worker's own case row (`commcare-user`, this app and Project, not held, `hq_user_id` the bound worker id): the row answers when it is the only row carrying that id and the worker owns it, as a form reads the record (`postgres/store.ts::workerRecordInSnapshot`), a property it lacks reading `''`, and otherwise the read is the caller's derived record (`TermBindings.workerRecordWithoutRow`, which Preview binds so a viewer whose row was never made reads in a list what a form reads), else `''`. A `session-context` field binds from `TermBindings.sessionContext`, `''` when the identity does not supply it. A session read of worker data (`session-user`, `session-user-property` with no `worker-record` source) binds from `TermBindings.sessionUser`; where the caller states `sessionUserAbsent`, a key the map lacks reads `''` if it is in `readsBlank` (a key every device holds that the caller does not know yet) and otherwise throws `AbsentWorkerFieldError` as the read compiles, as Core refuses a read of a key the device lacks (`XPathNodeset.unpack`). Preview's reads and submissions state it (`lib/preview/CLAUDE.md`); a caller that does not keeps the missing-binding invariant. There is no fallback to UUID text or client-provided identity.

## Relation walks

- Every JOIN-ed `cases` row inside `compileRelationPath`'s subquery applies the `(app_id, project_id)` tenant filter — a missing filter on any intermediate hop would let a walk reach another Project's row. (`owner_id`, the CommCare case-owner, is a separate axis and is NOT a relation-walk filter.) Each JOIN-ed row also applies the HOLD filter (`whereNotHeld` — no active `parked_case_values` entry), the join-side twin of the outer scan's `QueryArgs.includeHeld` exclusion: relation predicates, count-of-related projections, and calculated columns must see the same population as the list beside them, and the opt-in readers never compile relation walks.
- `compilePredicate` first consumes the domain's `normalizeRelationEvaluationScopes`. A scalar leaf with one relation scope becomes one correlated related-row `EXISTS`, so every property in that leaf reads the same row. Separate leaves quantify independently; generic `between` lowers to independent bound comparisons. An explicit `exists(via, where: between(prop(self), ...))` is how an author requires both bounds on one row.
- Any non-self `PropertyRef` surviving predicate normalization is a compiler bug and throws. Predicate compilation never falls back to a scalar `LIMIT 1`, pairwise node-set comparison, or a relation cross-product. `compileTerm` retains its correlated scalar-subquery path only for standalone expression compilation outside the normalized predicate entry point.
- Standalone relational terms (calculated columns, sort expressions, and defaults) canonicalize the walk from `currentCaseType` before both resolving the destination schema and compiling joins. This materializes every inferable `parent` qualifier, treats `any-relation(parent)` as parent-plus-children, and preserves explicit custom-index destinations; SQL must never re-infer a custom identifier from `parent_type` or omit a same-identifier case-type filter that the on-device wire applies.
- `count(self)` reduces to `1`, or `CASE WHEN <where> THEN 1 ELSE 0`; it does not enter the relation-path compiler.
- Every non-self scalar `count` correlates the relation leaf's `anchor_case_id` to the current anchor's `case_id`, before applying its optional leaf predicate. The relation-path subquery contains walks for all anchors; tenancy and leaf filtering alone cannot make a count row-specific. Nested counts use the depth-specific leaf alias for the same correlation.
- **Leaf-alias depth thread.** Hop aliases are isolated by SQL subquery scoping, but the leaf alias is NOT for inner→outer correlation: an inner subquery reusing `rp_leaf` shadows the outer leaf and the correlation collapses into self-equality on the inner row. `relationPathDepth` increments on every recursion into a walk's inner predicate, and `leafAliasForDepth` derives `rp_leaf` / `rp_leaf_<N>` so inner blocks never shadow outer ones. `compileTerm`'s non-self via reads inherit the same depth.

## No raw-SQL escape hatches

The compiler emits no `sql.raw`. It writes much of its SQL as `sql` tagged templates (`compileExpression.ts`, `compilePredicate.ts`, `coreSortNumber.ts`, `certifiedFuzzyMatch.ts`, `compileCaseDistance.ts` and the rest), and the rule those templates keep is: every value an author, a worker or a row supplies reaches Postgres as a bound parameter (`${value}`, `eb.val`) or as a typed-builder expression. The only text spliced into the statement is the compiler's own: `sql.id` / `sql.ref` of internal aliases and column names the compiler chose, and `sql.lit` of compiler constants (a number the compiler picked, Java's trimmed-character set). An operator an AST names goes through Kysely's operator builder (`eb(left, operator, right)`), which accepts only its own operator list. Three Postgres features that look like they need raw emission are routed through typed-builder primitives instead:

- `today` takes the date of `timezone(viewerTimeZone, now())`: the transaction-stable instant in the viewer's local calendar, matching form/device `today()`, in the same viewer zone as `format-date`. The database session timezone cannot change overdue decisions. A CSQL slot arrives folded: the day there is the one Core's `today()` gives in the viewer's zone, which is the same day.
- `interval` isn't in Kysely's castable types → `date-add` builds through `make_interval(...)`, which returns interval directly. Fixed-duration units multiply a one-unit interval by a `float8` quantity so fractions remain representable. Calendar units check `q = trunc(q)` before adapting to `make_interval`'s integer slot: integral decimal spellings such as `1.0` work, while `1.5` raises instead of Postgres silently rounding it. The compiler resolves the base through the canonical temporal type rules: date bases cast the shifted result back to `date`, while datetime bases remain `timestamptz`, matching CCHQ's distinct `date-add` / `datetime-add` results.
- `datetime-coerce` must match CCHQ CSQL rather than Postgres's session defaults: every NAIVE value — a date-only string AND a zone-less datetime-with-time — resolves as UTC even when the connection `TimeZone` is not UTC (CCHQ parses naive values on its UTC servers). Offset-bearing values still use `timestamptz` parsing so an explicit `Z` or numeric offset wins. Naive `data_type: "datetime"` literals pin the same way, statically, in `compileLiteral`. A custom `datetime` property read is strict (`compileTerm.ts::compileStoredInstant`): its text names an instant only in the shape a writer stores (`yyyy-MM-ddTHH:mm:ss`, any fraction, then `Z`, `±HH`, `±HH:MM` or no offset) and where `pg_input_is_valid` reads it, a naive value as UTC; any other text, padded text included, is `NULL`, so it neither fails the query nor follows the session `TimeZone`. `today` and `format-date` use the viewer's local calendar; `format-date` it parses naive operands and renders wall-clock tokens in the viewer's timezone (`TermBindings.viewerTimeZone`, browser-supplied, no id meaning UTC) because the device formats in ITS local zone and the browser stands in for the device — this keeps calculated columns and client-side date columns showing the same wall time. Every such device reading of the viewer's zone goes through `javaZone.ts`, which reads it as `java.util.TimeZone` does rather than as Postgres's `timezone()` does: an instant's wall clock (`javaLocalTimestamp`), its `%Z` offset (`javaOffsetMinutes`, whole minutes truncated) and a wall clock's instant (`javaWallInstant`, a repeated clock at its later reading, a skipped one forward by the gap) all take the zone's standard offset before 1900-01-01T00:00Z, where the tzdb would give local mean time (`lib/domain/javaZoneOffset.ts`). HQ's readings stay at UTC, where the two agree. Keep the non-UTC Postgres harnesses for the coercion, the literal, the exact/range calendar-search lowerings, and the viewer-zone rendering. The viewer's zone is read exactly as Preview reads it (`viewerTimeZone.ts::resolveViewerTimeZone` over `lib/domain/deviceTimeZone.ts::resolveDeviceTimeZone`): the server's `Intl` names an `Area/Location` zone, `UTC`, or a fixed offset (`+05:30`) for every id a browser reports, slashless names (`CET`, `EST5EDT`, `GMT`) and offsets included, and an id it cannot read refuses with Preview's own message (`ViewerTimeZoneUnreadableError`) instead of reading the worker's dates as UTC. SQL takes `sqlViewerTimeZone`, the same zone as Postgres spells it: a slashless name must never reach Postgres bare, because `timezone()` looks a name up in its abbreviation table first (a bare `CET` is a fixed +01:00 all summer), and a fixed offset is written as a POSIX zone, whose sign is the opposite of ISO 8601's (`+05:30` is `<+0530>-05:30`). A JavaScript reader of the same zone (the submission's numeric comparison, saved Search ranges) takes `resolveViewerTimeZone`. `__tests__/viewerTimeZone.postgres.test.ts` holds both against Preview at instants where each zone's offset changes the day.
- `geography` isn't castable either → `within-distance` builds via `ST_GeogFromText('POINT(lon lat)')` (SRID 4326 default per postgis.net docs), with the WKT composed through `concat(...)` so numerics stay typed-builder arguments.
- `concat` casts every part to `text` explicitly, which is already the AST's per-part coercion rule. Do not rely on Postgres's variadic `concat(any...)` overload to infer prepared-parameter types: the valid one-part editor draft `concat(literal(""))` otherwise fails with `42P18` before the live row sample or match count can run.

A new arm needing an off-surface Postgres feature follows the same shape: find the function-call form that returns the typed value directly; never reach for `sql.raw`.

A compile context's `db` is a `SubqueryDb` (`statementDb.ts`): every subquery an arm builds starts from a handle that carries no `WITH`, and reads by name the CTEs only the outermost statement declares (the device overlay, the restore closure, a Search's sealed results). `subqueriesOf` is the one way to get one; `lib/case-store/CLAUDE.md`, "One statement declares its CTEs once", is the rule.

- A calculated column can print a selected scalar directly or through
  `string` and `concat`. `printedColumnChoice` uses the same branch and
  fallback rules for display and sort. Keep numeric NaN distinct from
  the word "NaN" until selection. In a UTF-16 concatenation a selected
  substring can supply half a surrogate pair. Only convert the units to
  Postgres text after joining the parts.

## Readings

`caseChildCount.ts` counts the current restore row's name, two dates,
index and attachment containers, custom keys and available system values,
including local clears from the device overlay. A scalar read of a missing
case property can create a blank child in Core. `priorCaseChildren` follows
the expression's own reads before SQL splits its conditions. Repeated
counts share one row total and one sequence of blank entries. A branch
adds its keys on entry and removes them on exit. SQL can read the offset
for either path without repeating a test, draw or wait. Counts start afresh
for each list expression because field caches and loading order differ
between platforms.

A Save to Case selector by ID can also test a fixed type. Carry the
selector's own type into `compileRestoredCaseLeaf`, even if the saved
label differs. An ID that fails the type check yields no row.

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

In Preview, `TermBindings.presentSearchInputs` identifies the answer nodes in
the completed Search. `when-input-present` counts an initialized empty answer
or a checked blank as present and a cleared widget as absent. All three read
as empty text through `searchInputs`. Callers that omit the set use map
membership for presence, including a bound null.

For a custom numeric property, Search ranges read HQ's numeric index and
equality reads its exact saved spelling. Calendar ranges use the date index,
which can also contain a retained timestamp. When only the original text
of a legacy two-digit year is available, the Search date parser uses the
current UTC year minus 80 as the start of HQ’s 100-year indexing window.
The original text remains on the case. A row with incompatible text
can coexist with the matching rows for a range. The device's Results filter
uses Core's numeric conversion and omits nonnumeric values from comparisons.

A restored case type uses Core’s boundary trim for local list membership,
case-type expressions, related records and the signed form selection. HQ
keeps the submitted type for Search and server processing. PostgreSQL
keeps that spelling on the row. The existing exact type index covers
ordinary rows and a partial index covers only types Core trims on restore
(`fixedCaseIndexes.ts`, built concurrently after the migration batch).

Under `casedb`, `date_opened` and `last_modified` read as the UTC calendar
date of the stored instant in every viewer zone (`compileTerm.ts::compileReadingDate`):
Core's casedb `DateData` keeps the day of HQ's UTC wire text on a fresh restore
(`proof/native/core/RestoredCaseDayRuntimeTest.java`). The one exception is a
case the device wrote before syncing, whose submitted-device row reads the
device's local day (`compileTerm.ts::reservedColumnRead`, the
`deviceLocalOpenedOn` / `deviceLocalModifiedOn` metadata). Under
`results`, `date_opened` is the UTC calendar date of `opened_on` (HQ's
`json_format_date`). For indexed Web Apps results, Formplayer loads a
case instance. Its `last_modified` is also a UTC day, including inside a
projection over a matching result. Results never use the device's unsynced
dates. For XML results, `last_modified` is the instant, whose text (a sort key,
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
types. It follows value branches independently of conditions. Under `casedb`
and indexed `results`, mixed date/datetime branches promote
the calendar value to midnight in the validated viewer timezone before
PostgreSQL merges them, because the `Date` Core holds is local
midnight. The connection timezone cannot decide that instant. A bare device
comparison brought in from CommCare HQ takes each branch as the device holds
it, including a date against a date and time. Calendar-only branches and
custom datetime values retain their existing shapes.

## Datetime comparisons

For a case change saving submitted text, `compileSubmissionValue` preserves
a quoted date, time or timestamp at each output branch. The ordinary typed
cast still applies inside a calculation or comparison. A final read of a
custom case property keeps its stored text, including a copied timestamp.
When the case change formats a moment, both the write and a calculation
reading that update use the stored instant. Fold a timestamp literal with
`literalStoredInstantText` at its output branch to retain microseconds.
When another branch reads Date opened or Last modified from the restored
case, that branch keeps its calendar day.
A saved metadata output can use a question's answer class or, for a
Hidden Value, its replayed class even alongside a case property. A property
marked `untypedAnswer` requires a direct calculated answer with its replayed
class. A date contributes the worker's day and text keeps its original
spelling. A later calculation reading the generated update can recover a
direct number's class from the field. A selection must keep that class
in the chosen SQL branch. A Boolean keeps its truth value in both paths.
Both a direct calculation such as `today()` or `date()` and a selected branch
return a calendar day as text before the Postgres driver can turn it into a
midnight instant. This keeps a read of the generated update consistent with
`DateData.uncast` and `FunctionUtils.toString`. The transaction's Date Modified
attribute keeps its clock.

A comparison of two datetimes authored in Nova compiles by instant, equality
included. A custom `datetime` property is the strict stored-instant read, and a
naive literal pins to UTC; `now` is the transaction instant; `datetime-coerce`
of text or a date is `compilePinnedInstant(value, "UTC")`, so a date is UTC
midnight, HQ's meaning; `datetime-coerce` of a number is that many days of
elapsed time after the UTC epoch (`coreDayNumber.ts::compileEpochDayInstant`,
24-hour intervals, which no zone's daylight saving moves). A `casedb` or indexed
`results` system date is the viewer-midnight instant of the `DateData` a device holds,
an XML `results` `date_opened` is the UTC date the results instance holds, and a
`search` system date is the stored instant.
`__tests__/instantOrdering.postgres.test.ts` computes each verdict of the
operand and pair table Core's `InstantOrderingRuntimeTest` reads from the
operands' instants, and holds Postgres to it under every reading, in four viewer
and session zones chosen apart.

The formula's slot determines which comparison the printer emits.
An ordinary column compares calendar dates directly even on a Search
row. A Results formula keeps its printed comparison when opened over
a local case. The actual row determines which value that comparison
receives. A nested collection supplies a new row of its own.

The printer plans an instant comparison on `results` `last_modified`
before Formplayer chooses the storage format. The emitted expression reads
the clock fields from the timestamp's own text. On an indexed row the
day string has no clock fields, so the number is NaN. Equality and ordered
comparisons fail even against another identical day. `compileDeviceComparison`
and `instantDispatch` use the printed operand plan and read the actual
stored day through the same field operations. XML retains the timestamp.

An incoming bare comparison marked `heldCoreComparison` runs on the device
under `casedb`, `results` or a Save to Case expression. A numeric answer can
equal the quoted value `'01'` while a Text answer of 1 differs from it.
The predicate and a positional case test both
reach `compileExpression.ts::compileHeldComparison`. An `if`, `switch` or
`coalesce` passes on the class of the chosen value. Core reads a Date as the
worker's calendar day. A quoted literal, a restored case property and a
lookup cell keep their text. In a Search result, `last_modified` carries
HQ's UTC timestamp text in XML and its day when indexed.
An explicit `datetime-coerce` uses the device's
value spelling from the shared `instantOperand` classification.

For ordering, `XPathCmpExpr.evalRaw` reads numbers. The ISO day gives its
day number and a timestamp containing a clock gives NaN. SQL maps NaN to
null before ordering, so the test is false and its negation is true.
For equality, `XPathEqExpr.testEquality` compares booleans first,
then numbers, otherwise text. Core returns numeric NaN from `date(0 div 0)`,
so the filter keeps the number's type and never equates it with a missing
date. Two timestamp strings with different offsets can name the same moment
and still differ. The server Search reading keeps its own index and calendar
rules.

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

Device tests containing a wait use an ordered `CASE`
(`compilePredicate.ts::combineConditions`). Core's `XPathBoolExpr` stops
at the first decisive test, and SQL may reorder or discard operands of
`AND` and `OR`. This also covers a list filter split into per-row
conjuncts, the equalities in `in`, the bounds in `between` and the
`selected()` calls for a multiple-choice test. A deferred failure stops
the next test even when the failed operand looked false. Conditions
without waits and HQ Search requests keep their indexable predicates.
Consecutive Boolean brackets on a table or case collection reach that
same ordered predicate (`collectionCondition`). A negative wait refers to
the current candidate as well as the listed case, so an empty lookup
cannot trigger it.

Ordinary equality is `compilePredicate.ts::compileEquality`. A comparand decided before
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

On a device, `=`, `!=`, each `in` member and each `switch` test compare the
whole multiple-choice answer. Core's `XPathPathExpr` reads `SelectMultiData`
through `XFormAnswerDataSerializer.java::serializeAnswerData`, joining the
choice values in answer order with one space. An empty selection reads as
blank. So `red blue` differs from both `red` and `blue red`, while
`selected(answer, 'red')` holds. `compileExpression.ts::multiSelectComparisonText`
keeps this reading on either side, including a branch that chooses between
an answer and text. The submission still writes the JSONB array. HQ Search
keeps its own indexed comparison rules.

For membership, Core's `XPathSelectedFunc` accepts a literal or the answer
to a single-choice question. `compileDeviceSelection` trims the token as
Java does and looks for the whole space-delimited phrase in the answer.
Two blanks match. A Boolean literal prints as quoted text, while a numeric
literal stays a number even with a text annotation and fails validation.

On submission, a Hidden Value inferred as Text can hold a number or a
Boolean, just as a numeric answer can hold copied text. The class in
`formFieldHeld` decides which one Core reads. A generated case update can
contain a wrapped number, Boolean, ordinary text or a blank. Equality, membership,
ordering and a switch over these values keep the chosen class through each
branch. A path filter sees the same answer as a direct comparison. Only a
choice array joins its codes with spaces. A calculation returning text keeps
every space even when its other branch reads a choice list. A literal's
wire type comes from its value. The number `1` matches the text `01`, but
the quoted code `'1'` does not, whatever the destination type.
For equality a Boolean on either side makes Core compare both as
Booleans before considering numbers (`XPathEqExpr.testEquality`). So 2
equals true but differs from 1. Ordering reads true as 1. A number held as
`1.0E-4` equals `0.0001`. The string with that spelling fails Core’s text
conversion to a number. A blank numeric question matches a blank switch
case. A numeric NaN in a calculation matches neither blank nor itself.
When a form updates a parent, a later calculation sees the trimmed case
name and the original answer for the owner. A managed owner update
reads the question directly. Storage normalization happens afterward.
On an Advanced load, the form path names the first case change. The
update map takes each property from the last change that supplies it
on that load. Linked parent updates keep their separate paths.

A read standing where a condition belongs is Core's `toBoolean` of the value it
unpacks to (`compilePredicate.ts::compileBareRead`): a form answer's truth is
decided in JavaScript from its binding and what CommCare holds it as
(`TermCompileContext.formFieldHeld`, else its type), so the text `false` of a
yes or no is false while the same text typed as an answer is true, a number is
true where it is not zero, and a blank, which an answer left out of the form
binds, is false; a read the row holds is true where its text is not blank. The
record rule set admits only the yes or no; a form's own open and close
conditions take Core's coercions and admit any read.

Testing a generated case update, including through `cond()`, unpacks its
chosen value (`XPathNodeset.unpack`, `FunctionUtils.toBoolean`). Numeric zero
is false and the text `0` is true. Both are present and nonblank. A path
with no matches is false. A path with several matches fails when evaluated
as one value. A count reads how many leaves matched without unpacking them.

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
none dropped. A `''` item matches a present empty property. `!=` is
the two-valued negation (`compilePredicate.ts::compileValueListEquality`). A Decimal written by a form is read with the text of the case update's
untyped bind. Core writes a whole seven as `7`, a fraction as its Java text,
and values within a billionth of a Java long as that long. Postgres computes
this text from the stored binary64 value. A numeric property carrying a
string across a retype keeps that string, including leading zeros. Search
compares each offered term exactly. `007`, `7` and `7.0` can select different cases.
A time term compares the full stored spelling, including precision and offset.
An empty term in a list only finds a present empty property. A bare blank Search
input follows the separate missing-property rule in HQ. A
`within-distance` whose radius or unit is a value (a browse list's filter can
hold one; a CSQL slot's fold makes both literal) compiles as a `CASE` over the
nine units' meter factors (`lib/domain/expression/distance.ts::METERS_PER_DISTANCE_UNIT`),
the radius read as Core's `number()` reads plain decimal text; an unknown unit
or a radius not above zero matches nothing. `if` and `switch` over clauses
compile as `CASE WHEN` (`compileExpression.ts::compileIf`), a null condition
taking the else branch. `datetime-coerce` of a number is epoch days as an
instant (`coreDayNumber.ts::compileEpochDayInstant`).
HQ decodes the argument of `unwrap-list` as JSON before choosing an exact
term, terms, a missing-property query, or an indexed numeric or date range.
Preserve numeric tokens through export and apply the pinned keyword spelling
in Preview. For example, integer `1` and float `1.0` match different values.
An empty set matches no custom-property terms. A scalar blank includes a
missing custom key. A blank set item matches only a present blank. The pinned
native proof also covers object members, term objects, and rejected shapes
such as null members and array range bounds.

In server Search, a saved child-case count can follow an index across case
types when its filter has no type test. HQ converts a fixed count bound with
Python's `int()`, including truncation of a decimal numeric token and signed
integer text. Its strict greater-than bucket contains only parents of qualifying
children. As a result, `>= 0` finds parents with a qualifying child and
`< 0` is its complement. Preview compiles those same buckets. The saved
bound spelling stays with the condition so publishing does not retokenize it.

## Case-list sort keys

A calculated Search results column can compare each candidate with
the row on display. Inside a nested predicate, `listedCase` keeps the
displayed row's alias and case type for both a typed value and its stored
text. A whole multi-select answer and a test for one of its choices use
that same row.

Search projections join the delivered IDs to their first positions once.
At a final text boundary, joining whole property values with a literal
separator uses the same order directly. Inside a UTF-16 operation the
join keeps its code units until the outer expression presents the text.

When a Web Apps sort can return the same joined response for many cases,
`compileSharedSearchSort` carries a numeric reference for that branch.
Ordinary values retain their text or the column carrier's native class.
Inside `string` or `concat`, each row holds an ordered sequence of the
selected references and ordinary values. Nested wrappers flatten their
pieces without enumerating combinations of branches. A blank wrapper
still falls through in `coalesce`, while a printed numeric NaN is the
word "NaN". The sort joins UTF-16 units before converting the complete
text, since a character can span two pieces. It ranks distinct cells by
their decoded text and decodes displayed cells after paging. Only a
reached branch reads its roster. A reached
`coalesce` checks every argument before selection, including an empty or
failing join. When a fallback varies by case, the shared join is tested
once on first use. Its blank stays blank and a present roster enters the
candidate list as its reference. A displayed-case filter, a draw or a
wait keeps the corresponding calculation on its own row.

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
`div` is real division; `quotient` is explicit truncating division. Every arithmetic node preserves its grouping, including a nested right operand
with the same precedence: `10 - (5 - 2)` must return `7`.

Every device reading (`casedb`, `results`: a list's filter, order, columns and
counts, a case change's value) computes `arith`, `negate` and `double` on
binary64 as Core does (`XPathArithExpr.java::evalRaw`), through
`nova_device_float_math` over each operand's Core number
(`compileExpression.ts::compileArith`): `3 * 0.07` is 0.21000000000000002 and
orders above `0.21`, in a filter as in the column beside it. A number a device
compares with `=` is equal within Core's 1e-12 (`XPathEqExpr.java::testEquality`,
`compileExpression.ts::deviceNumbersEqual`), and one it prints reads as Core's
`FunctionUtils.toString` (`caseScalarText`). Each numeric test in a device
`switch` uses this same tolerance, taking the first match. Search keeps
exact equality. A device compares a literal as printed. An annotation
cannot quote a number or turn quoted text into a numeric literal in a
direct test, a membership test or a branch. Core's NaN stays a value in a
calculated column and a case datum's node test. An ordered comparison in
either still treats NaN as unordered (`orderedDeviceNumber`), including when
its result is the displayed value. Other consumers read it as SQL `NULL`
(`deviceNumber`). A `search` reading is HQ's arithmetic, on `numeric`, as below.

Numeric coercion binds its input through `text` before the numeric cast. Inside
`if`, `switch` and `coalesce`, the operand's text value is also gated by the
enclosing branch conditions before casting. An outer `CASE` alone is insufficient:
PostgreSQL can fold invalid constant arithmetic during planning even when a
row-backed condition never chooses it. Carry every enclosing condition, preserve
the first matching switch case and the first nonblank coalesce value, and treat a
null condition as the else/fallback branch. Executing arithmetic on invalid
numeric text still fails in a `search` reading; division by zero fails in no
reading (`div`, `mod` and `quotient` below). This is not a general null-on-error
rule.

A helper that reads its operand more than once binds it first (`bindOnce.ts`):
the operand is projected once in a private one-row subquery with `OFFSET 0`, and
the body reads the projection. Compiled operands are SQL text, so a helper that
names its operand twice doubles it, and nested helpers multiply: before the
binding, `format-date` over a stored date and time compiled to 350 KB and 4,194
parameters. The Java zone helpers (`javaZone.ts`), `compilePinnedInstant`,
`format-date`'s instant, wall clock and `%Z` offset, a stored instant's text,
`coreSortNumber`'s trimmed text and day, a time-since column's text and elapsed
days, text compared with a number (`compileTextAsNumberEquality`), a month or
year quantity, and a case mapping's value each bind their operand, as do a
division's divisor and dividend (`compileArith`), a similar match's query,
stored value, tokens and term (`certifiedFuzzyMatch.ts`; its count of the
Project's terms within reach reads the query as written, so a query that reads
no row is counted once per query, not per row), a prefix, similar or computed
fuzzy date match's value and a calculated property (`compileMatch`, in the
order each mode evaluates them; a phonetic match computes its value's words
once, unbound, for the same reason), a
distance's property text, center and normalized center
(`compileWithinDistance`, each behind the shape test that reaches it), a
calculated selection and its text (`compileMultiSelectContains`), Search's
number reading of a stored text (`searchIndexedNumber.ts`), Search's keyword
text (`searchIndexedKeyword.ts`), a numeric keyword value, and a stored date,
time, selection or Search number leaf. Bind only an operand the body reads on
every path, so the subquery, which runs wherever the operand stood, evaluates
nothing the inline form skipped; a value read only under a guard is bound
inside that guard, and where two operands are read, they are bound in the
order the inline form evaluates them. `readOnce` skips a value that already is
a bound reference, a column or a parameter. A binding whose operand reads no
column of the row is an uncorrelated subquery that Postgres evaluates once per
query, so a function that draws a fresh value or waits (`random`, `uuid`,
`sleep`) must never be bound reading nothing of the row. A list compiles
`random()`, `uuid()` and `uuid(n)` in two slots, a device list's filter and the
calculated sort on the device, including Search results (`cells.ts`, `caseRowDraw` and
`caseRowValueDraw`; the sort's value is a key `postgres/sortKeys.ts::sortedBy`
computes once per row), and each reads the listed row's ID
(`compileExpression.ts::compileCaseRowDraw`, `compileCaseRowUuid`,
`randomBase36`), so it draws for each row wherever it stands, bound or not.
Nested predicates also read each enclosing case and each lookup row's
ID (`drawRowKeys`). A held draw in a worker restore also keys on the row's
occurrence among rows with that ID, or its position if it has no ID. Other
rows may move without changing an identified row's held draw. Core scopes the predicate to each child
reference it tests (`EvaluationContext`). A table count or first match
therefore draws separately for each table row of each listed case.
Android's independent sort also binds the list load, rule identity and
printed call number, and each character position for `uuid(n)`. This
reproduces the loaded values when a page or Sort by choice needs another
query. No seed reaches the filter or the Search request. Web Apps takes a
fresh draw for each page. On flat and grouped pages the quick filter reads
the same hidden column the sort compares (`sortedBy`, `projectedAliases`).
An independent calculation uses `compileOrderCalculation` for every
projection. It casts the device value to the comparator's text before the
driver can turn a calendar day into a JavaScript Date. A calculated multi
select binds its result before checking for and joining its tokens, so
a draw chooses the selection only once.
For a selection that can return a case timestamp or multiple choices,
each branch projects its device spelling before SQL combines the values.
This keeps the session zone out of Search's `last_modified` and a custom
date and time, and lets a choice list share a branch with ordinary text.
In explicit XML Results, even two datetime branches can differ. A direct
`last_modified` gives HQ's UTC text down to microseconds, while `now()`
gives a Date. `compileRecordColumnValue` uses `heldClockValue` to preserve
the winning branch through a selection. Only the marked calculated
columns unpack that private clock representation. Raw tile slots and
Quick Filter keep the XML text and read a Date as the worker's day.
A projection of one Search result unpacks the choices on that row once.
The same device text feeds concatenation, string length and UTF-16 operations.
The same two slots compile `sleep(ms, value)` (`compileExpression.ts::compileSleep`):
Core waits `ms` milliseconds per case and returns `value`, and the store
returns `value`, compiled as its consumer compiles it (a sort key's value as the
device's text for it, `compileDeviceTextExpression`), without waiting, since
a pause per row would hold a connection of the database every Project shares
(never `pg_sleep`). The wait is read as Core's `FunctionUtils.toInt(...).intValue()`
(blank, text and NaN are 0, fractions truncate, the 32-bit range saturates),
and a negative one fails the read with a failing cast that reads the listed
row's ID (`sleepWait.ts::SLEEP_NEGATIVE`), as `Thread.sleep` throws on the
device. Core evaluates the duration and then the value before it rejects a
negative duration. A failing date calculation in the value therefore fails
first. Only a successful return reaches a parser around the call. A list
with no cases still reads empty.
`uuid(n)` past `lib/domain/expression/vocabulary/uuidLength.ts::PREVIEW_UUID_LENGTH_LIMIT`
characters stops the read with a failing cast `uuidLength.ts::isUuidLengthOverLimitError`
recognizes, which Preview shows as its own sentence: the series runs for every
case the read reaches, in the database every Project shares. The bound is the
store's alone; Preview's form engine runs in the author's browser and makes any
length, as Core does. The converse
holds too: a subquery that reads no row is evaluated once per query, and
moving it inside a binding the row's test reads makes it run for every row.

A draw is drawn once for each print of it a device evaluates, and the wire
prints some operands more than once. Where such an operand draws
(`caseRowDraws.ts::drawsPerCaseRowCheck`), the store compiles a draw for each
print the device reaches, in the device's order: the left side of `in` and
`between` in each arm (`compilePredicate.ts::compileArmsReadingLeft`), a
`switch`'s subject in each case's test, tested in order
(`compileExpression.ts::switchDispatch`), `quotient` as its print
`if(r = 0, l div r, (l - (l mod r)) div r)`
(`compileExpression.ts::printedQuotient`), a distance's unit in each of
the nine name tests (`compilePredicate.ts::drawnUnitFactor`), a distance's
center at each of its eight prints, failing the list where a print fails on
a device (`compilePredicate.ts::drawnCenterWithin`), and a calculated
selection in each value's `selected` (`compileMultiSelectContains`). A
distance's radius, printed once, is bound once.
`postgres/__tests__/volatileListFilter.postgres.test.ts` holds each to the
rate a device keeps cases at. A comparison that parses fresh instant text
uses `compileDeviceComparison` in the predicate, a positional test and
a switch case. Each field reads the text anew, including each guard and
each reached use of the offset and fraction. A local day or formatted clock
reads fresh text through `deviceLocalInstant`. Both share their arithmetic
with the printer through `lib/domain/expression/instantFields.ts`.
`instantFields.ts::readInstantFields` keeps one copy of each fresh source in
SQL. A bounded recursive query visits the fields in order, using the guard
results to skip unchosen reads. A date-only check always takes two reads,
one for the length and one for the value. Two ordered rows give the planner
that exact count even when the text itself formats another date.
For a date fallback, `compileCoalesce` follows Core's evaluation order.
Core evaluates every argument, including a fallback that can fail, then
evaluates through the first nonblank argument again
(`XPathFuncExpr.evaluateArguments`, `XpathCoalesceFunc.evalBody`). When
the values through that first nonblank argument are stable, the store
can reuse them. A draw in a later fallback still runs on the first pass
and by itself requires no second pass.
The printer unpacks a typed date or date and time through its own coalesce.
An enclosing blank guard reads that value once before the two unpacking
reads and skips both if blank. A numeric `if` condition in a case test
uses Core's truth conversion once. A condition comparing two moments
keeps the typed comparison even inside that test. Field positions count
UTF-16 units. An explicit `date()` in a fallback evaluates even if
the first option wins. Date and time text itself is a value. Only the
selected text reaches a surrounding formatter's date parser.
A typed `sleep` or `cond` can pass through either text or a Date.
`heldClockValue` preserves that distinction through selection. In a
comparison the printer formats the call after unpacking it, so even a
stable call in an eager fallback must reach its own formatter. Core's bare
formatter accepts a Date directly. It reads unzoned text in the worker's
zone and copies a shifted clock onto the written date for offset text
(`DateUtils.parseDateTime`, `bareClockInstant`).
A fresh choice passes that same Date to the unzoned branch, preserving
which occurrence of a repeated hour it holds. A clock field parses its
source before the next draw. An invalid date must fail before any later
wait can run. Formatting a typed day or day number for a UTC midnight
comparison uses Core's calendar, including before the Gregorian cutover.
When a calculated day becomes text or meets a quoted date in equality,
Core prints the year as an integer. A DateData case update sends that
same text. A literal or a restored custom date keeps its spelling, even
when selected by a branch or returned in Search results. Only the typed
read pads a short year for Postgres. A Hidden Value verified as a
calculated day follows that same rule when a case change reads it.
The formatter pads the year to
at least four digits for `%Y` and drops the first two for `%y`.
Arithmetic and ordering use the absolute day. A held clock can display
a Julian leap day. When counting days,
`DateUtils.dateAdd` rounds the result through `DateFields.check` and
returns Java null for a day such as February 29, 1500. Coalesce can
skip that value in a filter, formatter, column or submission. A comparison
or formatter that must consume it fails. Check the selected day on
the formatter's own calendar fields, including for a time-only pattern.
Only an intermediate coalesce candidate needs to check before selection.
A case update cannot save the invalid date. Keep direct property ranges
on their indexes.
An absent clock supplies empty text for each field, including the sign
of an offset whose digits may come from a separate read.
Core treats a missing numeric field as unordered in a calendar guard.
The comparison returns false and the selected branch still reads its own
fields. A later draw can supply a valid day.
Comparing a day number directly scales it from the UTC epoch. Inside a
fallback the wire calls `date(value)` first. Core counts days for a
calculated number and parses a restored case property as date text.
Both an ordinary list filter and a positional test keep the device row's
`case-node-test` position through operand inference. When `cond` chooses
between a day and a timestamp, the printer omits the typed formatter. A
selected Date then reaches `substr` as an ISO day with no clock fields.
An integer and a decimal still share a numeric reading. This keeps
Core's numeric tolerance and its epoch-day conversion, while a restored
number such as `007` compared with another text leaf keeps its spelling.
For a date and time comparison, the printer distributes a conversion
over `if` branches. A pass-through call such as `cond` or `sleep` is
one operand. When it can return either an integer or a decimal, the
printed conversion reads text even if SQL can store both as numbers.
For a selection with different result types, follow its result leaves.
An enclosing branch can hide the mixture. In a bare comparison both
quoted timestamps and restored custom properties are text. Use
`compileHeldComparison` to convert the selected value, retaining its
class across membership tests. A lowered comparison still reads moments.
`date()` also retains a clock it parses from text. When it receives a Date
instead, `FunctionUtils.toDate` rounds it to the worker's midnight. Keep that
distinction until a surrounding formatter or fractional day calculation
has read the clock. A stable date and time conversion binds its text once
and applies the same offset slices and binary64 clock parser as a fresh
conversion. Both parse the clock in the worker's zone. Fractional days
then use the JVM zone (`DateUtils.fractionalDaysSinceEpoch`). Preview
passes `dayNumberEpoch` so Web Apps uses UTC and Android uses the device
zone. A calendar day alone still projects to a SQL date. A bare date path
is a nodeset. Core counts whole days from the JVM epoch after rounding
to midnight in the worker's zone. A non-final value chosen by coalesce
is unpacked, so a caller such as abs receives the Date directly and can
see a fractional day. The final fallback retains the path.
`__tests__/instantDraws.postgres.test.ts` counts the draws in the executed
query and checks the size and estimated cost of a nested conversion.
An imported bare comparison keeps Core's conversions. A server Search
and stable comparisons without such calls keep their ordinary typed reads.
The values ahead of a node-set a `coalesce` hands to `sum` never reach a slot
this compiler draws in. `caseRowDraws.ts` lists every arm.
Without a draw, a predicate whose arms each read one operand (`in`'s
equalities, `between`'s two bounds, the typed and both-blank arms of a
two-operand `=`) compiles it once for all of them.
For an instant that needs the printed field calculation, `compileInstantMicros`
shares the parsed value across all such comparisons. When a switch or a
membership test mixes timestamps with a blank, `instantDispatch` keeps
the stable source text for the blank test and binds its parsed instant
once at the first timestamp test reached. Text like `pending` matches
neither. A blank check alone reads the device spelling without attempting
a database timestamp cast.
For an epoch day the bare test first checks for an empty source, then
calls `date()` on a present value. A restored `10957` can match a
timestamp before that test. Reversing their order asks Core to parse
`10957` as date text, which fails.
For a conversion to midnight, the blank guard reads the original day.
Core treats `date(NaN)` as a number at that point. Unpacking it later leaves
just the midnight suffix, so a fallback still sees a nonempty string.
Sharing works so (`compilePredicate.ts::compileSharingOperands`,
`bindOnce.ts::SharedOperandScope`): `compileExpression` hands each arm a
reference and records what the operand compiled to, and the predicate binds it
around the arms only where every arm compiled it to one same SQL at the same
row; otherwise the arms compile again without it. An arm that reads an operand
only under a guard (a search bound's `case when <uncertain>`) compiles it
outside every sharing scope, so it is never bound: a binding would compute it
where the guard skips it. A term is never shared: it reads a column, a stored
property bare where its index applies, or a value decided before the query
runs. A list's sort key's value is a hidden select-list column of the fully
filtered read, so a value that reads the row, or a device function Postgres
runs per row, is computed once for each row that needs it and never for a row
a join or filter removes (a held case, a case the restore leaves out) or for a
list that holds none. A value Postgres folds while it plans (literals and bound
inputs under immutable operators) is computed then, whatever the list holds,
so one that fails fails every read of the list. The read is wrapped with
`OFFSET 0` and the query around it orders, windows and pages by terms that read
those columns (`postgres/sortKeys.ts::sortedBy`). An order that comes ahead of
the sort (a completed Search's datum order, a callout's) and a read's
tie-breaks after it (a detail's creation time and ID, a lookup row's order) are
columns of the same read; a case list page and a grouped read end with
creation time then the case ID, so the order is total and pages of one list
never show a row twice or skip one. The page, grouped, detail case and detail
fixture reads and a Preview selection all order this way. A page (a case list
read with a limit or a positive offset, `postgres/store.ts::readsAPage`, every
grouped read, and the detail case and fixture
reads) chooses, orders, clusters and windows its rows with no display column,
then computes the calculated, related-case, count, distance, callout strength
and held-on-device columns in a query around those rows alone, ordering them
again there (`postgres/sortKeys.ts::sortedPage`, `displayedRows`,
`postgres/store.ts::readCaseGroups`): a display column costs only what the page
holds, and one that fails for a row outside the page cannot fail it. That outer
statement declares the restore's CTEs; the reads beneath it name them
(`sortKeys.ts::withoutCtes`), so the closure is computed once. A Preview
selection takes no display column.

In a device text order or Quick Filter, a quoted literal keeps its exact
spelling even when it has a storage type. Carry the value's class until
selection finishes so a fallback skips numeric NaN but keeps the text
`NaN`. A quoted timestamp can lack a
fraction or include an offset, while a restored datetime property reads
as HQ's UTC text. A comparison of instants still uses the typed values.
In Search results, a custom Time property keeps the spelling on the
returned case for both display and text order, even in a choice between
two Time properties. A typed clock comparison still compares the times.

`EntitySorter.applyType` passes text to `toInt` and `toDouble`. When that
text spells a date, both take `DateUtils.daysSinceEpoch` through
`FunctionUtils.toNumeric`. `coreSortNumber` measures midnight in the worker's
zone from the JVM's 1970 midnight (`dayNumberEpoch`), UTC on Web Apps and
the device zone on Android. Each tie check uses the same terms as the order.
Device numeric operands, including a wait and its arithmetic, use that
epoch too. A node that holds a day reaches `toNumeric` as a whole day.
When `toDouble` receives a Date directly it counts fractional days in
the JVM zone. Core unpacks the chosen non-final value of a `coalesce`,
but its fallback can still be a nodeset.

On a deferred Web Apps list, `EntityScreenHelper.initEntities` gives
`AsyncNodeEntityFactory` no cache to prime. `EntitySorter.compare` stops
at the first difference. For an independent calculation containing a wait,
`sortedBy` counts rows tied on all earlier comparison terms, including
normalized text, numeric conversion and blanks. A singleton needs no first
comparison. Each window keeps a representative case ID for each set of
tied rows. The next window partitions by this ID and the comparisons
since the last window. This keeps the number of compiled comparisons
linear in the number of rules, including numeric conversions and blanks.
Later keys read their predecessors' projected values before grouping or
paging, so a tie on another page still needs its calculation.
Android and ordinary Web Apps lists keep their eager reads.
When Sort by replaces a default order, `NodeEntityFactory` still reads
the independent fields of every listed case. The store projects a
displaced eager wait beside the active sort keys in the filtered read
before paging or grouping (`eagerSortValues`). Quick Filter receives that
same value, and the displaced key contributes no comparison or tie-break.

On a Web Apps read with a quick filter, the same statement checks whether
all rows or all tile groups fit the requested page. For a complete list,
`sortedBy` carries one case ID shared by every row tied on the preceding
terms of a deferred comparison. The client can then identify a surviving
tie after matching. `filteredComparison` binds a reset of the transaction-local
`nova.sort_wait` flag to the listed row, evaluates the key once, then reads
the flag. A failed calculation returns NULL with its reason and a valid blank returns
empty text. The store records a negative wait in `invalidWaits`, a repetition
limit in `replayLimits` and the
group ID in `sortPeers`. On a partial list the partition IDs stay internal.
A skipped key can still supply a filter value, and a negative wait needed
to choose the page still fails the read.

`XpathCoalesceFunc` asks `XPathFuncExpr` to evaluate every argument before
selecting the first nonblank value. A wait in a fallback can therefore
fail even where the first argument holds a value. `compileCoalesce` projects
those waits ahead of selection. The compiler identifies draws and waits
once per subtree of the fallback chain. A draw only in the returned value
of a wait needs one evaluation even under nested fallbacks, including
when the duration comes from the case or text wraps the result. When a
draw can change the duration or reach of a potentially negative wait,
selection evaluates that argument again. Both passes share a single compiled
expression, joined to one or two pass numbers. A fixed pair of rows
keeps the planner from estimating a thousand visits for each level.
Each number contributes
to the draw's row identity, including inside nested selections. `if`
still reads only its chosen arm.

When a choice depends on the case and has no draws or waits of its own,
only the arm that case reaches can require a second visit. A stable
condition can also guard the draw inside a duration. Each such check is
a lazy scalar reference shared by nested fallbacks. Keep the original
predicate and switch comparison rules. Never lift a test on a filtered
row into the listed case, or draw a value to decide whether to draw again.

An ordinary list compares system dates using the local case comparison,
even when Search supplies the rows. An XML result can carry a timestamp
for the last modification. When the two held operands qualify for an
instant comparison, a fallback choosing that timestamp keeps its clock
visits without parsing the timestamp again. A day-only leaf on either
side rules out those visits. Pass this reading through a date and time
conversion and down the operand's result branches only. The other
operand, selectors and independent text or sort values keep their own
evaluation rules. A stored calendar day alone needs no clock visits.

In Preview and App Tests a selected fallback that can change whether
a wait fails spends one of six nested doublings. Both visits inherit
that balance. An eager visit alone spends nothing. For a fresh clock
value, Nova allows six nested pairs of reads. A calendar conversion
can read its source once per field, so Nova allows two nested scans
of fresh values. Only the second visit beyond a limit raises
`LIST_REPLAY_LIMIT`. Skipped branches and empty lists never
reach that visit. A negative wait on the first visit keeps its original
failure. A deferred comparison saves the first failure until the quick
filter or a tie needs it. Keep these limits out of document validation
and the exported formula.

The quick filter can reach a deferred calculation which comparison skipped,
including a rule a worker's Sort by choice replaced. In the same snapshot
`postgres/deferredSortWaits.ts::withDeferredFilterValues` reads just these
missing values for the authorized page IDs, up to 100 cases per calculation
per batch. A draw has a fresh seed for that request. This projection
gives the calculation a batch-wide `deferredWait` context. Its first
failure records a negative wait (`W`) or repetition limit (`R`) in the
transaction-local `nova.list_filter_waits` setting. The flag follows the outer page ID's
position in the batch even inside a related case or lookup row's predicate.
The setting contains only flags. It starts at zero for each batch and is
cleared after the last one.

The selector of an `if` or `switch` runs in its own projection with
`OFFSET 0`. The outer expression checks the flag before entering either
branch. A failed comparison could otherwise look false and run a fallback
such as `uuid(10001)`, which would fail the whole page. A genuine false
comparison still evaluates the fallback. A nested wait's duration, a UUID
length and date conversions also check for a failed operand before
using its value.

A separate statement reads those flags after the value query finishes.
That keeps a failure visible even when an enclosing expression such as
`concat` turns the nested NULL into text. A valid blank returns empty text.
A marked row carries NULL and the calculation UUID in `invalidWaits` or `replayLimits` for
the filter to check if a term reaches that field. Other SQL errors still
fail the read. Neither page selection nor its order runs again.

`__tests__/operandBinding.test.ts` checks the parameter count and size of a
whole order with four and sixteen deferred numeric rules.
`postgres/__tests__/volatileListFilter.postgres.test.ts` checks successive
ties over folded names, numeric keys and different spellings of equal
numbers on complete and partial pages.

`__tests__/operandBinding.test.ts` holds every date operand, in every
`format-date` token family, in each filter shape (compared with text and with a
number, in a list, between two bounds), a column, and a list's whole order as
the store composes it (text, number, mapping, all-labels mapping and distance
keys), to one property read, one embedding of the operand's SQL, and a size
bound. It holds a formatted date to one embedding in every other path that
reads an operand, in the device, results and Search readings: division, a
lookup and a lookup row count, each match mode on either side, a distance
center, a selection test, an equality with text, a number and a case name;
Search's ordered number tests to one read of the property per test; every
argument of every function the case store compiles, once and nested in
itself, to one read; and every property type's read, in each reading, to a
fixed count of its key.

Selected branch indices and preceding coalesce values use private one-row projections
with `OFFSET 0` to prevent planner flattening. Guards refer to projected columns,
so numeric fallback chains do not recursively duplicate parameters and a switch
relation count executes once per row. Keep nested projection aliases distinct.
A wide fallback projects whether the next argument is reached and whether
an earlier value fixes the result for the current case. Each new argument
adds one decision. Reprinting all prior tests at each argument makes the
SQL and work per case grow quadratically, including on the second visit.
Keep a final fallback that cannot fail inside `COALESCE`, where an unknown
bound input inherits the preceding SQL type. Core evaluates all arguments
of a fallback, including a wait and a read of an unloaded Search prompt in
an Android records tab. Project those arguments eagerly within their own
conditional branch. The same rule follows a calculated column into nested
text, UTF-16, numeric and predicate operations. A computed argument can
fail even after an earlier fallback supplied a value. Only the enclosing
branch decides whether to evaluate that fallback. Plain bound terms retain
the surrounding SQL type. Even an empty sequence evaluates the item of `index-of`
and the separator of `join`. Switch dispatch retains its authored comparison
context. A numeric question with numeric matches carries an explicit numeric
cast. A form switch crossing text and numeric classes or testing a numeric
question against blank uses `caseScalarEquality` for each match. A literal null
discriminator selects the fallback.

The submission spelling and XPath text of a numeric Hidden Value can differ.
For example, a calculated whole number can submit `3000000000` and read as
`3.0E9` in `string()`. A selection keeps a verified numeric answer numeric.
JSONB represents infinities as strings, so `submittedNumberBranch` retains
their two readings explicitly. A numeric NaN submits blank. When a trim
guard applies `string()` first, it reads `NaN`, while an enclosing `coalesce`
can still skip that numeric value. The predicate callback drops this display
setting so comparisons in a guarded value still treat NaN as unordered.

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
remains numeric. Inside arithmetic a blank numeric answer converts to
NaN, including when the other operand is an earlier case update. Keep
an ordinary calculated leaf empty on submission. Malformed nonempty
answers still fail the write and roll back the submission.

Typed temporal literals are the one intentional editor-draft exception: an optional date, time, or datetime control commits `""` while unset, and the live Results preview executes that AST immediately. `compileLiteral` must pass temporal strings through `nullif(value, '')` before the cast, so the unset draft becomes typed SQL `NULL` (and therefore no match) instead of a raw Postgres `22007` error. Non-empty malformed values still reach the cast and fail; this is not a general parse-error catch or a widening of valid temporal syntax.

## Core's answers on a device

`__tests__/functionVectors.postgres.test.ts` holds every function the case
store compiles to CommCare Core's answers to the function vectors
(`proof/native/core/resources/function-vectors/`), read as a calculated
column, which a device shows as `string()` of the value. The classes it
settles:

- A calculated column whose alternatives have different scalar types
  (`hasMixedColumnOutput`) keeps each chosen class until the template reads
  it as text. `compileRecordColumnValue` supplies that same text for display
  and ordering. `compileColumnCoalesce` evaluates all its arguments before
  choosing the first nonblank or the final value, as `XpathCoalesceFunc`
  does. A numeric NaN is blank and the text `NaN` is present. This slot
  excludes per-row draws and waits. A custom date or time on a Search
  result carries its XML text, including a retained unreadable date.
  Metadata and custom timestamps keep their own HQ formatting.
  For a Search calculation, a leading attribute comparison on the full
  response can read its right side on the displayed case. The XML tree
  batches paths and quoted text and infers numeric attributes. The indexed
  store looks up metadata as text and can take a calculated key. Bind all
  those keys before filtering, even when the first lookup misses. The first
  ordinary predicate ends that batch, including the usual exclusion of
  related cases. Keep joins using the displayed case out of the shared
  sort dictionary. Retained Details use the response's original storage.
  Boolean operands in columns run left to right, including failure paths.
  An empty sequence does not skip the item passed to `index-of`.
  A device filter continues to test the native value before display order
  and paging.
- A selection (`coalesce`, `if`, `switch`, `cond`) whose values Core holds
  as a number in one and as text or a yes or no in another compiles through
  the held-class carrier and reads as Core's text of the value it chose
  (`compileExpression.ts::choosesBetweenHeldClasses`), so `coalesce(0 div 0,
  'b')` is `b` and `coalesce(-0.5, 'b')` is `-0.5`, never a cast of `b`.
- An argument Core reads as text and nothing else (`functions.ts`,
  `textArguments`: `count-selected`, `is-selected`, `selected-at`,
  `index-of`, `distinct-values`, the geo functions) fails the row through
  `nova_device_text_argument` where it holds a number, a yes or no or a
  date, as Core fails it: whether the class is known before the row
  (`count-selected(5)`, which the checker holds as CommCare does) or only
  the row decides it (`index-of` finds a number or gives `''`).
- `div`, `mod` and `quotient` by zero answer as Core's binary64 division
  does in every reading (`compileExpression.ts::compileArith`): an
  infinity for a nonzero dividend, NaN (null in SQL) otherwise, never
  Postgres's division-by-zero error.
- `distinct-values` read as one value fails, as `string()` of a sequence
  fails in Core; its consumers read the sequence itself.
- `format-date` of text or a number reads it as Core's `toDate` does
  (`nova_device_date_parts`: its own calendar day, an offset's clock moved
  into the viewer's zone, milliseconds truncated from the binary64 seconds,
  a repeated hour at its later reading), and NaN formats as `''`.
- `date(n)` of a NaN is no day, and a column or sort key of `date(n)` reads
  as `NaN` there (`compileExpression.ts::deviceCalculatedDayText`).

A call that fails does so for a row, never for the statement. A device
evaluates a list's filter, columns and sort keys per case
(`EntityScreenHelper.java::initEntities`, `NodeEntityFactory.java::getEntity`;
the nodeset's predicates as it expands), so a list with no cases is empty and a
list with one fails, even where every argument of the failing call is
written in the expression (`count-selected(5)`, `selected-at('a b', 5)`).
Postgres folds a call it can decide before the query runs, a bound parameter
included, unless the function is `VOLATILE`, so every device function a value
can make fail is `VOLATILE` and every other one `IMMUTABLE` (the parent
`CLAUDE.md`, "Device functions that fail run per row"). Volatility does not
reach a filter condition that reads nothing of the listed case: Postgres runs
it once before the first row, with every uncorrelated subquery inside it (the
date parser is read through one), so `compileListFilter` evaluates each such
top-level conjunct of a casedb list filter inside a subquery over the row,
and leaves a conjunct that reads the row as it compiles. That subquery tests
the row's ID: Postgres replaces a derived-table output nothing reads with a
null, and a subquery that then reads no row runs once, before the first row. A new device function that raises
on any value an author can write joins `RAISING_DEVICE_FUNCTIONS` through a
new migration. Two list shapes part from this. A list with faster loading
(in Web Apps a detail with `lazy_loading`, `EntityScreenHelper.java::initEntities`;
on Android one with `lazy_loading` or `cache_enabled`,
`EntityLoaderHelper.kt`) builds its cases through
`AsyncEntity.java::evaluateField`, which shows `<invalid xpath: …>` in the
failing cell and sorts by that text, where the case store fails the read. A filter that compares an indexed case
attribute (`@case_id`, `@case_type`, `@status`, `@owner_id`, `@external_id`,
`@category`, `@state`, an index) with `=` or `!=`, or tests one with
`selected`, has the other side evaluated once before any case
(`StorageBackedTreeRoot.java::collectNativePredicateProfiles`), so there a
device fails a list with no cases, where the case store shows it empty.

The one value the case store cannot hold as Core does is half a surrogate
pair: Core's Java strings can end in one (`id-compress`, `join-chunked` and
`translate` can split a pair), but Postgres text cannot, so
`nova_device_utf16_text` presents U+FFFD in its place, the character a
browser draws for a lone surrogate, and the query goes on. Android Search
values arriving from the evaluator need the same presentation before a
JSONB cast (`searchSort.ts::presentableSortText`). Paired halves survive even
when a shared piece ends or starts between them. The vector test applies
that presentation to Core's answer (`presentable`) and nowhere else.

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

An absolute question path, a relative path to the same question and its
`#form` spelling all read the answer from the operation's active iteration
(`TreeReference.java::contextualize`).
In a Save to Case property calculation, `current()` starts at that same
iteration for the write and any later read of its generated update. A path
filter keeps this original row while visiting its candidates.
Comparisons and membership checks use the original answer, including
repeated spaces in a text branch.

A Hidden Value can inherit a list of choices from one branch and take
another. A replayed number or Boolean keeps its class through calculation
and comparison. A write to a list of choices stores the submitted spelling
as a choice code. A day already carries its ISO spelling and stays a single
choice. For a comparison with a number, the other choice answer supplies
its exact text. At storage, trim the case value first. Only spaces
separate its choice codes. A verified string answer still goes through
that conversion and validation. Only a case copy can keep a legacy
choice spelling verbatim.

Core's `selected()` tests the actual string in the chosen branch. A
number, Boolean or date fails that test when reached. Compile the
alternatives to a common scalar type and check for text at evaluation
time so that an unused branch cannot prevent submission. A prefix
test instead reads the device text of each operand.

A Whole number answer loses the sign of zero in Core's `IntegerData` before
XPath reads it. The term compiler binds `-0` as `0` for that question.
A Decimal answer keeps its sign, so `1 div -0` gives `-Infinity` for it.

Inside a filter on a generated case path, a relative field reads the
candidate row's answer and its verified class. A `current()` field keeps
the original calculation's answer and class through nested filters
(`XPathPathExpr.java::evalRaw`). The same Hidden Value can hold a number
in one row and text in another. Resolve each row's classes against the
form's declarations independently, including rows without case changes.

An empty temporal operand is SQL NULL before date, datetime, and date-add
casts, including constant operands in untaken branches. A nonempty malformed
operand still fails. Submission evaluation attributes SQL temporal format and
range failures to the operation, property slot and source field identities,
retaining the original database cause and rolling back all effects.

Core trims restored property text through U+0020 at either end. Queries over the device case database and signed form openings apply that rule before comparing or copying a leaf. A saved property named `case-id` reads as the opaque case ID. The effective owner comes from the restored `userid` entry. Online Search still reads indexed values with their stored spelling.
