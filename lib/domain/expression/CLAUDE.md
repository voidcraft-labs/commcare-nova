# Expressions

Every persisted expression slot holds `Expression`, the one recursive union in
`types.ts`. `Term` holds identity leaves; a leaf enters an ordinary operand through
`{ kind: "term", term }`. Some existing slots hold leaves directly, including
`within-distance.property`, `in.values`, and `switch.cases[].when`.
`ConditionArm`, `ValueArm`, and `InstanceArm` describe syntax subsets. They are
not alternative stored-slot schemas or declarations of runtime types.

`formLogicSchema`, `conditionSchema`, and `valueSchema` are distinct lazy schema
objects over that same union. They choose the authoring grammar and served
description. They do not narrow stored types; their distinct definition identities
are the authoring family's key. The condition and value wrappers retain the
`Predicate` and `ValueExpression` registry names used in served schemas.

The schema admits structural shape. `slotProfile` and the checker decide which
arms and meanings a particular slot admits. Form logic follows Core's coercions;
record positions retain their typed query contract. Never infer a stored slot's
profile from its expression's root kind.

A form can count ordered companion result nodes or use a fallback when they
are missing. Its whole expression determines platform availability. The Web
Apps check follows short-circuit and conditional branches with the missing
node set, using Core's numeric truth and equality thresholds. A value read
that would unpack a missing result requires the Android result channel.
The source-bound single count still requires one identifiable supplier.

## Identity and spelling

Fields, choices, repeat rows, session datums, lookup columns, and location
metadata carry domain identities. Case property identity is `(caseType, property)`;
relation identifiers remain name-backed. An untyped `prop` is allowed only for a
standard property and has no case-type/property rename edge. A custom property
always stores its resolved type. Worker sources distinguish session data from
the worker record. `datumRefKey` is the sole domain identity key for a datum.

Read names use the worker path grammar in `casePropertyName.ts`.
`pathStepIssue` checks the additional restrictions on a condition that HQ
parses or interpolates before a worker runs it. Web-only letters constrain
the app at each worker read, including an unwrapped property operand, a direct
reference in wording or an independent value in a current translation. HQ
reads a Search condition's property names on the server. The worker name
check applies to the values the device supplies to that condition and to a
case list filter the device also evaluates.
A catalog entry alone makes no platform claim. A case property named
`__proto__` is an own property. The action boundary encodes that key
for React Flight and restores it in Preview. A Search requirement
checks the relative path and period rules first. A query's device values go
through the same checks whether a pattern chooses the query or filters a row.

`FieldSpelling` keeps hashtag (absent), absolute, relative, or current spelling.
There is no stored climb: Core contextualizes paths through repeats, and filtered
steps are what suppress that contextualization. `FormNodeRef` identifies logical
fields, query wrappers, generated repeat nodes, Connect nodes, form metadata,
roots, and repeat attributes. `formNodeKey` is the sole identity key, including the node role.
`formNodes.ts` owns the graph; physical names come from wire projection callbacks.
No wire element names belong in the stored document.

A form step holds a nonempty predicate tuple. The optional filter tuple is itself
nonempty and contains each full form-node identity once. The checker establishes
root-to-target order and configuration existence. Generated-node paths use
relative/current spelling. Positioned activities and form metadata can also use
absolute paths. Ordinary repeat attributes retain all field spellings. The
metadata tree has one stable role per supplied value and a wildcard for its
ordered children. Location is available when the form captures it.
The form root takes a filter only under an absolute spelling, where the root is
the path's first step (`typeChecker.ts`, `form-filter-step`). Every predicate is
an `Expression`, since a numeric predicate selects a position and must not be
coerced to boolean.

Computed operand slots retain one literal spelling. A direct property remains
direct in match and multi-select subjects; a direct literal or choice remains
direct in multi-select values. Primitive pattern/distance/unit branches reject
only duplicate untyped literal wrappers, and a distance also the negation of a
number literal no less than zero: a fixed distance no more than zero, which the
direct spelling refuses and the record dialect reads as that number. Literal
annotations are never discarded.
A wrapped untyped `short`, `long`, or `iso` in a date pattern means those exact
bytes; the bare string retains its existing preset meaning.

## One traversal

`children.ts` enumerates every recursive edge, including direct leaves,
`switch.when`, relation paths, and form-path predicates. `CheckPath` is the stable
semantic address shared by the checker, source spans, and editor. A `term` wrapper
is transparent. Form filters use
`[...path, term.kind, "filters", filterIndex, "where", predicateIndex]`.
Use `walkExpression` for discovery and its convenience visitors for narrower
queries. Do not introduce a second generic recursive switch.

`mapExpressionAst` is pre-order and preserves untouched object identity. Returning
`undefined` or the same object descends; a distinct replacement owns its subtree
and stops descent. `mapTerm` returns a `Term`, including for direct leaf slots.
To replace a wrapped leaf with a compound expression, use `mapExpression` on its
`term` envelope. Constrained direct slots reject the wrong leaf kind. The mapper
preserves direct choice-to-literal replacements and canonicalizes only the approved
duplicate operand spellings. `mapExpressionChildren` maps immediate edges when a
consumer must select a lexical context before descending.

## Context and projection

`ExpressionSlotRef` is the canonical owner UUID, slot, and typed member identity.
Array indexes are never slot identities. `ProseSlotRef` is the context of a prose slot and of each calculated value it holds: expressionSlotValues yields a value part under its prose slot with its path, and expressionSlotKey keys a prose slot too. The reference-slot registry owns
stored access; `FormStructure.expressionAt` supplies the same read to a prepared
form without manufacturing a partial document. `slotContext` retains the actual
slot while lexical row and form-node context can change.

Case list slots resolve column, mapping row, order and prompt positions
against the collection that owns each identity. Search Results slots
share the submitted prompt declarations, including their request keys.
Ordinary expressions keep the menu's own Search field names.

`printFormExpression` is a pure projection with occurrence spans and explicit
unresolved identities. `formStructure` and `formNodeGraph` supply domain topology.
CommCare names and wire function spelling are provided at the `lib/commcare`
boundary. Text parsing belongs to the authoring grammar and always creates this
same tree; it never installs a second stored expression representation.

## Relations and reductions

Normalization operates on `{caseTypes, currentCaseType?}` projections, not invented
checker contexts. It gives one boolean test one related-row scope and leaves
scalar roots scalar. Explicit relation/count scopes, query rows, projected row
values, and form-path predicates are lexical boundaries. Numeric form predicates
stay numeric. A hidden current-case dependency (`case-index` or `case-row-type`)
prevents rebasing a sibling relation read to another row. Untouched expressions
retain identity so form emission's precomputed node overrides remain valid.
The optional replacement observer reports changed expression identities after
their children, including relation rebasing. Targets transfer identity-keyed
bindings through those reported replacements instead of matching AST structure.

Actual relation lowering uses the strict destination resolver and fails closed.
Historical reference discovery and rename repair are total: an unresolved relation
has no discovered destination, rather than a guessed syntax hint or an exception
that prevents repair. Property rename helpers require the authoritative catalog.

Construction reductions preserve boolean coercion: a singleton logical join of a
scalar becomes `not(not(value))`; a known condition can unwrap. Double negation
unwraps only a `ConditionArm`. Authored multi-clause joins remain as written.
`simplifyForEmission` is the separate record-emission simplifier, never an editor
normalization pass. Date search lowering is shared by the wire and Preview; dates
use calendar bounds and date-times use the established UTC half-open day interval.

## The semantic authority

`checkExpression(expression, slotContext)` is the one admission and type walk for
stored expressions. A caller obtains the context from `slotContext(doc, ref,
lookupTypes, {form?})`; missing optional source text does not erase a real slot.
Missing owners, member UUIDs, or configuration do. The optional `FormStructure`
is the authoring preparation's complete structural view, not a fake document.
Lookup types are a Project definition snapshot containing no row data.
For a saved slot and an index made by `lookupTypeSnapshot`, the table keeps
the context by document, index, `expressionSlotKey` and the shared entry
UUID when that entry supplies a replacement case. An omitted index
means the shared empty snapshot. Both levels of a snapshot refuse writes,
and a kept context owns its copy of the address. A caller's own map,
a mutable parser view and provisional inference each get fresh contexts.
A proposed move supplies an immutable structure kept by the answer table.
That structure joins the key and its readers share one typed form across
all their slots and the authoring printer.
The validator keeps the context with form children over that saved answer,
separately for checks that need the graph of generated case nodes. A field
edit keeps the menu, operation, worker and place catalogs if their records
are unchanged. It reads inline choices from the new field records.

`sourceNode` is the actual slot's immutable evaluation node. `contextNode` is the
lexical node used inside a form-step predicate. `rows` is an immutable scope
stack; only its top row binds a row leaf. A legacy `table-lookup` alone captures
an active case row for its predicate. A nested case query hides the outer table
row, and an ordinary `table-rows` query never captures one. Form-step predicates
rebind only their context node, retaining the original slot, source node,
profile, and entry supplies. `expressionContextAtPath` performs the same rebinding
for the editor's semantic path.

`caseQueryKeyType` asks the checker for the case type of an ID before
binding the candidate row. A form's nested case query hides the enclosing
candidate even during that step. The checker keeps ID inference separate
from the full walk so a projected ID does not require checking all nested
predicates again. The full walk checks those predicates in their actual rows.

`typeOf` uses the same walk and kept outcomes without applying the slot's root
expectation. An outcome is a part answer of the table (`typeChecker.ts::checked`):
kept for a settled node, by its context's identity and the reading it is asked
in. A read that comes back round to an outcome still being worked out is
unknown, and nothing worked out under that stand-in is kept, so no outcome
depends on which slot was checked first.
It retains the case node test position for a device list filter, so an
operand the printer classifies on its own has the held class it had at the
gate. Server Search and other positions keep their own admission rules.
Its `NodeType` separates semantic `data`, Core's native `held` class, and optional
record identity `caseIdOf`. `scalarDataType` projects scalar data for consumers
that need it; row nodes and sequences have no scalar projection. Case-query row
typing follows an explicit record-type predicate or identity-bearing case-id
comparison. A custom property's qualifier never invents the query's row type.
A form's `case-index` term retains the case type that owns the link. Its
`caseIdOf` is the unique declared destination of that index on the device
case row. A missing or ambiguous link supplies no type to another query.
The same rule applies when a repeat's row ID comes from an index projection.
An existing ID equality can explicitly bind the row to the proven owner of
the projected index. An unqualified ID keeps its row untyped and its
properties keep their saved identities. Only an unchanged equality supplies
that prior binding when editing. New ID operands follow the declared
destination. A form can also read the optional restored attributes
`@external_id`, `@category` and `@state` in a `casedb` predicate or projection.
These use `restored-property` with `attribute: true` on both typed and
untyped rows. A Search result need not provide the same attributes.
In a record rule `sleep(ms, value)` types as `value`, which Core returns as it
evaluated (`XPathSleepFunc.evalBody`). A calculated sort runs on the device,
including on Search results. A list filter can also use `sleep()` unless
Search sends that filter to HQ as its search condition
(`vocabulary/caseRowDraws.ts`). The case store returns the value without
waiting. Its wait there is not held to
the number-literal check: Core reads text that is no number as a wait of 0
(`FunctionUtils.toInt`). Form logic keeps its untyped
reading, which Preview's form worker evaluates and waits in.

A `RecordQueryContext` is the separate SQL/query inference boundary. It holds
catalog, binding and lexical row facts. A device query names the row's
`casedb` or `results` root so a restored calendar date keeps its held class
when a formula selects it. Device list filters also carry the
`case-node-test` position when inferring an operand. In this position a
`cond` choosing between a day and a timestamp loses its specific type.
Query inference keeps an integer and a decimal on the same numeric path.
When matching a printed date and time conversion, `instantOperand`
uses the printer's branch reading. A pass-through call with those two
result types has no single type on the wire.
The case store retains the chosen value's actual class, including a
restored property that supplies text even with a numeric declaration.
HQ request conditions and writer inference omit both the root and the
position. There is no authored slot, source form node, profile or supplies.
Internal `inferRecordQuery` exposes
errors for writer inference and retained scalar rules. It is not an alternative
stored-slot admission entry point. Its bindings carry each answer's held class
where its type does not give it (`formFieldHeld`): inference hands an
operation's write the settled `hiddenHeld` and settles the types again under
it until it stands, so a writer opinion reads a Hidden Value as the gate does
(a yes or no Hidden Value stands as an `if`'s condition there too).
Writes in the same pass share one catalog with standard properties. An
open catalog lasts only through the enclosing derivation. Each slot reads
its operation from the form's ordered index and its write by property and
link path. All slots at the same point in the create order share the set
of earlier created cases. A target sees none of those cases.

For a case update, infer storage from every result a conditional can
return. An integer and a fraction need decimal storage in either order.
A choice and free text need text even if another form saves several
choices. Check each result against every destination. Two results that
fit the same storage need no comparison with each other. Keep comparison
errors in conditions and operands, and keep device clock-loss findings.

A Basic update to the form's own selected case can take its name or
owner directly from a question. `basicAnswer` on the assignment
permits the bare answer kinds in `basicScalarAnswer`. Calculations,
target IDs and link IDs keep their identifier checks. The field rule
uses the same answer's text projection for the name, external ID and
location ID. Read the original numeric question for the comparison,
even when the untyped case bind rounds the submitted value.

The writer set excludes a marked `date_opened`, `last_modified`, `case_id`
or `status` leaf. Its assignment checks every returned branch of `if`,
`cond`, `coalesce` and `switch` for a portable scalar and allows different
branches to supply their own text. A multi-select fed
through a text operator still fails. An unmarked `date_opened` assignment
accepts a date or its ISO day text. A direct Hidden Value can also supply
an intact timestamp. Each contributes a day to writer agreement while
the case's read type remains datetime.
For a block that may leave a property as text or as a declared number,
the held text contributes the numeric declaration to writer agreement on
that type alone. A Hidden Value carries the same rule on its first destination,
in either order of the case types. A separate change that saves the same
answer to a number must fit that destination independently. For a shared
entry, `slotContext` keeps the parent's expression and questions and uses
`sharedEntryUuid` to resolve the record the entry selects before any type
change or linked write. A mixed Hidden Value can have no single inferred
type. Each property that casts a saved answer or holds several choices
checks the individual results in `ExpressionFacts.submittedOutputs`, including
the ISO day format and blanks. A calculated yes or no still acts as a
condition in the form. Core submits its value as `1` or `0`, which a
number or text can hold. Those digits alone leave an undeclared property
untyped, including when a copy or operation saves them. Even a calculated
copy with an integer bind preserves the Boolean or its starting answer's
text digit in Core. A choice bind can cast the text to a choice. A separate
writer or declaration can supply a numeric type.
Direct copies carry the results of calculations and starting answers
through the receiving answer's cast, including an automatic date and
time bind. A later starting answer can capture an earlier field's
starting answer before the calculation settles. The assignment immediately
triggers dependent calculations. A later starting answer can see their
values too. A field's own default can replace a triggered calculation
and a later assignment upstream can trigger a fresh calculation. A
default can capture a value only between its assignment and replacement.
When it does, it keeps the result for its own case write, and later
defaults can read it in turn. Compare assignment order within a form
opening or within one row insertion. A row the worker adds sees the
settled answers of the enclosing form or row, even if its repeat comes
first on the form.

Index calculation triggers separately from possible results. Their order
and dependencies come from the form slice, so editing another form keeps
that index. A question's
starting answer can trigger every calculation that reads it, even inside
a condition and even when the answer is blank. Form opening ends with a
full calculation pass. A default reading a calculation before its first
trigger sees a blank unless the field already has a starting answer.
An explicit answer type casts only a nonblank result. A generated
repeat count has its own calculation beside the repeat. Its inputs
trigger the count and in turn any calculation reading it. Keep possible
results for generated inputs whose assignment timing is unknown.
The final pass and later worker edits cannot rerun that default. Find
the first and last triggers in shared walks. Only a calculation triggered
on both sides of its own default needs its next trigger resolved between
them. Work in assignment order. Retain the nearest trigger for each
explored branch until that trigger has passed. Row insertion
skips the calculations directly
triggered by its assignments in the last pass. A later assignment or
another calculation that runs again can still trigger them. Otherwise
the last default on such a field can be saved, alongside results a later
worker edit could trigger. Keep temporary results separate from those
that can reach a case write. Trace default reads back through calculations
in the same event. Find the next reachable default after the assignment
and skip a temporary result if it expires before that read. Index direct
read times and retain both ends of the interval between reads. Calculations
can be visited in a different order from the form's questions. Expiries
that exclude the same next reachable read are equivalent. A default
that reads an unrelated answer cannot distinguish them. For the same
result and expiry, only an earlier assignment can reach additional
defaults. Repeated references and cycles cannot make an assignment
precede itself. A field with no
source stays blank. A nonblank result of unknown type cannot certify
text as an ISO day.

Resolve direct copies together when a fixed source reads neither another
Hidden Value nor the case catalog. Follow automatic, untyped, text and date-and-time
calculation binds that preserve the source type during typing and the
source class during held-class inference. A writer, conversion or cycle
still goes through the ordinary agreement passes.

For list storage, a calculation that gets its choice type from a choice
answer can return another Hidden Value with no single read type. The
calculation supplies one choice answer, including through direct copies.
A type borrowed from the first property the answer writes gives no such
evidence. Keep the original alternatives and held classes for other casts
and for `selected()`, which checks its own operand. A real text writer
can still require text storage. Text inferred before the choice branch
settles cannot decide the final type on its own.
Writer agreement uses the same storage results wherever a case write
returns the answer, including a branch of `if`, `cond`, `coalesce` or `switch`.
The tests that choose a branch supply no stored values. If one branch
returns a Hidden Value that can give a number or text, a numeric fallback
alone cannot make the property a number. A date question and a yes or
no answer also share a text property where its declaration leaves the
type open. A declared date still requires a day.
Text and a single choice check the whole answer. A later whole number
assignment can accept integers even when the first destination stores
decimals. A Basic follow-up can save the day of one typed clock to
several day properties. For `date_opened`, a label alone never changes the
standard type. A direct Hidden Value that supplies a full timestamp keeps
its formatter on each opening update. A bare untyped update takes the local
day from a Date. Read that projection as `dateCoerce(field)`, including
when the clock comes from a conditional or a copy. Read the corresponding
formatted update as a direct reference. The same branch check decides
whether a write from HQ needs its mark.

An opening day can come from a data table through a Hidden Value.
Follow its calculations and starting answers back through other fields
and the writers of case properties, including properties supplied by a
linked case in another form (`caseWriteMark.ts::deriveTableInputs`).
For that assignment, `openingDayAnswerFacts` runs inference with the
Project's column types. A case load runs after the form's starting
assignments. A starting answer can capture an earlier default, while
a later calculation sees the loaded property. Check the source of each
temporal starting answer, including a copy. Visible Date and Date and
Time questions have a fixed type. Check their starting answers and case
loads after inference settles. Those values can prevent a form from
opening even if the worker would change the answer before submitting.
A default that copies an earlier Text answer in the same form opening
or inserted row receives its starting text. Follow those copies, including
password and barcode answers, through calculations triggered by that
starting answer. A later question is still blank. Treat subsequent worker
input as editable text. It cannot change a default already captured.
Core wraps a native date in the receiving class before casting. A Date bind still needs a day when
the source is text. A Date and Time bind can also parse a timestamp.
A declared property keeps its type on read. Check the contributing
writers against that declaration before trusting the read.
Every write on the same settled document shares one answer for that
immutable snapshot (`lookupReferences.ts::lookupTypeIndex`). An unavailable
or empty snapshot uses the document's own answers. A caller's mutable
index is read afresh. Only the answer facts feed this slot. The
document's ordinary inference and case property catalog stay independent
of the Project. Missing columns leave the mark alone and the lookup check
reports the problem.

Form positions keep Core's coercions. An equality prints as the bare
operator Core answers by `XPathEqExpr.testEquality`, so a date against a date
and time Core holds as a Date (an answer, `now()`; compared by ISO day) and a
yes or no against any value (the other side turned into one by
`FunctionUtils.toBoolean`) are held. An ordering is Core's own numeric
ordering (printed as the bare operator, `XPathCmpExpr.evalRaw` through
`FunctionUtils.toNumeric`) where `typeChecker.ts::coreNumericOrdering` says
so: a text or choice against anything but a clock or a date and time, and a
date and time Core holds as a Date against a value of another known kind
but a clock, which Core orders by its day number. A date and time held as
text (a case property, a table column, a literal), and a literal an author's
typed ordering reads as no number or no moment, keep the typed refusal for
an author. Whether an ordering is Core's is worked out from its operands'
types wherever it is checked, printed or read, never stored, so retyping an
operand changes it in the same batch on every editor. A reading of CommCare
HQ's source sets `heldCoreOrdering` on a form ordering where an author's
same text would use a typed comparison. An ordering that can receive a
clock still stops, even through a branch of a retained comparison. Core
reads wall-clock text as NaN. The flag counts only
while Core's ordering still applies to the operands' types, and a record
slot refuses it (`held-core-ordering`). The form rule
set then refuses only, one finding per comparison: a time ordered before or
after (`time-ordering`, NaN in Core); and, for Nova's typed ordering, which
compares moments, a date against a date and time and a date
and time against a known value that is none (`incompatible-values`, reasons
`date-datetime` and `datetime-ordering`), a provably non-numeric literal, and
the instant comparisons a device lowers. A string literal opposite a typed
operand takes the type its ISO date, date-and-time or `HH:MM[:SS]` shape
spells; in an ordering every string literal does. Record
positions keep the typed condition/value grammar, scalar compatibility (a
date/datetime pair authored in Nova is `incompatible-values` reason `date-datetime`),
relationship resolution, assignment representation rules, and slot-specific
availability.

A Search requirement, check or device branch of a Search filter may read
a named answer by input UUID, or all answer nodes with `search-field-nodes`.
The current query supplies both its ordinary instance and the legacy alias.
An earlier inline query with a distinct name supplies its answers only when
it ran on every route. Bind it by module UUID. Preserve an unavailable
source in a statically skipped branch by its typed standalone or inline name.
The checker follows Core's lazy boolean and conditional operators and blocks
any edit that could reach it. An answer entered by a worker can change and
cannot prove that a branch is permanently disabled.

For a Search filter or advanced field, distinguish a device expression from
the clauses it supplies to HQ. The device constructs every branch of an
HQ `and`, `or` or row-dependent choice before HQ tests any rows. A known
true comparison in an `or` cannot make the next clause's answer available
on Android. Only a branch removed before emission, a choice the device
makes between clauses or a short-circuit within one device XPath can
avoid the read. Use the emitted filter's CSQL positions for that decision.

Android drops a named Search's answers when it keeps its results. Use
`androidNeedsEarlierSearchAnswers` both at the gate and when detecting
what a document can run. Choices, requirements, device query clauses
and checks on fields that can start with an answer need Web Apps for
a read from an earlier Search. Android ignores a check on a field that
always starts blank, even after the worker types an answer.

Core casts the whole Search check to Boolean, so a count or a joined
answer needs a comparison or another operator that consumes it. Logical
operators with multiple operands, `not` and the test of `if` convert scalar
operands to boolean. Arithmetic converts its operands to numbers.
A one-clause group prints its child alone and performs no conversion.
When removing the other operand in the builder, keep a surviving answer
count boolean with `> 0`. In a restored-case or property filter a bare
count is valid and selects a position. Each filter on the case, its
property or a link in a Search requirement or check must yield a condition
or a number. Core's `EvaluationContext.expandReferenceAccumulator` unpacks
each test before checking its type. A text or date read alone drops the
node, as does `literal(true())`, which prints as text. A comparison or
`true()` supplies a boolean. Check each reachable result of a conditional
in the filter. For example, both `1` and `session('drift')` have type
`int`, but Core holds the latter as text. `numeric(session('drift'))`
supplies a position. In `coalesce`, a later argument can supply the result
only if all earlier arguments can be blank. Core keeps scalar booleans
including false and finite counts including zero, even inside an `if`
or `switch`. The function table marks calls that always return a finite
number. Conversions such as `int` can return NaN, which Core skips.
Check the arguments of `cond` in alternating condition and value positions,
ending with the fallback value.

HQ interpolates the dots in a Search requirement before it can supply
a case. A property filter there can select by position, but cannot use
`.` for the filtered value or `..` for its owning case. Search validations
can use either step. An undeclared property read through that parent must
have a name the app's worker platforms can parse.

A calculated case column gives its template a scalar to print.
`wholeExpressionPosition` marks its result `column-output`. The values
of `if`, `switch` and `coalesce` inherit it, as do the printed parts of
`concat` and the argument of `string`. Each text conversion produces ordinary
text and keeps Core's rules for how many nodes it can read. A reading of
HQ's `cond` in a column uses the corresponding conditional tree.
When these results disagree on type, `branchResult` reports a text column
with `mixedColumnOutput` and leaves each arm intact. The same expression in
a device list filter keeps the chosen scalar's native class for the test.
An arithmetic operation in a column converts the selected scalar to a
number. `string-length` counts the UTF-16 units of its text. These conversions
also apply within a test. A direct comparison, a whole-number quotient, an
independent order calculation and a typed case write keep their own rules.
A null arm stays neutral.
`resultPathIndex` follows only the paths to returned values so that the
checker distinguishes assignments from their operands. The reader uses
`columnOutputPathIndex` to follow converted arguments too, keeping a
displayed choice from typing one property by another.
`outputSlotConstraint` gives the editor the same boundary for narrowing
choices by their siblings.

For a distance column, `visitColumnOutputs` visits reachable alternatives
once. Each result can report a possible blank to the enclosing fallback.
That keeps later values in scope precisely where an earlier value may be
blank, without walking the nested branches again. The validator and the
editor use the same check for a location and compatible alternatives.
When a distance calculation prints choices through `concat` or `string`,
check the assembled coordinates. One printed number can supply a component
of a pair. Trailing spaces supply none. A printed Boolean always fails.
`coordinatePrefix` groups partial numbers by which continuations they accept.
Keep this check bounded even when a formula chooses every digit separately.
Parts that read the same stable condition on a case see the same answer.
A fresh draw can change on each read. An impossible prefix stays invalid
even when the remaining text comes from a case. Leave uncertain combinations
of case values to runtime. A blank can advance a fallback, including a
numeric NaN before conversion to text.
Use `fixedColumnValue` for constant choices, conversions and arithmetic
in these checks and in the Search answer check. Work out a switch’s
subject once. A worker’s day-number epoch, case data and submitted answers
remain unknown until the calculation runs.

Both rule sets refuse a structural many: a read of a repeat's answer from outside
that repeat, across a step no filter narrows, or a `selected-cases` read, in a
position that needs one value (`many-values`, reason `repeat` or
`selected-cases`). Positions that take a node-set (`expressionFunctions.ts`'
`manyArguments`, a node-set profile or expectation) admit it; pass-through
positions (`if` branches, `coalesce`'s last, `switch` results) carry the mark
to their consumer. Nova's form comparisons of moments enforce millisecond
precision (`datetime-literal-precision`). A bare form comparison brought in
from HQ keeps the whole timestamp as quoted text, including any longer
fraction. Core reads that text as NaN in an ordering and preserves its
spelling in a text equality. A `format-date` pattern that is
not one fixed CommCare pattern is `format-date-pattern-not-fixed` where the
profile targets the case store. `here()` is admitted where its cell holds
(`vocabulary/cells.ts::hereCell`): where Core installs the handler, a case
list's calculated column, order calculation and mapping condition, and a
lookup's result; elsewhere it is `arm-unavailable` reason `here`. Where the slot admits it, a leaf a declared
platform lacks is `arm-unavailable` reason `platform-unavailable`, read from
`ExpressionContext.platforms` (`declaredPlatforms`, filled by `slotContext`),
beside the reasons `here` and `places-unavailable`. `choice-name` is unavailable everywhere, reason
`choice-name-dynamic` when the named question's choices are not inline. A
Hidden Value leaf reads inference's data type, held class and lost clock
(`inference.ts`); an untyped one is `_any` with its held class, so it holds no
opinion yet stays comparable. A date and time whose clock may be gone carries
`clockLost`, and an assignment of it to a date-and-time destination is
`expected-value` reason `clock-lost`.

An incoming bare comparison can have the same two operands as a Nova
comparison of moments and give a different answer. The comparison itself
keeps `heldCoreComparison` where `instantOperand.ts::readingHoldsCoreComparison`
recognizes that distinction, including a record's date against a date and
time, a form's day against timestamp text and an ordering where a branch
can supply either a day or a number. A device orders a Date by its whole
day and date-and-time text as NaN. Equality compares two Dates by ISO
day and two strings by exact text.
The checker still checks both operands and their slot. It refuses the flag
outside these comparisons. An edit around the test keeps the flag, and a
new comparison uses Nova's rules.

`instantFields.ts` builds the field reads both the printer and the case
store use for instant comparisons and local clock conversions. A term may
appear more than once. Each use evaluates its source, so a fresh value
can change between reading the hour and reading the minute.

`instantOperand.ts` is the one classification of a comparison over dates and
times, read by the checker and by the on-device emitter
(`lib/commcare/xpath/wire/fromExpression.ts`), so neither lowers or refuses
what the other does not. It classifies each operand by its leaves, recursing
into `if`, `coalesce` and `switch` branches (Core passes the chosen branch's
value through unchanged, so each branch keeps its own held representation),
and `comparisonPlan` says how a device runs a Nova comparison: `lowered` (an
ordering with a moment on either side, an equality, `in` member or `switch`
case with a moment on one side and a moment or a value of unknown type on the
other), `day` (a `casedb` `date_opened` or
`last_modified` ordered against a day-aligned operand, or two system dates,
under any operator) or `bare`. A form literal leaf, a direct operand or a
branch of an `if`, `coalesce` or `switch`, takes the type its comparison gives
it (`comparisonOperands`, `formLiteralsShaped`), so a literal shaped as a date
and time ordered against one is folded like a record literal, to its integer
directly and to its canonical text as a branch. Wherever `toWire` prints the
expression (`onDeviceContext`): in a slot whose targets include `XF` or `SU`,
and in a value of a server search condition that a device works out before
the search runs (`searchRuntimeValues.ts`, the walk the CSQL emitter and its
validators share; `checkExpression` infers each such value again with
`runsOnDevice`), a `lowered` comparison with a leaf that has no instant text
is `incompatible-values`, one finding per comparison and none where it
already holds another: a `casedb` system date (`day-only-on-device`, with
`instant.comparison` and `instant.property`), a clock-lost value (`clock-lost`,
with `instant.field`), a date (`date-datetime`), a literal no spelling reads
(`unreadable-datetime`, by `literalInstantMicros`, the fold's own grammar,
which reads a four-digit year, a day that exists, a clock to 23:59:59 and an
offset's two-digit hours and minutes, and whose `literalInstantText` prints
any literal it reads in the literal's own date and offset; `instantTextOfMicros`
is its inverse for a count of microseconds: the canonical UTC text, or an
offset behind UTC where the UTC year is past 9999, and the reader of CommCare
HQ's apps writes a folded literal back with it), and a literal or a
branch of another known kind, or a branch of unknown type holding neither
text nor a typed date (`datetime-ordering`, or `datetime-equality` under `=` /
`!=`); a blank literal names no moment and is admitted (but a record ordering
refuses a direct `null` operand, below). Which leaves have no instant text is
`instantLeafSpelling`'s answer, the one function that also says what the
emitter prints for each leaf of a lowered side at its place (the whole side, a
branch, a value of a `coalesce`) and, through `instantSpellingMember`,
`instantOperandMember` and `loweredComparisonMembers`, the one tree the reader
of CommCare HQ's apps and its canonical form take for that print. A
`datetime-coerce` of a literal that names no moment, a blank or a yes or no
included, is `unreadable-datetime` in the same places, since a device prints
the moment as a value (`instant.ts::datetimeCoerceValue`), and one of a branch
node some of whose branches a device coerces to a day (`coercesToDay`:
`date()` of a system date, of a value whose clock is lost or of a value that
names no moment) beside a branch it coerces to a moment is `branch-values`
(`coercedValueRefusal`), and so is a branch node one of whose branches gives
only such coercions beside a branch that gives a date and time, as
`if(c, date(x), now())`, which both print, is (`branchesMixCoercedDays`). The
emitter throws by the same two functions, so a device prints exactly what the
checker admits.
`dayOnlyRefusalCopy` and `systemDateWhen` are the day-only sentences every
surface assembles, whose next step (`date()` on both sides) the checker
admits. An unknown operand against a moment takes the row of what it holds,
text or a typed date, in an ordering and an equality alike, so an untyped
Hidden Value holding a moment's text equals that moment in any spelling; two
unknown operands, or one against a value that names no moment (`x = ''`), stay
bare. A comparison a server search makes itself never lowers, so these never
fire there. CSQL text is a `CsqlNode` tree printed by
`lib/commcare/csql/print.ts`; a value the grammar cannot hold is a runtime
segment of device XPath, which is how `today()` reaches HQ's search as the
worker's day. Which subtree is which is one position function,
`csqlPositions.ts` (query, anchor, server value, raw argument, runtime), which
this checker reads for its position-dependent findings and the emitter and
the fold read through `lib/commcare/csql/positions.ts`. `ruleSets.ts` owns their scalar tables; editor
constraints read those tables rather than introducing another checker. Form
literals must have an exact supported spelling. A static choice default is
refused (`default-not-a-choice`) only where no output it can give succeeds: a
blank token in a select's answer initialized as the form opens, or, in an app
that runs on Web Apps alone, a value naming no current choice of a question
always presented with its starting choice (`checkChoiceDefault`). Numeric defaults use `numericAnswerText`'s native answer
spelling: Core's integer tolerance and signed-long conversion, then the shared
OpenJDK 17 formatter for decimal answers. The finding's value uses the same
spelling; JavaScript's `String(number)` is not the select's answer text. Shared
storage never admits a record-only expression in
form logic: a form count takes its filters inside the node-set, and a form row
property reads the current queried row without a record relation path. New form
table and location reads remain unavailable until
their complete emission and instance-declaration boundary ships; existing record
lookup and owner-location carriers, including a form choice filter, keep their
current admission.

`entryDatumSupplies` owns domain entry identities. The checker admits a scalar
session datum only when that entry supplies that identity as scalar. A worker-record datum needs an active write; a `session-user` leaf
whose source is the worker record reads it directly and needs no such datum. Form-link datum names must occur
in the destination frame's supplies. Wire names remain in the entry projection.
`formLogicFindings` is a presentation projection of `CheckError`; the builder and
commit/export validator share it. Parser syntax failures are authoring errors,
never stored raw-XPath validation codes. There is no printed-source checker.

## Non-obvious arm facts

- `in.values` and `switch` cases hold literals or `choice` leaves.
  `multi-select-contains` values admit computed values where the slot's profile
  admits them; where a device evaluates one, it must be a single choice, since a
  device tests the whole value as one choice, and a value of no type (a `null`)
  is refused there too, since it prints as the blank text does.
  Both operands must give Core strings in every result branch. This includes
  branches of a Hidden Value, a generated case change or a Connect
  calculation, even through copies of that value. `calculatedSource` checks
  those branches in the slot where the calculation runs. A form can copy
  a case ID or read through a wildcard root even where the submission
  rule can read only the copy. A calculated ID in a repeat keeps its class
  through a copy or `id-of`. A root create sets its ID as text at opening,
  and a lookup by ID also returns text. A relationship taken from an
  answer keeps that answer's class. A Hidden Value bound to a Time or
  to one or several choices gives a calculated Date to XPath as text.
  A successful `index-of` returns a number even though a miss gives blank text.
  A query repeat's row index is a number in the count placement, where
  `jr-insert` writes an integer element. Model iteration keeps the
  index in an untyped attribute and XPath reads its text.
  Numbers and Booleans keep their classes (`Recalculate.java::wrapData`).
  The checker follows a shared calculation separately through a choice
  answer and through a direct read. When the export
  wraps a fixed column such as an external ID in its text guard, a later
  read gets text. The same applies to formatted date and time answers,
  including those saved through a parent link. Where Case Management
  names a case or saves its external ID directly from a Date and time
  question, the case node holds the answer's calendar day as a Date.
  A Save to Case calculation that formats the same day gives text.
  A timestamp formatter
  leaves a copied value of unknown type alone. A raw name, owner or
  linked case ID also keeps its original class. Case Management reads
  the answer directly for an owner, including a parent's owner. A
  worker update or an Advanced load can rename a case directly from
  an answer unless an action supplies its trimmed or formatted sibling.
  Ordinary Save to Case name and owner calculations give text. Before a first
  publish, the first eligible worker update takes the Basic action.
  When several changes share an Advanced load, a property read names
  the first change and takes its value from the change that supplies
  that property. Each source uses one
  context so a cycle reaches the checker's existing recursion guard.
  A record Boolean
  literal prints as quoted text, while a Boolean calculation does not.
  Annotating a number as text leaves it unquoted. For a device, the checker
  refuses that spelling in membership and in comparisons with a whole
  multiple-choice answer, including the tests within `in` and `switch`.
- `quotient` divides whole numbers: the record checker refuses a decimal
  operand (`number-value` reason `whole-number-quotient`), as the record
  dialect does; `div` divides decimals.
- `switch` is the simple-CASE form (`on`, then `cases`), so the discriminator
  evaluates once per row at the Postgres target.
- `table-lookup` resolves one result column from the first authored-order row
  whose table-scoped predicate matches. Its stored table and column references
  are UUIDs; Preview and CommCare projection resolve current names only at their
  boundaries.
- Every leaf enters through the `term` arm, and `Term` has no expression arm.
  Row leaves read the row of the nearest enclosing row-scoped construct; a row
  leaf with no row in scope is the checker's `row-scope`.
- Custom worker information is `session-user-property { userPropertyUuid }`,
  stored by stable identity and resolved to its current slug only at Preview,
  SQL, or CommCare emission. `source: "worker-record"` reads the worker's own
  case (a form's `#user/`); no `source` reads session user data. The separate
  `session-user { field }` arm stays name-backed for fields with no Nova
  entity: from the session only a key CommCare writes itself
  (`undeclared-worker-field` refuses any other), and from either source never
  a declared slug (`worker-property-read-by-name`), which the parser binds to
  its identity instead.
- A `via` of kind `self` collapses to the inner `where` (no identity join).
- `any-relation` is direction-agnostic: for the canonical `parent` index its
  possible destination types are the origin's parent UNION its direct children,
  and an omitted `ofCaseType` is valid only when that union has one member.
  Where the destination is exclusively the parent or exclusively a child,
  normalization materializes that proven direction. Remaining paths expand to
  `(<ancestor-form> or <subcase-form>)` in CSQL; Postgres compiles their two
  single-hop variants as a `unionAll`.
- A named link can supply its destination when the effective catalog has one
  matching case type in the requested direction. A custom link with no known
  destination or several possible destinations needs an explicit
  `throughCaseType` or `ofCaseType`. The Builder compares every effective link
  in `inferenceFingerprint`. A group condition can change which case receives
  a link and invalidate a different menu's filter even when every property
  keeps its type.
- A repeat count's expectation is a whole number: `int`, or a read of a single
  select whose inline choices are whole numbers (ASCII digits with an optional
  sign, inside Java's `int` range, the part of `Integer.parseInt` Nova admits).
  Anything else is `expected-value` reason `whole-number-count` (with
  `CheckError.repeatCount.type`), `count-choice-not-whole` (the select and its
  first value that isn't whole) or `count-choices-unknown` (a select whose
  choices come from a data table or cases). A read of a count repeat's
  `count-result` is `int`.
- `capture-link {field}` is the HQ address of the file a capture question
  submitted, admitted only as the whole value of a case write
  (`arm-unavailable` reasons `capture-link-slot` and `capture-link-field`); a
  bare read of a capture as a write value is `expected-value` reason
  `capture-answer`. Form text spells it `capture-link(#form/<question>)`.
- A query repeat's `relevant` evaluates at its row (`{kind: "field", uuid}`),
  in both placements, so a stored condition prints relative to the row.
- `count(self)` is the cardinality of the current row: `1` without a filter, or
  `1`/`0` according to its `where`. The condition runs inline, so a relative
  path still starts at the enclosing form node or candidate record.
- `case-list-search-text` is a value arm, not a `Term`: it names no identity,
  since no datum supplies it and its node names no list. It is what the worker
  typed into the evaluating entry's one case list's search box, read as text
  from `session/data/stringquery`, which only Android sets. A slot admits it
  where `SlotProfile.caseListSearchText` holds (a form's questions and Connect
  settings), and elsewhere it is `arm-unavailable` reason
  `case-list-search-text-slot`; the entry must supply exactly one
  `selected-case` (`entryDatumSupplies.ts`), and otherwise it is
  `datum-not-supplied` reason `case-list-search-text` with the count of case
  lists (`CheckError.caseLists`). Form text spells it
  `instance('commcaresession')/session/data/stringquery`; the record dialect
  has no spelling, and no Postgres-target slot admits it.
- `case-list-lookup-count {module}` identifies the one physical selection
  supplying an Android companion result across a form's entries. Every
  entry must offer one selection from the same lookup detail. This includes
  parent and Advanced lists, mirror menus and shadow forms. A filled
  selection where no lookup ran contributes no count. The count includes
  distinct keys outside the list, preserves a returned zero and is blank
  when absent. Unconnected browser Preview leaves the result absent.
- `case-list-lookup-counts()` reads the ordered result nodes. A step that
  returned an empty identification contributes zero. A step that supplied no
  identification contributes nothing. Core gives the nodes one shared name,
  `fingerprintquery`, and supplies no selection identity. A 1-based position
  addresses that result sequence. A filter over the sequence reads its
  current result as a numeric node. A slot admits the sequence where
  `SlotProfile.caseListLookupCounts` holds: every expression Core evaluates
  on the entry's frame, so a form's own logic, its opening values
  (`form_entry_value`) and its links (`form_link_condition`,
  `form_link_datum_xpath`); elsewhere it is `arm-unavailable` reason
  `case-list-lookup-count-slot`. A case list, a later selection's source and a
  display condition stay outside, and so does an opening value in a form that
  keeps one named `fingerprintquery` (`SESSION_DATUM_NOT_SUPPLIED`), which joins
  the shared slot only once Core computes it.
  The Android lookup's arguments and returned-key calculation can read the
  same sequence before its own case selection is made. Both calculations
  see earlier steps only. HQ appends an Advanced form's computed opening
  values after its case loads, so a named opening value cannot supply the
  lookup that preceded it. Preview authenticates the earlier result receipts
  in frame order and binds their counts to a lookup that reads the sequence.
  A form with no current companion supplier can keep a count comparison and
  fallback expression. Adding a supplier later gives the same expression
  access to the new result nodes. Previously stored literal calculations keep
  their values. Core cannot open the form if a required scalar calculation
  reads an absent result node. A count can inspect that absence and return zero.
- An entry can put a computed opening value in the same session
  slot. Core writes that value first and appends every returned count in
  selection order. `case-list-lookup-values()` addresses this shared slot
  and gives each position text semantics. An ordinary opening with no
  companion result still holds the computed value. Web Apps holds that value
  without any companion counts. The physical slot is
  independent of the supply identities used by ordinary opening expressions.
- The session context fields type by what Core writes: `drift` and
  `window_width` as whole numbers (`int`, held as strings), the other five as
  text. `window_width` is admitted only where `SlotProfile.windowWidth` holds,
  a slot CommCare evaluates while a menu or a list loads (every module slot and
  a form's display condition): a later form request carries no width, and a
  fresh form's bare read of the absent node throws
  (`proof/native/core/SessionContextRuntimeTest.java`), so every slot a form
  evaluates refuses it as `arm-unavailable` reason `window-width-in-form`.
- A form of a menu whose forms read the search reads that menu's Search
  fields (`FormExpressionFacts.formsReadSearchModule`) in its questions and
  Connect settings; a form link's slots refuse the read as
  `search-answer-unavailable` reason `form-link` (it runs after the form
  closes), and any other form, a child menu's of such a parent included, as
  reason `not-forms-read-search`.

## The clock-keeping date

In form logic the checker types `date(format-date(X, '%Y-%m-%dT%H:%M:%S.%3%Z'))`
as a date and time held as a Core `Date` (`datePattern.ts::isClockKeepingDate`,
read from the tree, never from text), and every other `date()` as a date. Core
parses text with its clock and does not round it (`FunctionUtils.java::toDate`),
so that one shape keeps its time of day, and `fieldValueType` binds a Hidden
Value that writes nothing and is calculated by it `xsd:dateTime`, under which
Core holds the `Date` as `DateTimeData` (`Recalculate.java::wrapData`). The
date-and-time split's joined value is this shape (`clockKeepingJoin`), so its
readers read what the question held: `instantOperand.ts::byType` classes it
`typed` and its comparisons lower by instant. Form logic has no spelling of
`datetime-coerce`, whose only Core spelling is `date()`, already `date-coerce`'s;
the record rule set keeps its own `datetime-coerce` and types every `date()` a
date. A form brought in from HQ can already use Core's direct reading of
timestamp text. `date-coerce.deviceReading` preserves that expression through
Preview, expression editing and publishing. Nova displays it as
`device-date(...)` in the form editor and emits CommCare's plain `date(...)`
with the same argument. The presentation spelling is only a form-authoring
function. An explicit date-and-time bind preserves a calculated clock, and a
direct Basic calendar-day case write keeps the day in its separate case leaf.
Inference follows the results an explicitly typed clock calculation can
return. A fixed `if` or `cond` test excludes unselected branches. A reference
to another calculated clock that always gives blank stays blank even when
that field has a display condition. Propagate blanks from proven results
to their readers once every possible result is blank. A cycle cannot
prove itself blank. A clock and a day fallback such as
`today()` agree on the clock bind even before held classes settle. An opening
assignment can still supply a clock through the field's date-and-time cast. A present
value such as `now()` or `today()` ends the possible results of `coalesce`,
including when every reachable result of a conditional is present.
Core evaluates all its arguments first, so a conversion that always fails
still stops the reading. A failure behind a short-circuited `and` or `or`
only stops an evaluation that reached it. When a condition is unresolved,
an invalid conversion in a text result beside a clock keeps the direct
update's untyped case leaf.
The calculation keeps all its arguments on export.
`device-datetime-default(...)` preserves the native cast of an opening
assignment. It supplies the whole Date and time starting value. The emitter
prints the argument itself, which the device assigns to the typed answer.
The checker validates the argument and the starting-value position.

## Blank semantics: a locked invariant

`is-blank` is the one stored absence operator. It matches an absent or empty
value, including literals and calculated values. Zero, false and whitespace are
not blank. Device expressions compare a string projection; CSQL retains its
property-missing query semantics. No strict-absent arm exists for some targets
to widen.

## `matches-pattern`: one leaf, one runtime

`matches-pattern { left, pattern }` is JavaRosa's `regex(str, re)` and nothing
else: `Pattern.compile(re).matcher(str).find()`, so the pattern is Java
`Pattern` syntax and unanchored. CSQL has no regex function and Postgres's
regex dialect differs from Java's, so the leaf is admitted only where the
device alone evaluates it: the admission cell
`vocabulary/cells.ts::patternCell`, held in form logic and, among record
rules, at a Search prompt's `required.when` and `validation.rule` and in
device positions of `case_search_filter` and `search_input_predicate`.
An empty Java pattern finds a match even on an empty answer. Keep it
and longer expressions intact in device rules.
When a pattern chooses the Search clause or value, check all device values
for untyped reads like `case[1]/village` against each worker's XPath name
alphabet. The case at that position has no declared type to supply a
property check. A pattern filtering the restored rows themselves continues
to use the form rules under which those predicates were saved.
`csqlPositions.ts` distinguishes the device choosing a clause from the
server filtering cases. Shared list rules remain outside those positions.
For a server pattern, `lib/commcare/csql/representability.ts` refuses it with
`pattern-match-not-csql`, the checker with `pattern-match-unavailable`, and
`walk.ts::expressionUsesPattern` is the reader Preview uses to route a
pattern-bearing constraint to the XPath worker. It is deliberately not the
automations' portable regex subset (`lib/domain/automations.ts`): that subset
exists because HQ runs those rules in Python, and this leaf never reaches
Python or Postgres.

## Record rules worth knowing

The row wildcard in `count(*)` is the existing `choice-row-node` with
`detail: "children"`. A form query over restored cases can count a row's
children in a predicate or count the children projected from all matching
rows. The checker validates the whole query before counting its results.
An ordinary case list can count it in its filter,
columns, sort and mappings. This gives no scalar meaning to a wildcard.
A Search result can have different children from the restored record.
An ordered comparison of a date and time with a number in a suite case
expression uses `heldCoreComparison` to keep Core's day comparison.

- A case change's target or link can select one restored ID with an
  optional type check. `restoredCaseKey` recognizes a single ID test and
  a fixed type in the same predicate or separate predicates, preserving
  both operands and their order. A name or other property can match
  several cases. It never identifies a single restored record on its own.
- When a calculation reads a submitted case change, derive the answer from
  its placement. A worker name or fixed text property can read the original
  answer directly. If another change creates a trimmed answer for the same
  question, the worker change can read that sibling too. Resolve the shared
  form once before classifying either value.
- A whole Save to Case property calculation can use the form's numeric
  conversion on its own answers. `caseWriteNumberText.ts` recognizes only
  direct answers typed as whole numbers, decimals or text, numeric literals,
  unary minus, the five form arithmetic operators and one-argument `number()`.
  A calculation that uses a Text answer or an explicit conversion takes
  Core's form rules in that slot, including the normal single-answer check
  through every nested call. Its number is submitted as text and follows
  ordinary assignment to the destination, including a declared single-choice
  property. Fixed text columns keep their own trim and length checks. Plain
  numeric arithmetic keeps its numeric writer type. A guard, case ID, record
  query or branch of a different expression gets no extra calls or coercions.
  A direct answer can retain a relative path from its own case bind,
  including within a repeat. Inside a record predicate a relative path
  starts at the candidate. The checker and reader both use
  `ExpressionContext.inRecordPredicate` for the implicit predicate around
  a case or link ID and for explicit record queries. The checker also
  marks the operands a related property moves into a generated predicate
  (`operandInRelationPredicate`). The property still names the starting
  case in the authored expression, so the checker keeps its case type and
  reports the relative answer at its original path. Sibling conditions
  and the two comparisons of a range keep independent scopes. The innermost
  step determines the context, even when a form step and a record query
  nest. A retained ID calculated directly has no such predicate.
- Record slots keep condition and value positions as a rule: a value where a
  condition belongs, or a condition where a value belongs, is `record-position`
  (reasons `condition-expected` and `value-expected`). Form logic takes Core's
  coercions instead. One read stands as a condition: a single node CommCare
  holds as a yes or no (`ruleSets.ts::recordPositionVerdict`, read from the
  node's settled `held` class, `typeChecker.ts::holdsOneYesNo`), such as a
  Hidden Value a condition calculates, which Core holds as `BooleanData`
  whatever its bind (`Recalculate.wrapData`). Any other read stays refused,
  since Core reads text as true wherever it is not empty, a stored `0`
  included. The Postgres compiler decides such a read's truth from its bound
  answer and what CommCare holds it as (`compilePredicate.ts::compileBareRead`).
- Two comparisons of types `typesCompatible` keeps apart can be authored under
  `=`, `!=` and `in`, because every runtime answers them as their author means
  (`ruleSets.ts::coercedEquality`, over `XPathEqExpr.testEquality`): a whole
  number against a text literal spelling a whole number as CommCare writes one
  (`canonicalIntegerText`: no sign but a minus, no leading zero, inside `int`),
  which compares the two numbers; and a text or single choice value against a
  number literal, the text read as Core's `toNumeric` reads it. `'01'`,
  `'1.0'`, a decimal against text, a list of choices, an ordering, and either
  shape in a condition CommCare HQ's search reads (`incompatible-values`
  reason `search-coercion`) stay refused. Postgres lowers both in
  `compilePredicate.ts::compileEquality`, held to Core by
  `proof/native/core/NumericCoercionRuntimeTest.java` over one checked-in
  control.
- In a Save to Case expression read from HQ, a number tested against Text,
  choices or a date also keeps Core's own equality or ordering
  (`submissionKeepsCoreComparison`). The original operator carries
  `heldCoreComparison` wherever ordinary record equality would refuse it.
  For example, a Whole Number answer of 1 matches both `'1'` and `'01'`.
  A Text answer of 01 matches the number but differs from the text `'1'`.
  Multiple choices form a single space-separated string, so 01 alone equals
  the number 1 and 01 2 does not. A Date contributes its local day number.
  Folding to a switch, membership or range would lose those individual
  comparisons. Time-of-day and blank orderings stay refused.
- Strings are excluded from `ORDERED_TYPES`: locale-dependent string ordering is
  rarely meaningful for a case-list filter, so `gt`/`lt` refuse text, except in
  the imported comparisons above, a worker search slot
  (`ruleSets.ts::ordersSearchText`) and in a condition
  CommCare HQ's search orders by its index (`searchIndexedComparison.ts`). An
  operand of an ordering every value of which is `null` (the literal, or a
  `coalesce` of it) is `ordered-values` reason `blank`: a device reads it
  as no number and answers no for every case, and CommCare HQ's search refuses
  to order by it (a blank branch of an `if` stays admitted).
- A time of day is excluded too, and `time-ordering` is one rule for both rule
  sets, ahead of the ordered-types test; a date and a date and time keep their
  order.
- Property references inside a relational `where` resolve against the
  surrounding `via`'s destination scope, not the originating one.
- Lookup-aware callers supply a rows-free lookup index. A `table-lookup` checks
  its nested predicate under one table scope; `table-column` is legal only for
  that exact table. A field's lookup row filter is one explicit table-row scope:
  columns of that table, literals, worker and session values, and eligible
  earlier form fields. Case properties, Search inputs, later answers, and
  answers in a child or sibling repeat are absent from the context and so
  invalid.
- The checker is the gate every emitter trusts. Emitter code that reaches a
  state the checker should have refused throws; it never falls back to a
  default.

## Exact calendar-day search

A simple `date` search input in exact mode means the whole selected calendar
day, never string equality. CSQL and Preview/Postgres derive the same half-open
predicate through `dateSearch.ts::exactDateSearchPredicate`: a date property
uses `[date(day), date-add(date(day), 1 day))`; a date-and-time property uses
`[datetime(day), datetime-add(datetime(day), 1 day))`, a UTC day. This applies
to `date_opened` and `last_modified` as well, so standard and custom date-and-time
properties behave alike. For a related property both bounds live inside ONE
`exists(via, where: lower AND upper)`, so one related row satisfies both.

A `date-range` prompt is one indivisible `__range__<start>__<end>` value in
CommCare, so Preview keeps a partial picker state only as a draft and runs
nothing until both valid, ordered bounds exist. A date property keeps inclusive
`[start, end]` comparisons; a date-and-time property uses the UTC half-open
interval `[datetime(start), datetime-add(datetime(end), 1 day))`.
`dateSearch.ts::dateRangeSearchPredicate` owns that lowering beside exact-day
search.

## Relation-read target contracts

`normalizeRelationEvaluationScopes` is the shared semantic boundary before every
record target. A scalar condition leaf whose non-self properties all share
relation `R` becomes `exists(R, where: <the leaf rebased to self>)`, so its
property reads refer to the same related row; separate boolean leaves quantify
independently. Generic `between(prop(via), lower, upper)` becomes two
independent bound comparisons; a caller that needs one row to satisfy both
bounds writes `exists(via, where: between(prop(self), …))`, which the exact-day
and date-range helpers build. The normalizer fails closed when one scalar leaf
mixes self and related properties, combines two relation scopes, or combines an
outer related read with an anchor-sensitive nested quantifier; the module
validator surfaces the repair before an emitter reaches the exception.

On a device, `exists` and `missing` never compare two node-sets: Core does not
implement XPath general node-set equality, and nested `current()` still points
at the listed case. The emitter uses guarded immediate-scope membership
(`lib/commcare/xpath/wire/rowScope.ts::immediateRelationPresence`:
`count(index/<relationship>) > 0 and selected(join(' ', <candidate ids>),
index/<relationship>)`) at every level; the guard is required because Core
treats `selected('', '')` as true. CSQL then runs
`normalizeRelationReads.ts::normalizeRelationPropertyReads` only as a grammar
adapter. Postgres consumes the same normalized tree and rejects any non-self
property read that survives normalization; it never invents `LIMIT 1`,
pairwise node-set, or cross-product semantics.

## JSON Schema generator

`jsonSchema.ts::caseTypeToJsonSchema` feeds the case store's write-time AJV
validator. Properties without a declared `data_type` default to
`{ type: "string" }`. `int` is bounded to int4's signed 32-bit range so AJV's
acceptance set matches the Postgres `::integer` cast. `int`, `decimal`, `date`,
`time`, `datetime` and `geopoint` also accept `""`, the present empty leaf a
submission writes, which HQ's search index holds apart from an absent
property; `decimal` also accepts a submitted decimal's text
(`SUBMITTED_DECIMAL_FORMAT`). Select values validate as
plain strings, never an option enum: the write path validates the merged row,
so an enum would turn every option edit into a row poisoner.

## Named tool-schema definitions

The union and its reused members carry registered ids (`z.globalRegistry.add`,
end of `types.ts`), so a `z.toJSONSchema` caller extracts each once into
`definitions` under a stable name and `$ref`s it at every use site. The ids
`Predicate` and `ValueExpression` name `conditionSchema` and `valueSchema`;
`formLogicSchema` is unregistered. The authoring projection
(`lib/agent/authoring/schema.ts::authoringJsonSchema`) substitutes each family
position with its authored string schema and keeps the family's id, so a served
tool schema names `Predicate` and `ValueExpression` definitions while their
canonical structure never reaches it.
Register via `globalRegistry.add` (attaches in place), never `.meta()`.

## Two simplification layers, opposite contracts

Construction-time reduction (`reduction.ts`: `reduceAnd` / `reduceOr` /
`reduceNot`) is scoped to empty, single-clause and double-negation lists;
multi-clause lists stay as written, because a multi-clause `and` holding
`match-all` is a meaningful editing state. Emission-time simplification
(`simplify.ts::simplifyForEmission`) drops every boolean identity at every
depth, recursing through every nested condition position (`count.where`,
`if.cond`, every `where`). Search has one exception. When the device
chooses between clauses, keep its `if` test intact. It may short-circuit
before a read whose source is unavailable. Simplify HQ's logical clauses
and both branches as usual. Never call it from the construction or doc layer.

`effectiveFilterForEmission` simplifies a `caseListConfig.filter` and folds an
all-true result to `undefined`; it is the single home of "match-all means no
filter", so "does this filter narrow anything?" and "what do we emit?" never
disagree. `displayConditionForEmission` does not simplify: a display condition
is held as written, absent only when it is absent or its root is `match-all`.
A condition that is `match-none`, or an `and` whose first clause is, would print
the hidden flag's spelling, so the validator refuses it
(`displayConditionStartsWithNever`).

## Wire-emission boundary

Every target consumes this one union from outside the package:
`lib/commcare/xpath/wire`'s `toWire` (XForm, Vellum shadow, suite, HQ JSON and
Preview modes), CSQL (`lib/commcare/csql`), and Postgres via
`lib/case-store/sql`. Each first takes the same relation-scope normalization,
then applies only its own grammar and runtime restrictions.

## Barrel

`index.ts` re-exports each public module wholesale via `export *`, so a new
helper needs no parallel barrel edit. No shim remains at the old `predicate/` or
`xpath/` paths.
