# lib/commcare/xpath

This directory owns Nova's form-expression parser and CommCare's resolved XPath
emission boundary. Authors enter XPath, but documents store the domain
`Expression` union. Parsing infrastructure can be read by the editor and
validator; emitted wire shapes remain behind `lib/commcare`.

## Parsing and identity

`grammar.lezer.grammar` defines the syntax. `parser.ts` and `parser.terms.ts` are
committed generated files; regenerate them with `scripts/build-xpath-parser.ts`.
`hashtagGuard.ts` keeps a hashtag contiguous and stays aligned with the domain
hashtag matchers through the divergence corpus. `coreNameTokens.ts` reads each
QName from the pinned Core lexer’s UTF-16 name alphabet. Web Apps uses the
build JVM’s table. Apps that run on Android also need the alphabet supported
from Android API 23. `proof/android/lookup_names/probe.py` records the complete
range tables from Core on the JVM and on ART and checks the product tables.
To regenerate a table, use the probe’s `.ranges` output for JDK 17 or API 23
and format it with Biome. The reader can parse stored XML names for a precise
refusal, but only a runtime parse is eligible to supply a saved expression.

`formSyntax.ts` converts the Lezer tree into a finite syntax tree. It retains
source spans for diagnostics, never as saved executable text. `expressionAst.ts`
then binds every operator and reference into `Expression`, or returns bounded
issues. Blank source returns no expression. There is no raw-text fallback,
unknown call, arbitrary path or unresolved name in a successful result.

Every parse receives a `FormParseScope` with the real `ExpressionSlotRef` and an
authoritative rows-free lookup catalog. `formScopeContext` derives the slot's
expected value and evaluation node. An optional complete `FormStructure` supplies
pending declarations during atomic authoring; it is not a partial document.
`formPathBinding.ts` resolves relative paths, `current()`, secondary instances
and logical field paths through the same finite form graph. Predicate context
moves to the addressed node while `current()` retains the source carrier.

A Save to Case expression has a case row in scope for record properties.
When the reader supplies its physical bind node, a path starting with a
parent step climbs from that node (`Triggerable.apply`, `XPathPathExpr.eval`,
`TreeReference.anchor`). A sibling write such as `../outcome` keeps the
operation UUID, property and relative spelling. A predicate supplies its
own context, including when the reader has extracted an ID calculation
from a case selector. Only `current()` returns to the original bind there.
An independently saved formula on a generated case check starts below
the named graph. `formBindCoordinate` supplies the named ancestor and the
remaining steps to the bind. A read must climb those steps before it can
select an answer or a case value. The check itself gains no readable identity.

Every surface parses through `parseFormExpression`: the builder through
`lib/doc/expressionText.ts::parseFormExpressionForSlot`, and the SA and MCP
through `::parseAuthoredFormExpression`, whose `authoring` scope adds short
`#form` names (`resolveFormShortName`) and binds `#case` to the selected record
type (`selectedCaseType`). A record type is `#<type>/<property>` or
`#record/<type>/<property>` (`lib/domain/hashtagSegments.ts`). An edit of an
existing slot passes that slot's stored tree as `current`. An absolute path names a field of the form; the root alone,
`/data`, binds to the form's root node (`form-root`, absolute spelling), which
the checker types as a container and the printer and emitter write back under
the form's own root name.

A stored choice value may contain both XPath delimiters. Its projection joins
quoted pieces with `concat`. Comparisons with a static select, membership tests
and select starting answers bind a constant concatenation to choice identities
only when the exact text names those choices. Other calculations keep their
operands.

A field, choice, worker property, text unit, lookup table or column is saved by
identity. A typed case read retains its case type and property. An unqualified
restored-case read across types keeps the exact property name. Selected-record
reads and query-row reads stay distinct. `referenceBindings.ts` also binds prose
insertions directly to the separate prose-reference union. No expression parser
is used to manufacture prose parts.

The domain printer projects current names and locations. A relative reference
retains its target identity across a move, so its parent steps are derived when
printed. During edits, only a structurally matching source occurrence can reuse
an existing identity hint, and that identity must remain available in the new
declarations. Grouping and whitespace are presentation, never storage.
`sourceProjection` is passed by the raw-snapshot lift, for its old physical
names, and by the reader of CommCare HQ's apps, which passes the names the
form's own source gave each node and prints through the same projection, so a
path binds to the node it names whatever Nova would call it; normal authoring
always uses the current declared structure.

For a choice calculation that reads wildcard children, the validator
asks the wire projection for children in their installed order. It
includes generated siblings, such as a question's validation count and
a query row's ID and index, even in a form that saves no cases. The
selection check follows the identity of each possible answer, or the
generated bind's held type for a child without an authored identity.
The device layout is built on demand.

A form can count the immediate children of restored cases. Bind the final
`*` in `count(instance('casedb')/casedb/case[@case_id = 'selected']/*)` and
the row step in `case[count(*) > 5]` as `choice-row-node` with
`detail: "children"`. Count consumes the selected nodes together. Each case
contributes its loaded properties and system children, including index and
attachment. Attributes stay separate. A bare child set has no scalar identity.

`FormParseScope.reading` (`FormReadingHooks`) is present only while reading an
app made in CommCare HQ. Without the hook the parser is as described here. With
it, the parser asks the hook's folds before it binds a node (the folds come
from `lib/commcare/reader/expressions/folds.ts`), admits only the
functions Core answers (`normalize-space`, `is-blank` and `capture-link` are
unknown there), refuses every hashtag (Core's lexer has none), resolves an
itext id through the form's own units and an instance id through the source the
form declares for it (`jr://fixture/user-groups` reads as `groups`), binds an
absolute path through the projection's node names, a model-iteration repeat's
`item` step included, where authoring binds it by the fields' ids, binds an
absolute read of a generated sibling the form reader set aside as that
sibling's calculate, keeps the `name` to `case_name` alias unless the hook
turns it off, binds `current()/…` in a slot with no form whose own row is a
case as that row's steps at any depth of its predicates, the case HQ writes
`current()` for in a case list and Core keeps as `current()` inside every
nested predicate, binds a Search answer read in a menu's own slot, and
binds a session value read in a menu's own slot to the case a menu above it
chose, among the datums the menu's case list entry holds, by its id or by its
id before HQ aligns a child entry with its root menu
(`formLinkProjection.ts::caseListStepDatumId`).

## Emission and capabilities

`wire/` turns a typed `Expression` and its actual slot-derived context into
`WireExpr`, then `serializeWire` returns target text and the exact instance
declarations it reads. Generated scaffolding uses `w` directly. All authored
form slots, including Connect and after-submit links, use this boundary; no
stored or branded authored string crosses an executable XML or HQ JSON slot.
`wire/CLAUDE.md` owns target modes, literals, shadow eligibility, declarations
and the guard on a value read of rows that may be empty.
`wire/instant.ts` is the date-and-time lowering (below).

`functionCapabilities.ts` records independently sourced runtime capabilities.
JavaRosa's executable XForm set is the authoring floor, and an admitted form
function also needs Preview execution support. CSQL is classified separately
for Search. `instance()` and `current()` initialize typed paths; `here()` belongs
to menu/detail runtime contexts. A function's signature lives in
`lib/domain/expressionFunctions.ts`; the parser does not maintain another list.

After-submit links run from the suite entry after the form closes. Their real
slot context excludes main-form answers and requires a nonempty datum value.
Session reads bind to the exact target selection member. A link's condition
and datum values read the session, `casedb`, lookup tables
(`instance('item-list:<tag>')/…`, stored by table and column UUID, so a rename
keeps the read), the flat location list, and, where the source entry passes
through a menu whose forms read the search, what the search found,
`results:inline` (`lib/domain/entryDatumSupplies.ts`, `searchResults`). A Project table tag resolves
through the authorized catalog into stable table and column identities;
printing and emission derive the instance ID from the source. In a form an
ordinary table uses its tag and a table sharing a runtime name uses
`item-list:<tag>`. The suite uses the qualified name for all tables. An HQ
form's own instance declaration binds its local ID to the fixture source. A
loading catalog cannot establish that a table is missing.

For a case query, `formSyntax.ts::caseRowIdentities` finds the row's guaranteed type and ID
equalities across grouped operands, conjunctions and successive predicates. The form binder
and HQ reader share this walk. An alternative or nested predicate cannot supply the outer
row's identity. The binder keeps each original test in place and asks the checker for the
row scope before binding the rest of the query. During one bind a nested case instance
path supplies its own row and can be shared between those two passes at that syntax site.
Relative steps and lookups that capture a candidate still bind against each actual row.
An ID projected through a named link belongs to the reached case, including when a
query repeat supplies it. The index itself belongs to the source. An unchanged ID
comparison in a saved formula can already bind its row to that source. The checker
retains this binding only when the projected index and its own row agree on the owner.
Grouping an ID or type once left its reference unqualified. An unchanged
binding keeps that absence too, including through an edit to another predicate.
Adding parentheses around an operand keeps the binding when the parsed
operators and operands still agree. Repeated arguments that stay in place
keep their own references through edits to a different argument. If a move
or deletion makes the match ambiguous, the binder takes no repeated hint.
All reads in that row must still agree with the resulting scope. An equality
against every child (`* = 'north'`) remains outside case choice filters.

`formPathBinding.ts` binds a search results read without the related-case
exclusion as a read that includes the related rows (`includeRelatedSearchRows`),
and refuses text naming `instance('results')` in a form (the remote search's
instance, gone by the time a form opens; `search-results-remote`) with its
sentence. The checker types a results row that excludes the related rows and names no
`@case_type` by the case type its Search supplies, and a row that includes
them by a `@case_type` or `@case_id` test in its predicates
(`typeChecker.ts::expressionRowScope`). In a
Results column a results path with no predicate reads the displayed row
(`currentSearchResultRow`) and `[true()]` spells the whole roster; the domain
printer and the wire emitter both write that `[true()]`. Wording reads, `jr:itext` of a question's text
or a written choice and `jr:choice-name` of a select's choice, bind to the
form's translation units and print the id `lib/commcare/xform/itextIds.ts`
gives the itext block.
A Search answer read, `instance('search-input:…')/input/field[@name = '…']`,
binds to a field of the form's menu's search, and, only under
`FormParseScope.reading`, in a menu's own slot (its case list filter, a Search
field's condition) to a field the slot's profile holds. The declaration
list owns the index for all those checks (`searchAnswerNames.ts`). A read
uses the first matching request name under that supplier. A print uses
the current name by identity and checks whether the answer is available
only for matching.

Native or lowered functions need proof against the pinned owning runtime before
admission. `normalize-space` and `is-blank` lower through the wire tree.
`is-blank` means missing or empty; zero, false and whitespace are values.
Emitted XPath is never rewritten after serialization. Never rewrite XPath with
regex.

## The instant lowering

An imported bare comparison with `heldCoreComparison` keeps the source
operator. The form binder retains this distinction when the comparison's
syntax survives an edit. The instant lowering applies to Nova comparisons
of moments, including those read back from the lowered wire.

`instant.ts::instantMicros` builds, for an operand printed `T`, the zone-free
parse of `T` into integer microseconds: days from the civil date (era
arithmetic) times 86,400, plus the clock, minus the written offset, then
microseconds plus the rounded fraction. It reads the spellings Nova's lookup
cells admit (`lib/lookup/coercion.ts::isLookupDatetime`): `T`, `t` or a space
between date and clock (read by position), `Z` or `z`, `±HH`, `±HHMM`,
`±HH:MM` or no offset (read as UTC), and any number of fraction digits,
rounded to the microsecond with Core's one-argument `round`,
`floor(x + 0.5)`. The tail after the seconds is translated `'Zz+-'` to
`'||||'`; the offset is the text after the first mark, guarded so that no mark
gives `''`, and its minutes are its last two characters when it is longer than
two. Blank text is NaN, so an ordering is false and `!=` true. No input
throws: Core's `substring-after` returns the whole string when the separator
is absent and `substr` returns `''` past the end. Every sub-term is built once
as a shared node, so the memoised print is linear in its bytes. A few
malformed shapes read as a defined number rather than NaN (out-of-range
fields such as `2026-13-45T99:99:99Z`, a bare trailing `+`, `-` or `.`,
`T-4:30:00Z`, `04:30:00e5Z`); none is a spelling Nova, HQ or a device writes,
and the `expression` native family holds each decode as a named constant. A typed
instant whose zone's offset is under an hour but not zero (only historic
offsets, such as Amsterdam before 1937) prints `%Z` as `Z:MM`, which the
parse reads as NaN; seconds in a historic local-mean-time offset are dropped
by Core's `%Z`, a sub-minute error before 1900.

`toWire` applies it to each date-and-time operand of an ordering, and of an
equality between a date and time and a date and time or a value of unknown
type, in every device target, choosing each
operand's instant text by `lib/domain/expression/instantOperand.ts`'s class of
it and folding a literal by `literalInstantMicros`, the checker's own
grammar, computed with the device's own double operations in the device's
order, so a fold equals the parse even past 2^53; it reads a four-digit
year, and an offset's two-digit hours and minutes however large, as Core
adds them to the clock. A literal branch of an `if`, `coalesce` or `switch`
prints as `literalInstantText`, the literal's own date, clock and offset, which
the parse reads back to the fold's microseconds for every four-digit year,
whatever year its UTC moment falls in. It never
applies inside CSQL text: CSQL comparisons print through the CSQL emitter, and
only a runtime segment reaches `toWire`. The tests' `instantParse.ts`
recognises the parse structurally, so they read the tree rather than its
text. The reader recognizes the lowering another way, by printing its
proposal and comparing syntax trees (`lib/commcare/reader/expressions/`).
`lib/commcare/CLAUDE.md`, "How a device compares dates and times",
holds the operand rows and the day rule.

The parser tests distinguish syntax, identity binding, exact context and strict
refusals. Property tests cover parse/print stability and totality over arbitrary
input. Wire tests inspect structure and declarations; pinned Core and HQ readers
establish executable and editor compatibility.
