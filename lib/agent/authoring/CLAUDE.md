# Agent authoring

The authoring boundary accepts the content an author wants to write. The canonical
document still stores typed expressions, protected prose, and stable identities.
Do not expose those storage structures merely because the reducer accepts them.

The SA editor, build architect, and shared MCP tools use this boundary. They
validate authored shapes and prepare input inside the authorized, serialized
workspace invocation. Private builds look up durable request receipts before
preparing new work, so recovery returns the original result and identities.
Canonical schemas and the existing commit gate remain authoritative.

`readableSchema.ts` simplifies the root-local definitions emitted by the Zod
projection: small values stay beside their arguments, while substantial reused
structures remain shared. It visits schema positions only, preserving literal
data and admission constraints. The same projection serves MCP and both editors.
The editor, architect and peer mount hosted OpenAI tool search. Journey start,
continuation and evidence reads are a stable eager subset; other shared definitions are deferred. MCP
publishes the same authored schemas; its client owns discovery. Detailed reference
material lives in `reference.ts`, available through `getAuthoringGuide`. The prompt
sets purpose, collaboration, and app-quality judgment without describing storage.
MCP fetches that stable guidance by mode. `appOverview.ts` supplies current app
orientation separately, shared by editor turns, retries, and MCP `get_app`.
Detailed questions and configuration belong to scoped reads. The plugin only
bootstraps current server guidance; it does not keep another authoring manual.

Platform sentences in the guide are generated from `lib/domain/platforms.ts`,
so a change to a platform note or remedy changes the guide and moves
`MODEL_CONTEXT_VERSION`. The overview's `platforms` and `notOffered` come from
the same table.

The guide says one thing about an app brought in from CommCare HQ: it is an
ordinary app. It gives no instruction to bring one in.

Workflow guidance distinguishes record persistence, standalone report collection,
and retrieval at the configured CommCare destination. Preview submission receipts
do not establish an answer-document archive or reporting permissions. Retained
worker-session checks distinguish entry snapshots from current-store reads;
their Postgres observations cannot establish native held-form or offline conflict
behavior. Operation
conditions read current Preview records but retain submitted form-answer bindings;
skipped effects need an understandable outcome on the worker's next task.
Native conditions and values can retain an initialized form's record view across
another submission to the same local store; they do not compare-and-set current
records. `operationSemantics.ts` derives one non-gating projection for operation
add/update results and form/operation reads. It distinguishes record identities,
condition/value reads, writes and same-record/possible-alias overlaps. It follows
canonical form-answer dependencies with cycle guards and follows typed query
reads while retaining uncertain record identities as possible aliases. It never
parses text, rejects an operation or promises concurrency
protection. The existing plugin bootstraps this server-owned reference only.
Clock guidance preserves typed capture and a separately saved recorded-time
display with its numeric offset. It does not promise viewer-local conversion or
absolute chronology from the device runtime's stored timestamp parsing.
Expression guidance distinguishes skipping a write from clearing a saved numeric
value with a typed blank form answer; text blanks and numeric coercion are not
substitutes. In the complete calculation for a Text property, `numeric(value)`
retains Core's native conversion of an answer. Its result can be blank even
when the operation runs. This uses the existing operation and field model.

The record dialect reads a wildcard as the sole operand of `count(*)`.
The checker admits this child count on an ordinary case list. It does
not authorize an unnamed scalar property or a case selection by wildcard.

Write results report completed operations with `ok: true`, created identities,
and any consequential side effects. Confirmation and rejection remain explicit.
`ok` does not distinguish a canonical save from private staging, or a change from
an already satisfied request. `summary` belongs to transcript presentation: SDK
`toModelOutput` omits it on live steps and resumed history; MCP and the architect
project it out as well. Read payloads retain their data keys. Saved values set
aside by a committed migration travel separately as `dataReview`, including when
a later reporting step fails. Automation writes return setup requirements;
`getAutomations` supplies one full guide on request.

`schema.ts` projects explicit canonical content families to authored values. It
follows Zod's preserved refinement lineage, emits reusable definitions once, and
it never identifies content by a property named `parts` or `label`.
`authoringJsonSchema` substitutes each family position with that family's
authored string schema before Zod walks the input schema, so the served bytes
depend only on the authored surface. A form link's datum name is the `datum`
family, whose authored schema is a string: the model writes the target's datum
id, and the decoder resolves it to the target entry's selected case
(`formPreparation.ts`). The schema walker binds values before the full
canonical schema runs its refinements. Null and omission keep their existing
meaning. Localized values need the current translation unit's `valueKind` to
choose plain text or reference-bearing prose; do not guess from the string.

`identitySchema.ts` uses the shared identity-family classification to project
scalar references and walk their finite request values, including recursive
location trees and property-keyed records. Creation slots retain optional IDs;
anonymous items, media, and data rows retain exact IDs. `identityBindings.ts`
resolves named resources in the invocation's document and authorized catalogs.
Owners bind before their children, and complete additions bind before content
decoding. Unknown or ambiguous names refuse before mutation. Explicit IDs retain
the owning tool's missing-item and no-op behavior. A name is never a stored alias.

`lib/domain/expressionFunctions.ts` owns form and record-expression signatures.
Both parsers validate arity from that catalog; `getAuthoringGuide` reads it for
function lookup. Record-expression refusals identify form-only or unknown functions
before interpreting their arguments as literal constructors; the same catalog
owns that distinction. Genuine literal-only arguments keep their own refusal.
Shared operations keep their semantics across contexts. The
expressions guide explains reference scope once; form guidance covers wording
and question behavior separately.

`queryExpressions.ts` uses the existing Lezer grammar to produce the shared
`Expression` union. It never evaluates code. Ordinary `div` stores real division;
`quotient()` stores a distinct integer-division operation and rejects decimal operands.
`-x` on a non-literal stores `negate`; a literal opposite a static-choice answer
stores a `choice`.
For `selected-any` and `selected-all`, a record property stays a bare reference
and a multi-select answer is a field expression. Fixed values that name inline
choices bind to their UUIDs only when the choices print back as the exact text,
including spaces. That includes compatible `text` and `multi_select` literals
and the fixed Boolean values CommCare reads as the text `true` and `false`.
Incompatible annotations remain visible to the checker. A numeric literal
needs quotes to serve as a choice on the device, even in a branch with a
text annotation. A single-choice answer keeps its own question reference.
Server Search still needs a property on the left, including
for `search-selected-all`.
Explicit numeric types and literal punctuation survive printing and editing.
For a calculated case column, `authoringValueScope` identifies the ordinary
and Search result formulas. Each can return a comparison, including through
the result branches of `if`, `switch` or `coalesce`. The parser and printer
follow these branches and the values printed by `concat` and `string` at
any depth within the displayed result. In those positions
`true()` and `false()` remain literal values. The printer spells constant
conditions `all()` and `any()` so a read sent back as an edit preserves both
trees. Guards, other operands and separate sort formulas keep their own grammar.

Form logic uses `parseFormExpression` through the actual `ExpressionSlotRef`.
The slot supplies its evaluation node, expected type and available values.
`formPreparation.ts` builds one call-local declaration view before parsing any
expression: final field and option identities, parents and sibling order, repeat
modes, Connect IDs, form-link members and the hidden record-name field. Catalog
defaults join the same identity allocation pass. Pending expressions are read
through a memoized parser; preparation never constructs a temporary invalid
document or commits a half-built expression. The record-name identity travels in
the invocation context so execution consumes that same identity.

Form reads print from the actual stored slot and its current names. Relative
references retain their target identity, and their text follows the current
topology. Safe, structurally unchanged occurrences can retain an existing choice
or text-unit identity during a simultaneous rename; new source binds against the
complete proposed declarations. Unknown paths, functions and instance shapes
refuse with source spans before mutation. No opaque executable text is stored.

The record printer and parser preserve `count(#search/phone)` as a numeric
operand in a comparison or a test nested under a logical operator or `if`.
The slot checker decides where it can stand. A Search requirement or check
needs a boolean result at the root.

`search-answers()` selects the fields of the current Search. A filter
on those fields can read `search-answer-name()` and `choice-value()`.
Keep a saved wildcard, legacy alias or earlier query distinct. For example,
`search-answers('earlier', 'Households')` binds the menu identity, just
as `#search/households/village` binds an earlier answer. The printer can
also show an unavailable source retained inside a disabled rule. Its
second argument is the prior inline name or an empty string for a
standalone Search. The checker requires a new source before enabling it.
Android drops earlier answers. A choice, requirement, request or check on
a field with a starting answer that uses them needs Web Apps. A field that
always starts blank runs its check only on Web Apps.

`AuthoringScope` holds one call's names and types. Fields and Search answers are
local to their form or module; lookup columns are local to their table. Data
definitions and location names must come from the authorized invocation.
`fieldNames.ts` applies the same field lookup to expressions, wording, tool
targets and anchors: exact identity, then exact path, then a unique short name.
Rename aliases for one UUID are one candidate. An existing root path keeps its
meaning when another group contains a field with that name. Qualified paths
never fall back to their last segment, and ambiguous short names reject.
XPath `/data/...` paths use exact resolution only. The parser's separate
`#form` resolver supplies authoring shorthand without reinterpreting XPath paths.
Related-record names bind in the destination scope, while a canonical property
with `via` stores the originating case type. Nested `where` clauses change both
parse and print scope. The existing type checker owns relation traversal and
numeric inference; do not duplicate those rules here.
The effective catalog includes read-only `case_id`: a relationship identity read
can target an existing parent directly without adding an authored ID property.
Form reads expose the selected and reachable ancestor types with their typed
form-reference spellings through `formRecordContext.ts`, using the domain load
and reachability rules. Read sources are distinct from write destinations.
Its wire attribute and Postgres scalar projection already belong to the shared
property readers; ordinary field and operation writes remain forbidden.

Print a name only when it resolves back to the same identity; an ambiguous label
falls back to its scoped stable address. Existing identities take precedence
over a coincidentally identical display label. External worker values print as
`external-user(...)`, keeping them distinct from authored worker properties even
when a predicate may legally contain both names. Canonical prose admission
already rejects that collision for prose references.
In record expressions, `user(...)` and `#user/...` require a declared worker property. Built-in identity
uses `session(...)`; `external-user(...)` reads only a key CommCare itself
gives every worker (`BUILT_IN_USER_PROPERTY_SLUGS`). The checker refuses an
`external-user` read of any other key (`undeclared-worker-field`): a project
space defines a custom field only where a person defined it, a phone stops on
a read of a field its project space lacks, and the setup list a publish shows
names only the worker information the app declares, so custom data is declared
first. An
`external-user` read of a declared slug is refused too
(`worker-property-read-by-name`): declared information is read by `user(...)`,
its identity, which a rename keeps.
Forms instead read built-in identity from the worker record through
`#user/hq_user_id`, `#user/username` and `#user/case_name`. `workerIdentity.ts`
projects these supported readings through the expressions guide and `getUsers`;
its runtime check executes the returned expressions in both scopes.
The same worker-information read exposes primary place, all assigned places and
the primary case-sharing group in form and record scopes. Preview projects them
from actual or disposable persona assignments; HQ supplies the corresponding
worker case and session facts. A worker assigned nowhere reads them blank in
a form (the worker's record always holds them), but holds no such key in the
session, so a record expression that reads one stops its screen on a phone,
and a case owner that reads one stops the form as it opens; Preview stops at
each of those places (`lib/preview/CLAUDE.md`).
Location IDs
are not new authored worker properties or a substitute for case-flow settings.
An unknown property must never silently become an external metadata dependency.

`messages.ts` gives automation messages the same literal escaping as form text.
The record catalog binds case, parent, and host references. The canonical
automation validator still owns allowed properties, shadowing, and message limits.
Literal opening braces are escaped individually, including a single brace next
to a reference; otherwise text and an insertion can merge into a new delimiter.

The local evaluator uses production prompts and tools, with effects restricted
to its disposable app. The comparison of the earlier native and JavaScript
prototypes lives in `docs/research/agent-authoring-pilot-2026-09-12.md`; Git
history preserves their implementations.

Resolve all names for one operation against its complete scope before preparing
mutations. Creation allocates identities before binding expressions. A field or
Search-answer rename resolves both its original and proposed paths during that
operation; ambiguous paths reject. Other resources resolve against the current
catalog, including before a batch renames a data column. No name becomes a
stored alias. `#case/property` requires a
known selected case type and stores the actual type. When a name falls
outside the hashtag alphabet, `record-property('first.name', 'patient', 'form')`
keeps a read of the form's selected case distinct from
`property('patient', 'first.name')` on a record row. The third argument
must be the literal `'form'`. Wording puts such a read in a calculated
insertion. Unbound bare names reject
rather than becoming opaque text that renames cannot maintain.

A Search check can filter a worker's restored records and can also
filter the property it reads from each record. Row filters belong inside
`cases`, `device-records` or `device-record-at`. Property filters follow
the second argument of `row-value` in order. In a Search requirement or
check, each filter needs a condition or a numeric position. A check can
compare `choice-value() = '17'` or `stored-property('ward') = 'east'`.
HQ rewrites relative paths in requirements, so those reads are available
only in checks. Keep this extension local to restored cases.
Table and Search result projections take only the rows and their value.
Within a property filter `choice-value()` reads the value. A
`stored-property` or `record-attribute` reads from the owning case and
keeps `parentRow`. Within a link filter `record-attribute('case_type')`
and `record-attribute('relationship')` read the link's metadata. Nested
case queries have their own row scope. Keep an untyped standard property
as `record-property('case_name')` when no case type owns the reference.

When a filter can be a condition or a position, read each syntax node
once per interpretation and binding scope. Trying a choice as a value
after a condition failed must reuse the guard and preserve the error
on the part that failed. A nested row starts its own scope.

In a record condition, `matches-pattern` prints a written pattern containing
both kinds of quote as `literal(concat(...))`. A bare `concat(...)` remains
a calculated pattern even when all its pieces are fixed.

Wording is Markdown. Answer interpolation is parsed at this boundary and printed
back to the same authoring representation. Literal braces and backslashes must
round-trip. A `{{= formula}}` insertion ends at the first `}}` outside a quoted string. Wording takes `{{= formula}}` for a calculated value, parsed in the text's prose slot (`proseSlots.ts`). Expressions are authored in two grammars, one per slot family: form
logic (fields, Connect, form links) in CommCare's form XPath, and record
expressions (filters, calculated columns, search, case operations, display
conditions) in the record dialect. Each holds the round-trip law under the
slot's scope: parsing a print gives back the stored tree, and printing a parse
is canonical, so a read sent back as an edit stores the same tree. A form-logic
re-parse of an edited slot takes its stored tree as its binding hint. Instance
and current()-rooted paths bind to typed identities in their actual slot.
The record parser also uses the saved expression at the addressed slot.
An unchanged comparison that came from a bare device test keeps its
`heldCoreComparison` flag. The operator and both resolved operands must
match, and each saved occurrence can supply the flag only once. A new test
or a test copied into another slot uses Nova's comparison of moments.
Connect expressions resolve from their generated evaluation node through the same form graph as field expressions.
`list(<value>, …)` is `value-list`: several values a case value is compared
with by `=` or `!=`. The parser adds no rule about where one stands: the
checker admits the arm only in a slot CommCare's server search alone reads,
and CSQL representability refuses it anywhere but opposite `=` or `!=`.
`recordRoundTrip.ts::recordDialectRoundTrip` is the dialect's own law as a
function, which the reader of CommCare HQ's apps is handed so it holds no
record tree this dialect cannot print and read back.
Search also accepts `search-terms()` for the native empty or typed set and
`search-value(<value>)` for one decoded value. `search-json('<value>')` keeps an
integer or floating-point spelling, or an object term, as the Search index
receives it. For example, `search-terms(search-json('1'), search-json('1.0'))`
matches both stored spellings. A blank scalar can match an absent property.
An empty text member of a set matches a stored empty term.

`search-template(<text>, <answer>, <text>, …)` keeps substitutions at their
written positions in the JSON that Search decodes. Use literal pieces around
the calculated values. An interval supplied by an expression can be the third
argument of `date-add` in a server Search condition. The interval must yield
one of `seconds`, `minutes`, `hours`, `days`, `weeks`, `months`, or `years`.
`ancestor-id(ancestor('parent'), <value>)` tests the linked ID on the case.
The value can be one ID or a native list of IDs. An ordinary related-case
condition reads the case at the other end of the link.

Preparation runs inside the authorized workspace invocation. Agent and MCP workspaces retain incomplete construction privately; saving
passes the full canonical gate. Builder edits retain their immediate canonical
commit boundary. Authorization, reference
validation, atomic writes, and concurrency remain with those owners. Do not catch a commit conflict as a preparation error or rebind an already
prepared operation after a peer edit. The pilot's call deduplication lasts only
for its process; production must use the durable call ledger.

Tool bodies return canonical values. `output.ts` is the only place a read
becomes authored content, through one projector per registered read tool: the
table is exhaustive over the registry's read tools, so a new read must state its
projection, and each walked value is typed against its canonical schema, so a
slot that was already authored fails `tsc`. Never print a value inside a tool
body or a snapshot helper; two owners of one projection is how a valid form
became unreadable. Menu icons are content families like prose and expressions:
the document stores `nova-icon:<slug>` or an asset id, authors read and write
the slug, and the slot's module or form catalog still decides admission.

`sharedToolCall.ts` is the one call body (bind input, execute, project a read)
that the editor, the architect and MCP all run. Its halves fail differently.
`AuthoringInputError` means the caller can correct the input. Stored content is
already admitted, so anything thrown while printing it is Nova's defect:
`projectAuthoringReadInContext` records it once at `error` and throws
`ReadProjectionError`, which MCP reports as `internal` and the model-facing
surfaces report truthfully without inviting a retry. On the canonical side a
tagged union is read by its discriminator, never by re-running every variant's
refinements.

Read results use the same authored content shapes accepted by edits. A part of a case change that `updateCaseOperation`'s input has no place for (a fact the change keeps, most from CommCare HQ, that an edit leaves as it is) is moved out of the change into its `readOnly`, keyed by path; `readOnlyOperationPaths` (`tools/case-operations/shared.ts`) derives the paths from the input schemas themselves, so the change a read gives is one an edit can send back after its address and read-only keys are dropped.
`getCaseProperty` reads one exact catalog definition. `updateCaseProperty`
merges an explicit patch into that definition under the workspace gate; null
clears optional settings and omission preserves them. Type conversion remains
with `editField`, and identity changes remain with `renameCaseProperties`.
Catalog edits do not rewrite existing form content. `setCaseTypeParent` edits ancestry through `setCaseTypeMeta`; saved case links remain unchanged. Module `parentCaseModuleUuid` independently chooses the parent-selection route. Form and operation reads list this form's own case as its first case operation, with each operation's placement (`casePlacementWords.ts`), so no read can be mistaken for a form with no record effects.

Preserve existing child identities when replacing content. A read/edit cycle must not
silently drop media, validation messages, navigation, or option identities.
Production option edits preserve identity and attached media by retained identity
or unique value. Field reads expose the editable validation, repeat, and choice
shapes; option media remains a separate read-only fact. Translation source proofs
are opaque SHA-256 transport tokens, resolved against the current canonical proof
before the original concurrency checks. Translation review takes one revision
over the exact language, unit, current source and stored entry. Preparation
recovers the canonical review arguments within the same invocation; the model
does not echo the translated value. No second proof is persisted.

The local evaluator captures credential-free request bodies in a private folder,
limits model steps and requests, records conservative spend, and soft-deletes its
owned disposable app in `finally`. Scenario rows belong only to those apps.
The evaluator exclusively locks the shared ledger before reading it and writes
reservations atomically before requests. Missing or invalid usage retains the
reservation. A crashed process leaves its lock for inspection; do not remove it
until confirming the owner stopped and accounting for pending requests.
The shared form evaluator uses the production Preview engine. It reads authorized
worker records by default; an explicit scenario replaces that population with
supplied test records, admitted through the same derived property schemas. It
does not combine test records with stored rows or save them. Lookup data stays
authorized and real. Results identify scenario evaluation and project ordinary
case values; they do not prove storage, additional case operations or device behavior.

For a form that reads Search answers without Results, a standalone check
opens the query manager once. On Android, `searchAnswers` edits that manager.
An omitted prompt retains its starting answer, including a blank that
`count(#search/district)` counts. Supplying an empty string clears that
prompt, including a hidden prompt. A range edit replaces both endpoints.
Changed dropdowns and checkboxes refresh choices in edit order. Text and
date-range edits update only their answers, as on the Android screen.
On Web Apps, supplied answers describe the posted widgets and the search
supplies hidden values. Without supplied answers the form reads the opening.

The fields guide describes live counts: increases add rows; decreases retain
created rows, answers, and case operations; a count is a whole number. A query
repeat's rows are set when the form opens or follow the query, by its
placement, which a publish keeps. Section rows are inserted on first entry
in Preview and disposable journeys; returning to a page retains those rows and
answers.
Journey observations expose available sections and refuse answers on another
page. Forward navigation validates intervening pages. A standalone form check
visits supplied answers in order, then remaining pages, and does not establish
that navigation validation passed. Unsectioned Preview still presents the whole
form together; this is not a claim of native question-by-question timing parity.
A direct child hidden field can read its
query-bound row identity with `current()/../@id` and expose a named form
reference for operations. A property lookup inside a predicate uses
`current()` to retain the originating row context; `#case` retains its selected-record
meaning. The authoring-to-evaluator check exercises that expression through the
shared tool grammar and production form worker.

Journey continuations bind action names lazily inside the authorized test lock,
against its pinned document/current screen, so ordered navigation can establish
scope for a later section alias. Their public action schemas therefore retain
plain authored references instead of generic UUID prebinding. Whole-call
request digests cover authored inputs before resolution; retries return the
original list receipt. Evidence paging/inspection is the same contract on SA,
MCP and Builder; it never drops an oversized persisted observation.

Work IDs use one UUID grammar in lifecycle tools, generated shared schemas and
the session service. Malformed values refuse as authoring input before database
access. Valid IDs still pass the authority gate and reveal no inaccessible work.
App, Project, thread and request IDs remain opaque text.

Execution policy reads only authorized candidate revision and pending-count metadata.
It does not build an app overview, rehydrate a document, or run diagnostics. The
executing workspace still opens under its existing authority and revision locks;
explicit work inspection retains the full diagnostics response.

Captured-file writes use `capture-link(#form/photo)` in record authoring as
well as form text. The shared read projection prints that same spelling;
parsing preserves the question identity, while the slot checker restricts it
to the whole value of a case write from a capture question.
