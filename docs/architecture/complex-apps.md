# Complex app architecture

Nova builds complex CommCare apps through one canonical document shared by the
Builder, Solutions Architect, and MCP API. This reference records the implemented
behavior and binding wire facts. The code and nearest subtree `CLAUDE.md` own
implementation detail; [architecture contracts](contracts.md) define shared
product, delivery, and engineering invariants.

Re-verify CommCare claims against the local Dimagi sources before changing their
implementation. Citations use stable `file::function` names. The primary-source
memos in `docs/research/` remain evidence; this reference describes current Nova
behavior. Update it with behavior changes, and keep unimplemented work in an
active plan rather than presenting it here as shipped.

## What is built

Each section states what exists, why it takes the shape it does, and the
CommCare wire facts that bind future work — with a pointer to the subtree
`CLAUDE.md` that owns the implementation detail. Where a section and a subtree
doc both speak, the subtree doc and the code are the authority for how.

### Canonical authored identity

A form can have multiple opening records from one list, with a stable identity
for each choice. `formCaseSelections` materializes the derived menu choices
on first edit. A choice can come from a list, a worker record or worker
property, a table column, a named connection, or an earlier calculated
expression. Opening calculations and form expressions resolve these identities
at their actual position in the entry. The same selection UUID can survive a
display rename, move, publish and read-back. The listing menu remains the
owner of the screen a worker sees. Each destination can bind manual choices by their
target UUIDs. An ambiguous menu identity cannot bind two different choices.
The physical frame is checked after parent alignment and new-case and search
datum insertion. Core consumes each session name once, in order.
A case-mode automatic index names the earlier action by its original tag.
HQ rewrites only dependents in the earlier action’s `case_indices` when a
parent renames a choice. Nova refuses a connection left without its source.
The native Back operation skips a single automatically selected case when
the choice has no confirmation. Its list still honors its excluded owners.

A shared Advanced entry can replace the ordinary form’s primary opening
choice with a manual list or a calculated ID. The entry supplies the same
choice identity and tag to the shared questions and case updates. An automatic
load works on the case its ID reaches, even when that case has a different
type from the load’s saved type. Preview checks the signed opening and restore
scope, then preserves the received case type and applies the authored update
keys. HQ keeps a saved details menu on an automatic load even though selecting
the case does not use that menu. Nova carries that configuration through a
shared choice edit and resolves an existing menu by identity at publish.

A Nova UUID has exactly one spelling: lowercase, hyphenated, RFC version 1–8,
with the RFC variant (`lib/domain/uuid.ts::CANONICAL_UUID_PATTERN` — a string
regex rather than a Zod refinement, because `z.toJSONSchema()` carries a
`pattern` into the generated SA and MCP schemas and would silently drop a
refinement, so a model client is admitted against the same rule the store is).
Uppercase is rejected, never normalized; nil and max fail on their version and
variant nibbles. `lib/domain/lookupIds.ts` keeps the three lookup identities on
their own brands and the narrower UUIDv7 pattern.

Nineteen authorable kinds share ONE global identity namespace: modules, forms,
fields, select options, case-list columns, Search inputs, case operations,
worker properties, user types, personas, organization levels, location
properties, automations, and their criteria, setup-only criteria, updates,
recipients, events, and user-data filters
(`lib/domain/authoredIdentities.ts`) — because `blueprint_entities` keys every
entity row by `(app_id, uuid)`, and because a nested identity is both an SA/MCP
address and an expression leaf. App, case, Project, actor/owner, thread, run,
batch, capture-attachment, form-entry, and submission-intent ids stay opaque
protocol or storage values, not authoring addresses. Uploaded assets carry
their own strict `MediaAssetId`; built-in menu icons are closed `nova-icon:`
enums, with the module/case-list family and the form family separately closed.

There is no placeholder identity anywhere: a constructor with no eligible
target is unavailable rather than seeded with an empty or fixture UUID, and
production code never writes `asUuid("")` (the parse-and-throw narrowing
helper), an `as Uuid`-family assertion, or a hard-coded authored UUID:
narrowing helpers validate, they do not cast.

**Topology is closed as well as typed.**
`lib/domain/blueprint.ts::blueprintTopologyIssues` is the one closure proof:
every entity appears exactly once in the membership array that owns it, every
membership entry resolves to the expected record kind and a valid parent, and
every record key equals its entity's embedded UUID. Both ends of
`lib/db/blueprintRows.ts` parse through the same schema, so the domain parser,
the commit gate, and persistence cannot disagree about which topology is
constructible. There is no orphan sentinel and no authorable entity outside
the runnable tree. `lib/domain/CLAUDE.md` owns the detail.

### Organization shape, places, and owner destinations

An app's organization has two deliberately separate stores. The blueprint owns
the shape: a branching forest of organization levels plus one flat catalog of
place properties. Postgres owns the contents: app-scoped place rows whose
parent, level, values, order, archive state, site code, and server-minted UUID
are independently editable without folding a potentially large tree through
the blueprint. Levels and properties are canonical authored identities; level
codes are create-once because they become the location fixture's `@type` and
`{code}_id` lineage attribute names
(`corehq/apps/locations/models.py::LocationType`,
`corehq/apps/locations/fixtures.py::FlatLocationSerializer._fill_in_location_element`).
Property values key by property UUID, so a slug rename rewrites no place, and
the catalog mirrors HQ's shared custom-data machinery with `LocationFields`
rather than inventing a second field model
(`corehq/apps/custom_data_fields/models.py::CustomDataFieldsDefinition`).

A level answers two independent authoring questions. `caseFlow` says whether
workers stand there, whether the level owns cases, and whether assigned workers
also receive descendant-owned cases. `addressBook` says which part of the
organization those workers may see and name. Nova exposes closed, coherent
choices rather than HQ's interacting storage flags: `shares_cases`,
`view_descendants`, and `expand_view_child_data_to` govern case delivery, while
`expand_from`, `expand_from_root`, `expand_to`, `include_without_expanding`, and
`include_only` govern fixture contents
(`corehq/apps/locations/models.py::LocationType`,
`corehq/apps/locations/sql_templates/get_location_fixture_ids.sql`). A place
that owns cases and a place a worker may address are therefore never treated as
the same concept. HQ's location-scoped web permissions remain absent because
they are a console-authorization axis with no device wire representation
(`corehq/apps/locations/permissions.py::location_safe`).

Each persona holds one adjacent assignment value: a primary place followed by
zero or more additional places. Every target must be live and at a level that
accepts workers, and Preview projects the assignment into the built-in location
identity values while leaving them empty for an unassigned persona. The Builder,
SA tools, and MCP tools create and edit the same levels, properties, places, and
assignments; public documentation uses the same Organization vocabulary.

Case ownership is typed rather than authored as a free-form location XPath. A
fixed-place owner stores a place UUID and is admitted only when that live place
owns cases and lies within every applicable persona's address book. An
owner-relative destination stores the destination level UUID plus a typed owner
case expression; admission requires a case-owning destination, the nearest
case-owning ancestor needed for the reverse hop, one scalar destination per
owner, and a destination present in every applicable persona footprint. The
wire compiler lowers those identities to a fixed location id or the exact
flat-fixture lineage lookup. Location terms occupy the entire owner rule, so
they cannot become a subtly wrong arithmetic, name, or nested expression.

**A device's `locations` fixture is HQ's to deliver, not Nova's.**
`FlatLocationSerializer` runs on RESTORE, from the domain's own `SQLLocation`
rows, so nothing Nova exports carries it and nothing Nova could export would:
a `.ccz` is an app, and this fixture is per worker. The native compatibility
scripts execute HQ's actual `FlatLocationSerializer.get_xml_nodes` and index
schema producer over supplied ORM rows, then parse the resulting restores into
Core's indexed fixture storage. Both local and HQ-regenerated forms consume
those bytes through native form initialization and case processing. The corpus
covers immediate and multi-rung owner hops, independent branch identities,
skipped intermediate places, empty fixtures and missing destinations. Core's
in-memory storage proves evaluation and refusal, not transaction rollback.

The companion Postgres tests create valid branches through the organization
service, execute the actual recursive owner SQL, and verify that adding an
ambiguous destination rolls back the rows and revision together. These are
explicit expected destinations rather than a copied serializer/evaluator pair.
HQ footprint SQL and remote restore are outside this native corpus.

A location owner term occupies exactly one slot, a case operation's complete
owner expression, and its XForm declaration comes from the instance set its
printed tree reads. Form logic and a form link's condition and datum values
read the same flat list (a place's name, level, lineage or property) by level
and property UUID; such a read needs organization levels in the app
(`LOCATIONS_READ_NEEDS_ORGANIZATION`), and the flat-list confirmation follows
from it. No menu, case list or search setting reads places, since none of them
declares the list.
The per-worker fixture never belongs in the app's suite, and no placeholder
question is needed to force its declaration.

**Export is closed for one owner shape, and no longer for two.** A
`fixed-location` owner emits a Nova place UUID as a literal `owner_id`, which
names nothing on a target domain until a compile path resolves it through the
deployment's location mappings; the ledger holds that mapping and nothing
threads it into emission yet. A reverse hop never needed one: it emits level
CODES, which a publish puts on the project space as `location_type_code`, and
joins them against the case's own `owner_id`, which is HQ's value at runtime.
Both read `jr://fixture/locations`, which HQ builds for each worker from its own
rows on every mode alike — so that half of the refusal was never Nova's to ship,
and pushing the place tree closed it.

Blueprint commits and place writes share the app-row-first lock order. Each
commit replaces the exact set of concrete place-reference edges for persona
assignments and fixed owners, so a concurrent delete cannot strand either;
removing a place-property declaration atomically sheds its UUID-keyed values,
and a level cannot be removed while any live or archived place still uses it
(`corehq/apps/locations/views.py::LocationTypesView.remove_old_location_types`).
Archiving a subtree clears its persona assignments in the same transaction,
refuses when the tentative archive would break either a fixed-place or
next-level case-owner rule, and reports case-owning places before confirmation.
It never reassigns cases: removing the last worker merely leaves existing
`owner_id` values orphaned, matching HQ's warning-only behavior. Because place
rows are keyed by app rather than Project, the authoritative cross-Project app
move carries the whole organization without a second retenant operation.
Organization reads use revision-bound root and child pages with searchable parent paths. Worker Preview selects the physical places and ancestors granted by its persona's address books. Case-owner rules separately prove that each assigned source resolves to exactly one reachable case-owning place. The managed place source pairs the authenticated location v1 and v2 inventories by server, domain, durable location ID and matching observed fields. This preserves external IDs, source lexemes, nullable labels and the worker's native text. Transferring to another space uses that space's levels and mapped locations and keeps target-only information. An external ID travels in a destination-bound organization workbook and is checked again at the v1 detail resource before publication continues.

`lib/domain/CLAUDE.md` and `lib/organization/CLAUDE.md` own the implementation
detail.

### Representable automations and regenerated setup guidance

Nova authors two automation families in one canonical Blueprint collection:
automatic case updates and conditional alerts. Every rule and every nested
criterion, setup-only instruction, update, recipient, schedule event, and
user-data filter has global UUID identity. The Builder, Solutions Architect,
and MCP API edit those exact objects through one granular mutation grammar;
there is no draft object, whole-rule persistence shortcut, compatibility shape,
or second tool schema. Entity-row decomposition persists an automation as a
flat top-level entity, and replay admits the same UUID and ordering laws as the
rest of the document.

The vocabulary follows the two current HTML forms rather than a shared
criteria superset. Automatic updates accept the four value comparisons plus
four date comparisons against case, parent, or host properties, with `ALL` or
`ANY`, at most one standard parent-closed condition, and a separate
server-modified-age switch. Both families accept at most one UUID-backed
location condition plus its descendant flag. HQ's shared runtime and form POST
execute that `LocationFilterDefinition`, although the current visible rule and
alert editors hide its picker; generated guidance states the administrator-path
requirement instead of erasing the condition from Nova. Conditional alerts accept the four value
comparisons plus regex against direct case properties only; they do not accept
date, parent/host, closed-parent, or server-modified conditions.
The standard parent-closed condition has no custom index or extension relationship.
Equality and update literals are exact nonblank, unquoted stored values;
date criteria compare the current date directly with the property date plus a
signed day offset after truncating a datetime to its written calendar date;
regexes are nonempty and portable. Standard metadata stays
in Nova vocabulary in the document, then the setup projection translates reads
and message tokens exactly: `case_type` → `type`, `case_name` → `name`,
`date_opened` → `opened_on`, and `last_modified` → `modified_on`; `case_id`,
`owner_id`, and `external_id` are already the HQ automation names. `case_id`
and `case_type` are implicit text reads for criteria, message templates, update
value sources, and property-backed recipients only. They remain outside the
general case-list property catalog and are refused as update targets. Other
update targets use the projection too, preserving HQ's pre-write equality
check. `status` is refused because Nova's open/closed text is not HQ's boolean
`closed` model field, and standard datetime equality or regex is refused
because HQ compares its datetime object with authored text without coercion.
Restart-on-change and case-property event-time fields accept
custom properties only because their HQ runtime reads `dynamic_case_properties`
rather than any standard scalar field. After trimming, an event-time value
must begin with `H:MM` or `HH:MM`, and the whole value must parse as a time.
Suffixes such as AM/PM or seconds are accepted; blank, nonmatching, or
unparseable values fall back to 12:00 PM. A case update may set case, parent, or host properties from a literal
or property value and may close the case. HQ's deprecated
`RUN_AUTO_CASE_UPDATES_ON_SAVE` is deliberately absent because it is one
project-wide switch that evaluates every active update rule for a saved case
type, not a per-rule setting. A conditional alert carries the
closed case-relative/generic/custom recipient union, SMS/email/survey/Connect/
registered-custom content, immediate or timed schedules, and optional
user-data or usercase filters. Web users are not representable recipients, and
Connect content excludes the case-relative, case-property-email, and case-group
recipients that HQ refuses. Checkbox-style, case-property, and custom
recipient kinds are singletons; list-backed recipients keep unique concrete
targets. Descendant controls require a location recipient, location-level
filters require descendants, concrete HQ worker/group IDs are trimmed and
nonblank, and user-data filters have one structural value list per worker
property. A value is either an exact literal, including empty or whitespace, or
an explicit custom case-property reference carrying `(caseType, property)`
identity. Brace-wrapped literals are refused because HQ would execute them as
case lookups. Every triggering case must carry each referenced property because
HQ indexes `case_json[property]` directly and raises if it is missing. HQ
applies filters only to `CouchUser` contacts, so the canonical gate excludes
case, parent/child-case, case-email, case-group, and registered custom
recipients whenever filters exist; known non-users bypass the filter and a
custom handler's runtime type cannot be proven. The guide emits exact JSON when multiple keys/values or exact
blank/whitespace values require HQ's system-admin-only JSON mode on a new alert.
IVR and SMS/callback survive only so a historical
configuration remains representable; current HQ refuses new activation, which
the Builder and guide state rather than silently treating them as deployable.
Registered custom recipient/content handlers must exist on the target instance,
and the guide states HQ's additional system-administrator requirement to save
an alert that uses either handler; project-admin access alone is not enough.
There is no push-notification arm and no untyped escape hatch
(`corehq/apps/data_interfaces/models.py::AutomaticUpdateRule`,
`corehq/messaging/scheduling/models.py::Schedule`).

Message subjects, bodies, and rich HTML source store an ordered structural
template: literal text parts, explicit case-property scope and
`(caseType, property)` identity parts, and closed case-owner/recipient context
property parts. Typed or pasted `{case.foo}` text remains literal and is never
reparsed; the setup projection doubles literal braces before HQ's Python
Formatter evaluates the result. The Builder inserts references explicitly,
SA/MCP read and write the same canonical part union, property renames rewrite
only identity-bearing case leaves, and the generated guide projects them
one-way to HQ's current `{case...}` / `{recipient...}` token spelling.
Custom case properties named `owner`, `host`, or `last_modified_by` are refused
in every case/parent/host message scope because HQ's Formatter context shadows
them with framework objects.
Registered custom handlers and setup-only conditions must carry exact
trimmed nonblank values; UI instructions remain placeholders, not saved data.
Setup-only criteria distinguish UCR filters from registered custom criteria so
guidance can require `CASE_UPDATES_UCR_FILTERS` for the former and an HQ system
administrator for the latter.

Email content targets exactly one current HQ form. A plain-text body requires
the domain-level Rich text emails toggle to be off. A rich-text body requires
it on and stores only the submitted HTML source: HQ sanitizes supported markup
and CSS, rewraps the body, and derives the plain-text alternative, so Nova does
not store an independently authored plaintext body or promise byte-exact HTML.
All email events in one schedule use the same body form because the toggle is a
domain-wide prerequisite.

Every conditional-alert schedule also maps to one form the current HQ HTML
editor can save and uses its single schedule-wide content type. Immediate events after the first observe its five-minute tick.
Custom Daily events share one timing mode and satisfy ordering, separation, and
random-window rules; Weekly and Monthly schedules use the UI's shared timing and
content form, with their exact repetition, offset, and day sets. The canonical
zero-based Custom Daily day is projected to HQ's one-based event row, while a
Monthly day already uses the UI's 1–28 or -3–-1 value. Weekly and Monthly day
pickers exclude selected siblings, normalize event order, and stop adding when
their closed choices are exhausted. Weekly days remain runtime offsets from the
start weekday; the Builder labels their projected absolute weekdays and remaps
offsets when the start changes so existing selections retain their meaning. A
specific-date Custom Daily guide omits HQ's hidden start-offset control, and a
specific-date Weekly guide explains that HQ derives the hidden start weekday
from that date.
Dates use Nova's calendar picker, times use
locale clock entry with canonical storage, and repeated-row removal preserves
keyboard focus across all rule families. Survey reminder totals
remain below expiration and partial case updates cannot be selected without
partial submission. Timed reset-on-property-change requires a rule-trigger
start. Setup guidance selects **Immediately** only for one zero-delay event and
**Custom Immediate Schedule** for delayed or repeated immediate events.

Preview presents a read-only count over the same real open case rows used by the
running app. Nova's AST-to-Kysely boundary can exactly lower each kind's
property comparisons, including automatic-update parent/host reads, plus its
closed-parent relation and each location condition's direct/subtree location
owners plus personas whose primary place is in that set; the outer query
always excludes closed cases and relation walks retain app/Project tenancy.
Equality matches only an exact stored string; numbers, booleans, objects,
arrays, null, and missing values never equal the configured string and satisfy
inequality. Parent reads resolve the depth-one `parent` identifier regardless
of relationship. Host references resolve the declared canonical extension only
when no advanced case-operation link can add a second extension relationship to
the automation case type; otherwise the app gate refuses host-scoped criteria,
update targets, update sources, and message case-property parts because HQ's
host selection is unordered. The extra extension link and parent scope remain
valid. Every host-scoped reference also requires exactly one live
extension at runtime. Retained extra extension indices make the current-match
count unavailable, and HQ does not define which extension it chooses as the
host. A missing parent/host relation does not satisfy either comparison.
Date comparisons use the same relation resolver. They take an ISO datetime's
written calendar component before applying the day offset, matching HQ's
`.date()` behavior without a Postgres session-timezone conversion.
Whitespace-only strings count as blank and regex evaluation applies only to
stored strings, matching HQ instead of coercing JSON scalars.
UCR filters, instance-registered custom criteria, and HQ server-modified age
have no honest local evaluator, so the first two are distinct setup-only kinds and every
omission is named beside a partial count. Preview never updates a case, sends a
message, advances a schedule, or implies that current matching predicts HQ's
next sweep.

Each read regenerates a human-applied setup guide from current identities and
names. HQ provides HTML setup pages only (plus the conditional-alert content
spreadsheet); no REST resource exists for rules, alerts, or schedules. Publishing
therefore does not install an automation, and changing or removing one in Nova
does not claim to alter a manually configured HQ rule. The guide carries the
exact HTML route templates (`/a/<domain>/data/edit/automatic_updates/` and
`/a/<domain>/messaging/conditional/`) plus the actual gates and runtime facts:
survey content resolves its canonical Nova form UUID to the current published
`app > module > form` picker path rather than presenting that UUID as an HQ
identifier; the required default-language field chooses **Project Default**
when Nova stores no code, and an explicit code names the target-project
language prerequisite. The remaining setup facts are exact:
case updates require Data Cleanup (Pro+), alerts
require Reminders Framework (Standard+), SMS adds Outbound SMS at send time,
SMS Survey additionally requires Inbound SMS access, and Connect content
requires CommCare Connect support in the project space plus every resolved
recipient being a CommCare mobile worker with an active PersonalID link at runtime,
the hourly task visits each project once daily at `auto_case_update_hour`
(midnight UTC by default), and the default halt threshold is 10,000 updates per
project, case type, and database partition per run. HQ checks that threshold
between cases, so the final case may carry the total above it before the run
stops. The unrelated 50,000 outbound-SMS
daily limit never appears as an automation cap. A zero-ordinary-criterion claim
cleanup rule remains constructible with only server-modified age plus close,
and its guide warns that the boundary is latest server modification, not a
business claim date. `lib/domain/CLAUDE.md`, `lib/doc/CLAUDE.md`,
`lib/case-store/CLAUDE.md`, `lib/agent/CLAUDE.md`, and
`components/builder/CLAUDE.md` own the implementation detail.

### Expressions and prose store identity; text is a projection

Every expression slot, form logic and record slots alike, holds one typed
tree, the `Expression` union (`lib/domain/expression`); form logic stores no
text. Every leaf holds identity: a form answer by field UUID with the author's
path spelling kept (`#form/`, absolute `/data/`, relative `../`,
`current()/`), a case property as a `(caseType, property)` pair, a case type by
name, and a worker property, a Search input and a static choice option by UUID.
A relative path is derived again from identity at every print, so a move that
changes a field's depth changes only the print, and a move whose relative read
could no longer be printed is refused. Editing an option's value reprints every
comparison that names it, and an option an expression names cannot be removed
(`lib/doc/optionRemoval.ts`). There is no stored arm for an unresolved,
contextual or malformed reference: the parser refuses it, so a dangling
reference can never sit in a document. Absence is the only empty expression.

A session datum read holds what supplies it (`DatumRef`: a module's chosen
case, the case a form creates, a child case it creates, the worker's record, a
tile group's parents). Lookup tables and columns, location levels and
properties, and translation units (a question's wording or a choice's label,
by field and option UUID) are held by identity too, so form logic can read a
data table, a place, the cases chosen together, a search's results, a
question's wording (`jr:itext`) and a choice's label (`jr:choice-name`), each
following renames.

Every reference-capable field label, hint, help, validation message,
select-option label, and case-property catalog display default holds a
`ProseTemplate` (`lib/domain/prose.ts`) — typed parts over `text` plus the
four reference kinds. A literal hashtag is text; a reference is a part;
adjacent text runs are noncanonical and reject, so one authored value has one
representation. Indexing, validation, rename and move, retirement, Preview,
and emission all walk those parts structurally — nothing scans a string.

`(caseType, property)` pairs and external CommCare/session names are the two
deliberate name-backed references: they are identities Nova does not own.
Everything else resolves through a UUID, which is why renaming, moving, or
reordering an object rewrites no stored expression. A case-property rename
reaches typed reads inside a record query too. They store the row’s case
type from an `@case_type` literal, an `@case_id` of a known source, or the
one case type that declares the property. A form can also read a named
child across restored case types. That `restored-property` keeps the exact
child name, and a rename that would change the read stops. The form can
count all direct children of restored cases without giving those children
a shared type. An entire collection of links used as one property still
has no scalar identity (`case-query-untyped`).

**A person still types and reads `#form/first_name`.** The CodeMirror surface
prints current names from identity and parses once, at commit
(`lib/doc/expressionText.ts`); nobody is asked to type, read, or repair
`#form/<uuid>`. What the editor and tool reads show is the canonical print (one
space after every comma and either side of every binary operator, parentheses
only where needed, single quotes unless the value holds one); no source trivia
is stored. `projectFormExpression` and `projectProseTemplate` are the human
projections and render `[reference needs repair]` for a reference they cannot
resolve, never the UUID. On the wire, `toWire` builds a stored expression's
tree from identity and, like `printProseTemplate`, throws on a dangling
identity rather than emit a guess. `proseTemplateText` returns only the literal typed characters
and is documented as NOT a projection — it exists for search and comparison,
where matching what was typed is the point. The prose editor is structural
(`lib/tiptap` — one inline atom per reference part; ordinary typing and paste
always produce text, and the `#` suggestion menu is the one path that inserts
a reference), and a value that does not survive the template ⇄ editor round
trip is a validator finding rather than an assumption.

Constraint wording uses the same typed prose identity. At the CommCare boundary,
messages containing a typed reference or authored `${` literal compose their
text through a raw constraint expression, so Core's alert filler cannot replace
marker-like authored text or referenced data. Standard itext and media retain
an irrelevant, readonly sibling owner in the question's actual scope; that
owner adds no authored field, visible question, normal submitted answer or
case write. Plain literal and media-only messages keep the ordinary alert path.
Normal scalar coercion remains intact without joining a single nodeset. The
plain/Markdown branch counts each typed reference before coercion; if any
reference names several answers, it supplies no custom wording and the native
client shows its existing localized validation warning. A completely empty
resolved message uses the same warning. These are deliberate improvements to
old exception/empty behavior, not identical error handling. Validation still
rejects the answer, chooses no repeated row, and leaves authored answers and
the original media branch unchanged.

Search-input references are identity too: the `input` leaf stores
`{ searchInputUuid }` in every slot (`lib/domain/expression/types.ts`),
resolved to the input's current saved wire name only at projection. Which
runtimes evaluate a rule is a fact of the slot's profile
(`lib/domain/expression/profiles.ts`, its targets). The editor reads every axis
from that profile (`components/builder/shared/editorAxes.ts::editorAxesForSlot`),
so the editor's offer set is the gate's accept set and no surface writes an axis
by hand. A case-list filter in a search-enabled module
carries the both-runtimes value, since the same stored rule emits to the
device nodeset and the remote CSQL query and must satisfy both oracles.

Standard case metadata has one Nova vocabulary — `case_name`, `date_opened`,
`external_id`, `last_modified`, `owner_id`, `status`, `case_id`, and
`case_type` (`lib/domain/standardCaseProperties.ts`). `closed_on` is
search-only: an advanced Search rule may read it, because neither a device's
case database nor HQ's search results carry it
(`SEARCH_ONLY_CASE_PROPERTY_DATA_TYPES`).
An imported Save to Case update can write a leaf with a metadata name.
The standard property keeps its read type across forms. Each marked write
retains the submitted scalar, including the distinction between an integer
and text with leading zeroes. HQ parses `date_opened` as an instant, while
an ordinary opening-day assignment accepts a calendar day or its ISO text.
Core requires the complete day. A year alone may survive HQ processing
but fail on the device before restore. A leaf named `status` does not close
the case. A leaf named `case_id` does not replace its identity. HQ keeps
the submitted `last_modified` property, and the device reads the transaction
date as its modification date.

`lib/domain/casePropertyName.ts::authoredCasePropertyNameSchema` owns the
grammar and rejects CommCare's detail aliases `name`, `date-opened`, and
`external-id` outright; there is no alias-coalescing helper anywhere, because
a runtime that accepts two spellings has two representations. Every catalog,
expression-leaf, writer, column, Search, and SA/MCP surface uses that one
schema; a field's local `id` does not, so any survey question may still be
named `name`. A different CommCare spelling exists only as a one-way
`lib/commcare` output projection.

### Field id, case writes, and app-wide property rename

A field carries two independent facts, its immutable `uuid` and its local
question/path `id`; what it saves to a case is a write in its form's case
operations. Changing `id` changes the question node and the friendly
projection and nothing else; `moveField` preserves `id` and rejects a
destination sibling collision instead of auto-renaming. There is no
`renameField` mutation arm and no before/after heuristic that reads a local
edit as global rename intent.

A form's case writes are its case operations. The form's own case is the `own`
arm, first on every registration, follow-up and close form, its lifecycle the
form's type with `Form.openCondition` and `Form.closeCondition`; every other
case's create, update and close is an operation of its own. A field's "Saves
to" is `lib/domain/caseWriteViews.ts::fieldCaseWriteViews`, the writes whose
value is a bare read of the field or a link to its file, and
`lib/doc/fieldCaseWriteMutations.ts::planFieldCaseWrite` is its one planner.
Where CommCare HQ keeps each operation is
`lib/commcare/placement.ts::planPlacements`: a hold first, then the simplest
placement that can express it (a basic form action, an advanced menu's case
action, or a Save to Case block), under a closed list of eligibility
conditions that HQ's Case Management tab, its advanced case actions and its
build each impose.

Two projections are deliberately one-way. Nova's `case_name` becomes HQ
FormActions' private `name` key (`lib/commcare/formActions.ts`), which the
XForm lowering turns back into `<case_name>`; `name` is never accepted as Nova
input. `case_name` and `external_id` both route to dedicated `cases` columns
and never the JSONB document. Both pass one value contract before wire or
storage (`lib/domain/caseScalarText.ts`): strip boundary UTF-16 code units
U+0000 through U+0020 exactly as Java `String.trim()` does, then enforce
CommCare Core's 255 UTF-16-unit cap. Nova's generated validation requires
a nonblank case name. When an imported action already reads a trimmed
answer, the question keeps its saved validation and any visible Required
condition. Whitespace the question accepts can create a case with an
empty name or rename the selected or linked case to an empty name. The
reader checks the source of each name action. A trimmed helper used only
for the external ID does not carry that rule to a name read from the raw
answer. An active blank `external_id` writes an empty string.

A write through a named link resolves each hop from the worker’s signed
opening. A later repoint does not redirect that submission to another
record. The executor checks that the reached record and the route still
exist in the worker’s authorized data with the restored types. Unfixed
links can reach different case types. Each write uses the reached row’s
schema. A locally spelled identifier already coalesced by a prior
submission also carries the server’s link witness for that alias. A worker
with a missing or stale alias witness can reopen the form to refresh it.
A property rename cannot silently change the key a literal link writes.
The dependency index includes known case types with that key because
the link can reach cases created elsewhere in the project.

**App-wide case-property rename is one explicit semantic command.**
`renameCaseProperties` is the only mutation allowed in its batch, its relation
is interpreted simultaneously against the batch-start document
(`lib/doc/casePropertyRenames.ts`), and one command rewrites every carrier at
once — writers, operation writes, typed leaves, catalog, case-list and Search
configuration, schema intent, and saved rows. Chains, swaps, and cycles are
valid; many-to-one merges are not; the inverse relation is the sole undo
command. Because two Blueprint snapshots cannot prove that intent,
`lib/doc/diffDocsToMutations.ts` refuses to guess — a rename-shaped endpoint
diff throws unless the caller supplies the recorded command — and the store
keeps admitted command batches as an ordered queue, so document equality can
never elide a rename followed by its inverse. The binding rule lives in
[the contracts](contracts.md#identity-and-references);
`lib/doc/CLAUDE.md` and `lib/case-store/CLAUDE.md` own the mechanics.

The builder keeps the two gestures in different homes: the selected field's
**Saves to** chooser retargets the writes that read the field (every
candidate dry-run through
`lib/doc/caseWriteChoices.ts::caseWriteChoiceVerdict`), while the app-wide
**Case data** manager owns the **Case properties** rename dialog — the only
builder surface that changes property identity. `content/docs/mcp/tools.mdx`
carries the callable contract; the ordinary guides teach only the visible
workflow and carry no UUID material.

### One mutation dialect

`mutationSchema` (`lib/doc/types.ts`) is the single grammar for the builder,
SA, MCP, commits, durable rows, events, streams, diffs, undo, and replay.
There is no second canonical schema and no whole-catalog `setCaseTypes` —
catalog creation and edits use only the granular kinds.
Grammar tests exercise the actual schema and canonical admission boundary.
Serialized state-transition tests establish clear, omission, stored-null, and
placement behavior; compiler-only envelope guarantees are checked by
`npm run typecheck`.

`lib/doc/mutationAdmission.ts::admitMutationBatch` is the one shared boundary
in front of it, and on every path it is the outermost mutation operation:
nothing — route schema, dedup latch, reducer, saga, DDL, or side effect —
observes a raw batch first. It safely detaches the proposed batch without
invoking accessors or serialization hooks, proves it is a JSON data tree,
round-trips it through JSON and the schema, and requires the schema output to
be exactly the same JSON value — the schema may validate, never default,
coerce, strip, or transform. What travels onward is the detached, deep-frozen,
branded tree, never Zod's output and never a caller-owned object. Failure is
`MUTATION_WIRE_CANONICALITY_INVALID` (soundness), whose safe details are a
nullable `mutationIndex`, an RFC 6901 pointer, and one of six stable reasons;
the HTTP surface answers `400` non-retryable, and the reconciler maps it to a
protocol failure — retain every local edit, retry nothing, advance no cursor,
freeze editing. It is never a retryable collaborator conflict.

`evaluateCommit` (`lib/commcare/validator/gate.ts`) takes the complete
candidate plus the exact Project lookup snapshot — no previous document and no
allowance for a finding that happened to exist before this commit. An empty
batch does not bypass validation. `(app_id, batch_id)` idempotency is
content-bound (`lib/db/commitGuard.ts`): an exact match returns the existing
sequence with no second reducer run, and any difference raises a terminal
`mutation_batch_id_collision`. Clearing an optional slot is always an explicit
`null`; an own `undefined` is invalid everywhere, because `JSON.stringify`
drops it and the stale value would reappear on the next save.
`lib/doc/CLAUDE.md` owns the write surface and names every production
admission, reducer and writer entrypoint.

### The permanent app-change log

`app_changes` is the durable, append-only edit history and the multiplayer
stream. It has exactly eight kinds — `autosave`, `mcp`, `chat`,
`publish-placement`, `blueprint-migration`, `hq-changes` (a bring-in of
changes made in CommCare HQ), `fold-baseline`, and `project-move`
(`lib/db/types.ts::APP_CHANGE_KINDS`) — and their shape is enforced in
Postgres by admission trigger and CHECK constraint, not only in TypeScript;
runtime holds `SELECT, INSERT` and nothing more.
`app_change_fold_baselines` stores the complete canonical snapshot, a
database-computed digest, and the app's Project at that sequence; any UPDATE
or DELETE raises, and runtime holds `SELECT` only. Canonical folding
(`lib/db/canonicalMutationFold.ts`) starts from the greatest baseline and its
stored Project, strictly replays every later mutation-bearing row, applies
each Project move only when its source matches the rolling Project, and must
finish at the current state and `apps.project_id`.

A schema conversion also preserves the comparison for each live HQ deployment.
Its published revision, the server changes that apply there, the people who
edited since publication and the case-property renames are captured under the
same locks as the new fold. A later review starts at that target’s certified
comparison and folds forward to the current head. The deployment’s published
revision advances when a publish or a bring-in records what actually landed.

The browser frame is deliberately narrower: reconciliation accepts only
`autosave | mcp | chat` (`lib/collab/mutationFrame.ts`), and a post-cursor
suffix containing a server-only kind emits zero mutation frames — the client
reauthorizes and reloads instead, without advancing the delivered cursor, so
it never learns a server-only kind. `lib/db/CLAUDE.md` owns the trigger,
grant, and folding detail.

### The frozen cutover migration

`lib/case-store/migrations/20260728000000_canonical_identity_foundation/` is a
self-contained historical unit — its own grammar, occurrence manifest,
transform, repair authority, and a generated frozen validator — with one
public door, the sibling Kysely entrypoint, whose `down` throws a forward-only
error. It stays history rather than a second live dialect:
`lib/case-store/migrations/__tests__/frozenPersistableBlueprintArtifact.test.ts`
pins the generated validator's exact SHA-256 and proves the tree imports
nothing outside itself but four allowed packages, and no steady-state source
imports anything behind that door.

That separation is the whole point. Steady state has one representation: the
frozen tree may recognize a historical byte shape, and every live schema,
reader, reducer, writer, UI, Preview, SA/MCP surface, and emitter rejects it.
Runtime code and documentation do not call a supported shape "legacy" — an old
shape is either consumed once, there, or it is refused.

### Lookup tables

Lookup tables are Project-scoped app-state data with stable table, column, and row
UUIDs, typed values, fractional row ordering, raw CSV replacement, exact Postgres
byte accounting, optimistic table revisions, and a Project-wide realtime
invalidation clock. `lib/lookup` is the sole persistence boundary and speaks Nova
vocabulary only; `lib/lookup/CLAUDE.md` is its contract.

Project storage budgets account for committed data and reserved uploads. Each inline operation and each response has its own size limit. Existing rows and large text can be updated through revision-bound projections, addressed patches and staged UTF-8 byte spans.

Table schema governance — deleting a table, removing a column, retyping a column —
lives in `lib/lookup/schemaGovernance.ts::applyLookupSchemaGovernanceInTransaction`.
Each requires the `delete` capability and zero applicable reference edges, proved
transactionally rather than by scan, and reaches authors through the three
governed actions in `lib/lookup/actions.ts`.

The Project-data authoring service is the common write path for the Solutions
Architect, MCP, and reviewed-design materialization. It creates complete table
schemas plus rows, patches table metadata, applies ordered column and row
operation batches, replaces all rows, and removes governed resources. Every
existing-resource write is UUID-addressed and revision-fenced; every successful
creation returns the server-minted table, column, and row UUIDs. Reads expose a
byte-bounded, snapshot-bound catalog with counts and revision axes plus
snapshot-bound row pages. Catalog continuation binds the exact Project
revision and restarts after any concurrent Project-data change. Mutable names
and positions remain projections, never addresses.

### The Project data workspace

Project data is a URL-owned builder workspace at
`/build/{appId}/project-data[/{tableId}]`, reachable from the expanded
structure sidebar's footer, the collapsed rail's footer, and therefore the
handset structure drawer. It is deliberately not a child of the structure
tree: the tree represents the runnable app, and a lookup table belongs to the
Project and is shared by every app in it. The `Location` kind carries no
`moduleUuid` at all, so the boundary is enforced by the compiler rather than
by convention; `project-data` is a reserved first path segment that names no
blueprint entity, so it is always valid and always survives recovery. Preview
from the workspace leaves for the app home — nobody using the app opens a
lookup table. Every screen states that a change affects every app in the
Project, as a permanent subtitle rather than a dismissible notice, because a
deep link never passes the door.

**Editing is row-shaped, and the row is the unit of concurrency.** The grid is
a real `<table>` in server windows of 25. Search covers the whole table. A selected row opens typed controls in the rail. The large-row inspector pages individual slots and accepts a replacement span or file. CSV replaces scalar rows. Authored structured rows retain each ordered occurrence and its own details. A table's optimistic token is
`max(definitionRevision, rowsRevision)`, so any concurrent change invalidates
it; a refused write retries only when a fresh read proves the edit is still
the same edit — byte-identical row AND unmoved column definitions — while CSV
replacement never retries against a moving target, and a retained draft or
conflict survives every branch, including deletion of its row or its whole
table. Same-named recreation does not rebind anything: table UUID is identity.

**A destructive change names the apps it would break, before it happens**
(`lib/db/lookupReferenceEdges.ts::readLookupReferencingApps`; a soft-deleted
app still holds its edges, so it is named with its trashed state rather than
omitted). That read is advisory by construction — a scan races a concurrent
app commit — and the transactional edge check under the table lock remains the
authority. The advisory preflight fails closed: a failed reference query never
becomes an empty blocker list, and the UI never contradicts a refusal with
"No app uses it."

`components/builder/CLAUDE.md` (§ Project data) owns the controller, draft,
conflict, CSV, temporal-control, and dialog mechanics; `lib/lookup/CLAUDE.md`
is the persistence contract. `content/docs/project-data.mdx` is the
user-facing guide.

### Agent-authored Project data

The reviewed Design Contract can declare complete new lookup tables and
approved changes to existing Project tables. A declaration carries semantic
design identities, ordered typed columns and rows, every intended app use, and,
for an existing resource, its exact table/column/row UUIDs plus expected
revision. New and changed row sets carry source references and a bounded summary
of what establishes their exact values; unstated rows are never invented. The
design author inspects bounded current Project data before choosing reuse or
creation, and the independent reviewer checks purpose, schema, evidence, values,
duplication, and consumers with the rest of the app. Reusing an existing table
is read-only by default: a Project-wide mutation needs a direct user request or
an affirmative answer to the design's explicit consequence question.

Draft and revision workspaces are side-effect-free. Once an exact revision has
a clean independent review, the server applies its Project-data intent before
Blueprint construction in one atomic authoring batch. The write re-proves the
live run holder, actor, Project membership and capability, accepted revision
digest, expected table revisions, types, limits, references, and governance;
then it records an immutable digest-bound receipt mapping every design identity
to the actual lookup UUIDv7 identity and exact Project revision. A retry reuses
that receipt. It never creates a duplicate, adopts a same-named table, silently
renames a resource, or repeats an accepted edit.

Temporary table and column protection edges cover the interval between that
Project-data commit and app birth. The sequence-one genesis transaction installs
the Blueprint's canonical lookup reference edges before it releases those
protections, so no destructive table write can strand the accepted design.
Superseding or discarding a pre-app design releases only the temporary
protections; accepted Project data remains ordinary Project state rather than
being guessed safe to delete. The BuildPlan binds the UUID receipt to execution
authority, while the build executor keeps the accepted semantic table and
column references unchanged. A server-owned workspace seam resolves them only
at canonical tool dispatch and reverses that projection for reads. Catalog
names remain the discovery surface for existing Project data; the stable
identities returned with those names are what the design retains.

Follow-up chat and MCP expose the same governed operations as SA
`getLookupTables`, `getLookupTableRows`, `createLookupTable`,
`updateLookupTable`, `editLookupColumns`, `editLookupRows`,
`replaceLookupRows`, and `removeLookupTable`, with their snake-case MCP names.
Writes are `mutate-external`, forbidden in staged change-set execution, scoped
through the app's current Project, and authorized at the transaction that writes
the table. Structured agent row replacement is distinct from the Builder's raw
CSV workflow; both reach the same typed persistence and byte-accounting boundary.

### Exact reference edges

Every app carries an exact, transactional edge set naming the lookup tables and
columns its blueprint references (`lib/db/lookupReferenceEdges.ts`). Composite
foreign keys make a referenced table undeletable and a referencing app unmovable;
`lib/db/apps.ts::repairLookupReferenceEdges` rederives the set from the committed
blueprint without touching history or the mutation sequence, and
`scripts/scan-lookup-reference-edges.ts` reports mismatches read-only.

Edges are derived state. Any authoritative commit reconciles them completely, so
an unrelated edit to an app with stale edges converges them.

### Display conditions

Modules and forms carry a typed display condition (an `Expression` in a
condition slot), validated by
`lib/commcare/validator/rules/displayConditions.ts` and emitted through
`lib/commcare/suite/displayConditions.ts`.

A visibility condition evaluates while the worker chooses a menu or form.
A menu can query restored case rows and data tables before the worker
selects a case. A form can use the chosen case, including its linked rows,
when the physical screen has selected that case and HQ can apply the filter
to that command. HQ excludes the worker's own restored record from its
forms-first restriction on case queries. Sign-in values and worker-record
properties have distinct typed sources. In a case-list filter the case store
binds a worker-record read to the authorized worker and Project.

A badge on a menu or form has either localizable text or a typed calculation
in the item's display context. HQ's editor replaces its first custom icon.
The suite reads its locale key or evaluates its expression. Core requests the
badge when it lists the item. Web Apps displays its whole text. Android hides
an empty badge and the exact string `0`. A value over three UTF-16 units
displays as `999+` if Java can parse it as a 32-bit integer. Other long values
display their first three units followed by two dots. Case-list commands and
registration buttons ignore the inherited badge field on their HQ models.
The publish plan asks for the badge privilege and for worker-record capability
where the chosen expression reads that record.

A second, independent axis governs **Never match**.
A navigation condition that is, or starts with, `match-none` is refused by a
shape rule (`DISPLAY_CONDITION_USE_HIDDEN_FROM_MENU`), because "not on the
menu" is the flag `hiddenFromMenu`, with `displayCondition` holding the rest;
the editor withholds `match-none` there for that reason. The same shape is
legitimate authored data in the Search-action carrier, which shares the
`global` scope, so `allowsNeverMatch` stays its own axis rather than a reading
of the scope. A saved `match-none` always renders and re-emits: the flag
governs the add and replace menus, never round-tripping. Any other condition
that is false in every context is an ordinary condition and is emitted as
written; the condition canvas commits through the inline gate flavor and shows
a refusal beside the rule.

Display conditions are UX, not access control: a deep link with
`respect-relevancy="false"` traverses menus and cases that conditions would
hide, and the authoring surfaces say so in as many words.

Removing a condition is an explicit `null` on the `updateModule` /
`updateForm` patch (`lib/doc/displayConditionMutations.ts`), never an omitted
key or `undefined`. Each carrier is authored on its own URL
(`/{moduleUuid}/condition`, `/{formUuid}/condition`) with the shared
`PredicateWorkbench`; `components/builder/CLAUDE.md` (§ Display conditions)
owns the surface and Preview-entry behavior.
`content/docs/display-conditions.mdx` is the user-facing guide.

#### How CommCare HQ rewrites a display condition and a filter

CommCare HQ's build does not parse these slots. `corehq/apps/app_manager/xpath.py::interpolate_xpath`
replaces `#user`, `#session/`, `#case`, `#parent` and `#host` as text, and `::dot_interpolate` then
replaces a bare dot outside a quoted string with the case path. Which slot gets which call:

| HQ slot | Call | Case path | Dots |
|---|---|---|---|
| a menu's `module_filter` | `suite_xml/sections/menus.py`, the relevancy block | none | refused |
| a form's `form_filter`, where the form chooses a case | `menus.py::MenuContributor._get_commands` | the case chosen last, `instance('casedb')/casedb/case[@case_id=instance('commcaresession')/session/data/<id>]` (`entries.py::EntriesHelper.get_case_session_var_for_form`) | replaced |
| a form's `form_filter`, any other form | the same | none | refused |
| the case list filter, `case_details.short.filter` | `suite_xml/sections/entries.py::EntriesHelper.get_filter_xpath` | `current()` | replaced |
| a Search field's `required.test` | `suite_xml/post_process/remote_requests.py` | none | refused |
| a Search field's `validations[].test` | the same | none | not read |
| an image map's key | `models/case_list.py::MappingItem.key_as_condition`: `dot_interpolate` alone | none | the column's property |

HQ replaces these as text, inside string literals too, so Nova splits a literal that holds one and
reads HQ's text through the same replacement before parsing it
(`lib/commcare/reader/hqInterpolation.ts`, held to HQ's own helpers by
`proof/native/test_hq_interpolation.py`).

### Case operations

Forms carry ordered case operations, the form's own case (`own`) first, then
create, update and close, with links, renames, retypes, and owner assignment,
validated by
`lib/commcare/validator/rules/caseOperations.ts` and emitted by
`lib/commcare/xform/caseOps.ts`.

Single-case submissions keep the loaded case in scope for all operations,
including creates and expression targets, and preserve authored order within
each repeat iteration. Multiple-selection submissions run form-level operations
once, then session-targeted operations per selected case; choosing only one row
does not change that mode. Both evaluate expressions before applying effects.

A scalar condition can read an answer below a repeat when each unbound repeat
on the path can supply at most one row. The checker considers both the
opening value and every later calculation because CommCare keeps rows when
the count falls. The submission builder resolves the answer under the
operation's actual enclosing row. An absent repeat contributes an absent
answer. Core can use an already resolved node for a scalar read and can
raise a multiple-node error on a later read of the same path. An aggregate
such as a count of answers matching a predicate gives the form a defined
condition across several rows.

A Save to Case calculation that converts Text or uses `number()` can write
the result to an ordinary case property as untyped text. The calculation
can use numeric literals, whole-number, decimal and Text answers, negation,
addition, subtraction, multiplication, division and remainder. Core converts
the operands to numbers and rounds only when serializing the final value.
Preview keeps the same operation order, including nested calculations, and
checks typed numeric answers separately from text conversion. A nonnumeric
result writes a blank to an untyped leaf. A guarded external or location ID
converts the result to text before submission, so it keeps `NaN`. A shared
update uses the sources' text to decide whether to submit the group, then
writes each unconverted result only when its condition holds. When every
condition fails, a relevant group still submits an empty update and advances
the selected case's timestamp. An irrelevant group submits no update.

A type change retains stored properties, including ones missing from the
destination's declarations. A later write validates its submitted leaves
against the destination that actually receives them. Copies of restored values
retain their lexical spelling. A new numeric answer still uses its declared
numeric rules. For a native link that takes its target ID directly from a
formula, the submitted ID and the saved type label are independent. HQ stores
the exact ID and label. Core trims the link element's value when it reads the
case database and keeps the case's own ID attribute as written. Preview keeps
the exact edge in Postgres and applies Core's rule when it projects the worker's
case instance.

For form queries, the reader discovers properties in the result and in row
conditions before binding expressions. The scanner and binder share the same
test for a case type or a typed case ID. Either side of an equality can name
the attribute. Grouping, conjunctions and successive predicates keep the same
row. A test in an alternative or in a nested query cannot establish the outer
row's type. A session value for a different menu or a new child keeps its
own identity even when the selected case has the same type.

A signed opening can carry a sealed selection across a linked form. Its
authorization holds the source menu, case order, worker, Project and app.
The destination applies its own selection limit when the opening is verified.
A form's activity notice uses the same verified selection and contributes
one activity event for the submission. A separate form evaluation that takes
case IDs directly retains its input bound. The submission transaction checks
current access before writing any selected case. An error on the last write
rolls back the whole batch.

Pre-effect ordering does not establish current-at-submit reads. Preview operation
record expressions use the current submission transaction while form-answer
bindings retain the submitted entry's values. Native expressions can retain an
open form's initialized record view across another submission to the same local
store (`CaseInstanceTreeElement`'s single-snapshot lifecycle and
`CaseChildElement.cache`'s materialized property tree). A read condition is not a
compare-and-set against current stored properties.

The shared add/update results and form/operation reads return one non-gating
`operationSemantics` projection derived from canonical references and inherited
guards. It distinguishes selected, related, created and runtime record targets;
reports condition/value property reads and writes; and names same-record or
possible-alias overlaps. Generated creates remain distinct from existing rows,
even of the same type; authored keys can merge an existing identity. Form-answer
dependencies preserve their stable field identities and entry provenance.
A property read inside a record query is reported as a read of a runtime record
of that query's type. Quantified rows and runtime targets are not promoted to
proven record identity or a complete read inventory. The own arm's writes are
reported like every other operation's.

An authored key or an exact case ID expression can name the case a menu chose,
and a create of a case that exists gives it the create's type on a device
(`CaseXmlParser.createCase` under `acceptCreateOverwrites`) and on HQ's server
(`update_strategy.py::_apply_create_action`). A later change that names its case
directly (the selected case, a case a create of the form makes, a case an
opening step chooses) submits only that case's ID, and both runtimes write its
properties to the case whatever type it then holds. The order analysis
(`lib/domain/caseTargetOrder.ts::analyzeCaseOperationTargetOrder`) therefore
adds every type an earlier create or type change of a case it cannot prove is
another one may leave to that change's `directTargetTypes`, and names the
earlier changes in `typeChangesMet`. The link catalog uses those same
changes to identify the types on which a later connection can be made
or cleared. The gate
requires each written property to mean the same on every such type, a type
that declares it nowhere taking the write's own declaration, except that text
on one type and a number on another is admitted: a text answer is saved as
written, as a retype's retained text is, and only an answer Nova can prove is a
number is saved as a number. Preview converts the write against the type the
executed prefix left on the concrete case ID. A link to such a case, a block
that selects its case by type, and a repeated type change on a case its row
does not create still refuse.

A saved Basic case action can be inactive and still allocate a case ID when
the form opens. Nova preserves the action slot, including its name question
and any name check HQ adds. A Save to Case block can create the record under
that ID. The slot's own inactive block submits no transaction. A saved
case ID keeps its supplying operation when two slots allocate the same type.
The record expression `new-case-id()` reads the registration ID.
`new-case-id('episode')` reads the first ID allocated for that type. A second
argument identifies a particular case change. The wire reads the entry datum
for that change. Preview signs the same opening value and applies the case
changes to Postgres under those identities. If an authored block and an
active Basic action both create with that ID, the Basic block follows the
authored block in the submission. Its later writes take precedence. Each
entry still requires an unused ID when it first submits.

A Basic child case created from a selected case keeps its exact connection
name on the saved Case Management action and the submitted index element.
Both Web Apps and Android accept dotted names such as `parent.probe`.
Formplayer writes the primary instance as ASCII. A root connection with a
non-ASCII name fails when the form opens. A repeat with that connection can
open and submit with no rows. Adding the first row fails when Formplayer
persists the session. The pinned Android floor accepts
names such as `probeé` and `Ωprobe`. Later Android character tables may
accept additional names, so Android-only support requires the name to work
at the app's supported floor.

Some older apps store an extension relationship on a Basic subcase action.
Nova reports this state at the action because saving it in HQ's current Case
Management editor resets the relationship to child, changes the index export
paths from host to parent, and removes the relationship export column.
An inactive Basic child can still supply its entry's case ID. The separately
authored active Save to Case extension keeps its relationship through both
editors.

A question can keep a case validation after an HQ builder moves the write to
another question. For example, a former case-name question may become an
external ID and still reject an answer made up of spaces. Nova keeps a check
that the current case write does not supply as ordinary question validation.
When the current write derives the same check, the reader holds it through
the write. An independently authored Required condition stays on its question.

Separate Save to Case blocks can use the same HQ key namespace. They address
the same case when their answers yield the same key, including across forms.
Each HQ deployment publishes the namespace under its own confirmed wire key.
After an HQ edit joins or separates writers, the next publish follows that
grouping in each destination and retains the destination’s observed key for a
namespace that returns. Preview keeps a namespace scoped to the Nova app and
retains the original membership after a writer leaves or another writer joins.
A newly joined writer’s old cases stay in its former namespace. When the shared
namespace has an existing per-block Preview case for that answer, submissions
keep its case ID and data. If distinct qualifying Preview cases already hold
the key, the submission saves nothing and leaves both records available for
review. HQ workers continue to use the original case IDs throughout.

Irreversible true-only facts or append-only child events can express monotonic
progress with calculated Results columns, filters and form expressions. Every
writer must preserve those facts/events, and unfinished actions must not clear
terminal facts. This does not supply current-at-submit phase, first-event-only
actor/timestamp writes, or fresh checks of mutable values.

Relation operators carry their own case-instance dependency. An unfiltered
count, exists or missing condition still reads related rows, even when its AST
contains no property leaf. Each prints a `casedb` path, so the instance is
declared because the printed tree reads it; self-only constant relations print
no external read. Native Core opens and submits independent forms for
each consumer so an unrelated property read cannot mask a missing declaration.

Facet legality by action is closed in the stored action-discriminated schema:
`create` requires a new target and a name. An optional update in its Save to
Case block can change the resulting type. `update` forbids a new target and a
create name. A separate `close` allows final property writes. Removing a link
uses its own update. There is no
load-tolerant legacy operation arm in the live domain schema; pre-cutover bytes
are transformed before this schema is installed. An existing case takes a new
name through `rename` on an update, or through `name` on the own arm of a
follow-up or close form, because CommCare accepts `case_name` in an existing
case's `<update>`.

An explicit create can hold a text expression as its case type. The expression
and its inputs belong to the committed document. Preview evaluates them for
each submission scope in the same transaction as the case writes. A result
that names a declared type uses that type's schema. When the formula has a
finite set of results, the same write is checked against every declared
destination it can reach. A conditional type update includes the original
type among those destinations when the condition can be false. For an
undeclared result, the operation supplies the writable text properties without
adding a catalog entry or a schema row. HQ keeps the formula in the
Save to Case block’s type calculation and leaves its editor type label empty.
A create brought in with a label beside a calculation that gives another type
(another quoted type, or any expression) keeps that label as
`placement.editorCaseType`: HQ's form builder reads the calculation in place
of the label (`Vellum/src/saveToCase.js::parseBindElement`), neither runtime
reads it, and the emitter writes it back as saved. A label with no type
calculation beside it is still refused, since a device then submits the type
the form's data holds while the form builder's next save writes the label's.
HQ receives the submitted type text. Core trims boundary code units when it
writes the device row, and Preview uses that spelling in its device receipt
and restored case instance.

An explicit Save to Case update can use a typed lookup of its target case ID
and keep a different case type in the editor label. Nova derives the initial
target type from the lookup and follows earlier changes to that same case in
the form's execution order. The placement preserves the editor label and the
native position of a conditional owner write when the block belongs to the
form's authored layout.

A calculated create can link the new case to an earlier creation in the
same form. Its index carries a case ID and a saved destination type. HQ and
Core store both values independently, so the index can keep its saved type
when the case it points to takes a different type. Preview resolves both cases
within the submission transaction and stores the index as submitted.

A later block can address the case by that same allocated ID. Nova derives
the possible storage types from the earlier changes and checks direct property
writes against each reachable schema. A conditional type update can leave the
prior type in place. Preview uses the type reached by the actual worker answers
when it prepares the write. The saved Vellum label continues to supply the
editor's property context. A saved close or index block without an update
keeps that shape and the case's type. A rename can follow the same ID even
when the earlier type was calculated or changed after the worker selected
the case. Saved native renames keep their calculation and text guard. When
the calculation submits boundary spaces, the stored case keeps the HQ
spelling and the device receipt uses Core's trimmed name.

An update can instead calculate the new type in the existing Save to Case
block. The block's editor type still describes the case it opens. Its update
changes the type of the same case ID and carries forward its stored properties,
including text from types the destination has never declared. The case's type
on HQ and the submitting device follow the same spelling rules as a calculated
create. One block can calculate the initial type and then its new type. Its
change-of-type condition belongs to the update's type field. It can leave the
initial or existing type in place while the same block still writes other
properties.

Reserved case types are `commcare-user`, `commcare-case-claim`, and
`user-owner-mapping-case`. Preview writes `commcare-case-claim` rows, one open claim
owned by the worker with a `host` extension index to each chosen case, as HQ's
claim does, and a person releases them from the identity menu. A form can also
create a claim and link it to a case it creates or can otherwise reach. A fresh
restore then includes the linked case when the worker owns the claim, even if a
different owner holds the case itself. Reserved write properties are
`lib/commcare/constants.ts::RESERVED_CASE_PROPERTIES` — HQ's authoring-side
case-reserved-words list plus `name` and `owner_id` — extended with
`external_id`.

`location_id` and `hq_user_id` are written as CommCare HQ's server stores
them (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`),
For Basic Case Management, Vellum assigns the first case property mapped to
a question to its property editor. It displays subsequent assignments in
Case Management. HQ assembles the open-case name mapping followed by the
update map and conflicts. Vellum can flag the spelling of a primary mapping
while keeping it through an unrelated edit and save. Basic updates can keep an
Android-readable Unicode property on the form's own case or on a linked case.
On a registration, the first publish can move the name mapping to the usual
trimmed value and leave the Unicode property writing the original answer.
Nova keeps the update keys and checks platform support for every written name.

whichever action or Save to Case block writes them. A written `location_id`
is the case's own location: an opaque text, not one of the Project's places
and no grant of access, which the case store keeps in the nullable
`cases.location_id` column and every device reads as the case's
`location_id` property (HQ's restore writes the column back as that element
where it holds text, `V2CaseXMLGenerator.add_custom_properties`). It is a
writable standard scalar like `external_id`
(`standardCaseProperties.ts::WRITABLE_STANDARD_CASE_PROPERTIES`), held to text
and 255 characters, and no standard property every case carries: a case type
holds it where the app saves or declares it. HQ's case search indexes no
location (`corehq/pillows/case_search.py::_get_case_properties`), so a
search expression's read of it is refused (`typeChecker.ts`,
`location-not-in-search`). The built-in search receiver reads default order rows in sequence, followed by the dedicated order. It splits comma-separated terms, takes the direction from the first sign, and reads the first two colon-separated fields. Omitting the comparison selects text. An explicitly empty comparison replaces the entire accumulated order with numeric, date and exact comparisons with missing values last. Subsequent terms append. The editor can save multiple resets in one filter or across filters. The document keeps row identities and source spellings, including unused suffixes, subject to its registered first-publish disclosures. Both the dedicated request order and a saved
`commcare_sort` default filter also refuse it. Both ways of
asking Search to follow a record ID also refuse it because HQ follows
the ID from the match’s dynamic properties. An order or a related record
request can use `hq_user_id` where the requested case type carries it.
A written `hq_user_id` is an ordinary property whose value the case store
also copies into the case's external id, applied after the block's own
`external_id` as HQ applies its known keys first; the submitting device keeps
its own external id until its next sync (`CaseXmlParser.updateCase` keeps the
key as a property alone), which the submission's device patch holds
(`postgres/submissionEnvelope.ts::DeviceExternalIds`). A retained Save to Case
leaf keeps its own calculation and any original column guard. HQ can retain
the original text while the worker’s case sees Core’s trimmed text until sync.
An unguarded native write to a fixed text column can follow a repeated keyed
create when it leaves the create’s type, name, owner, and other written
properties alone. An `hq_user_id` write overlaps an `external_id` write on HQ
because of the copy above. A root close of an existing case can precede
a keyed create that replaces the case’s type. The create preserves the
closed status. A separate close in each repeat row can also address the
case under the shared key. A direct property written only by the close
survives either arrangement. When repeat rows and a root update share an
existing keyed case, Android and Formplayer apply the submitted block order
in the worker's current case data. HQ applies the create first for that ID.
The opened Preview carries the worker's resulting row until sync, while
Postgres records HQ's order. A later fresh read gets HQ's row. The same case
ID and all disjoint saved values survive in both views. The pinned Android
and Formplayer witnesses use an existing record, submit through HQ's case
processor, and check the unrelated selection remains available.
A form can write `hq_user_id` on the worker's record. Its effect on the
external ID follows the same HQ rule, so a later profile save can create
a replacement worker case. A worker detail named `location_id` is the
record's location column, as HQ's user-case sync leaves it
(`lib/db/syncUsercaseRow.ts`). `category` and `state` are
ordinary properties on both runtimes: Core keeps each in the case's property
map (`Case.java::setCategory`, `setState`) and shows it as a child like any
other (`CaseChildElement.setCaseProperties`), beside an attribute of the same
name that no Nova expression reads.

The emitter is total by structural construction, and four wire facts force its
shape:

- A case block with **no** `@case_id` is silently skipped server-side
  (`casexml/apps/case/xform.py::has_case_id` gates `_extract_case_blocks`), so the
  write vanishes with no signal. Guaranteeing `@case_id` structurally is
  mandatory, and the failure mode it prevents is data loss, not an error.
- An index-only block whose own case is locally absent NPEs the client:
  `CaseXmlParser`'s index arm calls `loadCase(errorIfMissing=false)` and
  dereferences unguarded. Pairing every non-create block with an `<update/>` (its
  writes, or an idempotent `case_type`) routes through
  `loadCase(errorIfMissing=true)` and yields a clean readable error instead. An
  empty `<update/>` leaves properties alone and records the update time.
  Attachment-carrying blocks share
  the same null-deref shape and the same guard.
- `<create>` accepts only `case_type`, `case_name`, and `owner_id` children and
  rejects extras, so any additional create-time property write emits in the
  sibling `<update>` of the same block.
- Metadata binds are `@date_modified ← /data/meta/timeEnd` and
  `@user_id ← /data/meta/userID`. The meta block exists post-render on both export
  paths, so source-level binds referencing it are safe.

HQ's render pipeline preserves hand-authored case blocks: `FormBase.render_xform`
wraps the stored source and `xform.py::XForm._create_casexml` only appends
FormActions-driven blocks, with its single collision guard reading the direct
`/data/case` child. An operation placed in a Save to Case block therefore rides
the XForm source on both export paths, at nested container paths, never at
bare `/data/case`.

Case Management appends the selected case’s update after the authored
blocks. When both write the same property, name, or owner, Core and HQ
apply the authored block first. A later empty property or name clears the
earlier value. A later empty owner falls back to the submitting worker in
HQ case processing. A question hidden by form logic omits the later write.
Signed Preview keeps the two effects in their published order.
Vellum’s Save to Case plan feature must be enabled for its editor to retain
the block’s case ID calculation when it saves the form.

A Save to Case update can name an existing case with the value of a Text,
Whole number, Decimal or Date answer. The case ID comes from the submitted
value. An editor label can differ from the type of the case the worker
actually reaches. Nova keeps the label for HQ to reopen, and Preview
resolves the ID in the signed opening restore and rechecks access before
writing. A case that arrived on the server after the worker opened the form
does not join that restore.

HQ's basic case builder ignores `OpenSubCaseAction.relationship`, so a basic
child case is always `child`. An extension case is a case operation: a Save to
Case block whose case id is `uuid()` (or the id an answer keys it by), or an
advanced open action where an after-submit link carries the new case, which
makes its module advanced; in a form of a menu already advanced, an extension
create that an open action can express takes one whether or not a link carries
it (`lib/commcare/placement.ts::planPlacements`). A `nova_subcases` group is
written only where a published Save to Case placement names it. `proof/native/`
records the reproducible native import/build and navigation evidence.

Authored case ids follow Vellum's repeat-context split: creates outside a repeat
seed `@case_id` via `<setvalue event="xforms-ready">`, while creates under a
repeat use a bind calculate over the per-instance path. Generated UUIDs take the
setvalue path; authored deterministic keys stay live calculate binds.
The order of the ready actions belongs to the adopted form. A case ID may use
an answer or calculation established by an earlier ready action. Preview signs
the opening IDs and the starting form values from the same evaluation, so the
client and submission use the same value even when an expression generates it
on opening. A block inside a selected-case row has that row's ID and allocates
its own result. The submitted group order can place form-level changes on
either side of a selected-case group. A question group can contain these
changes, and its display condition controls whether they run. The question
group supplies a position in the form. A repeat supplies a position and a
separate instance of the case change for each row. A create in a selected-case
row can calculate its key directly from a form answer. The same key can reach
the same record from multiple rows. A calculation that checks the length of
its key counts UTF-16 code units in both CommCare and Preview.

The wire carries owner IDs as text; it does not establish that an ID names a
person or group. Nova owns typed owner addressing and normalizes scalar text
before emission.

Operations are authored on the form's own URL — `/{formUuid}/operations`, with
`/{operationUuid}` selecting one — reached from the form settings panel. The
list is the answer to "what does submitting this form do to the case
universe?", the question the platform's own question-scoped surface never puts
on a screen: one row per change, in execution order, each a sentence
(`operationSentence.ts`, a display projection that forks no semantics),
showing the conditions it inherits from earlier changes at rest. The rail owns
the discrete choices and the centre canvas owns every recursive AST; adding is
chooser-first and lands a complete operation the commit gate already accepts,
every existing choice is dry-run through the real planners before it is
offered, and removal names each dependent consumer and the exact slot instead
of offering a delete that would bounce. Sequence is array position: a move
names the operation this one now follows, so a peer's insert cannot shift an
anchor and there is no rank to fence. `components/builder/CLAUDE.md`
(§ Case changes) and `lib/doc/CLAUDE.md` own the gesture, verdict, refusal,
and announcement mechanics.

Which form answers an operation may read is ONE rule with two callers:
`lib/domain/caseOperationScope.ts` holds `operationCanReadFormField` and
`formFieldCanKeyCreate`, the validator calls them, and the answer pickers apply
them — so the offered set cannot drift from the accepted set. `field` terms,
`acting-user`, `unowned`, and `id-of` become authorable in the shared expression
editor only when a surface supplies `formFields` / `operationScope`; absent means
unauthorable, which is what keeps every other surface's round-trip-only behavior
exactly as it was (`operationScopeFailsClosed.test.ts` pins it).

The same vocabulary is authorable through the Solutions Architect and MCP.
`getCaseOperations`/`get_case_operations` projects the ordered sequence with
immutable operation UUIDs and canonical identity-backed ASTs; batch add plus
singular update, move, and remove address operations by UUID, and same-call
references predeclare their final operation UUIDs. There is one mutation
dialect — `caseOperationPatch` carries granular edits, `caseOperationChange`
only add/remove — and the authoritative commit guard tracks operation UUIDs
and write-property/link-identifier sets through the batch, rejecting
peer-deleted targets and same-key peer adds instead of allowing a total
reducer no-op to report success. No tool-side slug/path/id projection or
rewrite layer exists. The operation id, write property, and link identifier
vocabularies share one domain-owned grammar
(`lib/domain/caseOperationIdentifiers.ts`) with the builder, validator, and
tool schemas. An operation id or link identifier starts with an ASCII letter
or underscore and can contain letters, digits, and underscores. A link
identifier can also contain hyphens. A write property takes the catalog's
grammar, a letter first followed by letters, digits, underscores, or hyphens.
The shared authoring gate checks whether a link named `create` or `close`
has the matching direct action in the source block where the case change is
planned to run. The shared tool boundary also enforces legal combinations of
action facets, platform-owned case types, and reserved write properties.

Lookup-backed expressions use that same stored tree on the builder, SA, and MCP surfaces: reads return the lookup UUID leaves and
all three editors may update them without hiding or partially projecting the
operation.

A form's case type change can have its own condition. Other leaves of the
same Save to Case block still run when the type leaf is skipped. An imported
guard can write a type in a separate case block after those leaves. The guard
may keep a literal type after a create or update, or use the type saved for
the false branch of an update. Preview follows the saved order in the
device patch and HQ’s order in Postgres. The
case-type catalog keeps any type an active guard can assign. It follows the
physical form order and the possible source types for the addressed ID,
including additional types on the case list. A saved guard leaves the
record's existing values and the form's preceding writes on its final type.
The type of an intermediate guard does not supply values to the record.
The pinned
Vellum, Core and HQ journeys in
`proof/editors/test_remaining_save_to_case.py` check both guard shapes.

`content/docs/case-changes.mdx` is the user-facing guide.

An Advanced case selection supplies an identity to the form. A Save to Case
block or Case Management action that uses the selected ID works on that
record, including on an automatic or shared route where the actual type
differs from the editor's type label. The label stays with its source block.
Preview checks the signed opening and Project scope, then uses the actual type
and carries changes forward through the submitted block order. A link saves
the selected ID and the native index's declared type. A type assignment equal
to the editor's label remains an assignment. The Advanced editor and Core
journeys in `proof/editors/test_first_advanced_parent_write.py` follow the
selected IDs through a same-app publish and inspect the cases HQ updated.

A form with several Advanced selections uses the manual load that owns the
form's case. A later choice for another type stays a separate identity. A
native link to the own case can retain the index's saved type even after an
earlier action changes the case's type. In a multi-select list, a guarded
change reads the current row's case ID. Its saved Vellum type label stays
with the block, while the row's actual type and properties govern the write.
The Formplayer journey in
`proof/formplayer/test_guarded_selected_case_facets.py` checks worker effects
and editor retention after publishing to the original app.

A child menu can inherit an automatic case ID under the same name as one
of its own loads. HQ aligns the child's load under a different entry name.
Its update and close use the aligned name. A native Open Case index still
reads the original name, which the parent supplies. Preview takes each ID
from the signed entry. The same-app Core proof updates the child's case
and links the new case to the parent's case. The selected record can be the
worker's own record. Preview checks that the worker can restore that record
and applies the link to the new case. The linked worker record is untouched.

A guarded Save to Case block can use an automatic Advanced load of the
worker's record while retaining a different case type label in Vellum. The
form's guard decides whether the update runs. A form that saves an answer
only when its question is present keeps that check distinct from the answer's
text. A question that is relevant and blank can submit an empty value.

Direct worker record updates keep their position among a form's data nodes.
A surrounding group's visibility governs the update. In nested repeats, each
live row runs in submission order. A Basic Case Management worker update can
follow those authored updates. A present blank value in that last update
overwrites an earlier value in Core, HQ case processing, and signed Preview.
An Advanced automatic worker load can also write the same property after
the repeat. An authored block can address that record through the load's
case ID. The signed opening resolves the load and the direct worker expression
to the same restored worker case. A conditional update that omits its property
leaves the last repeat value in place. The pinned HQ editor, Core, and server
case-processing proof checks zero and two repeat rows, verifies that a
different worker's record stays unchanged, and exercises the original app
before and after publish. Formplayer's application and an installed Android
app walk the same HQ-made form before and after Nova publishes it back
(`proof/formplayer/test_nested_worker_repeat.py`,
`proof/android/test_nested_worker_repeat.py`): each submits one block of the
signed-in worker's own record per live inner row of every outer row, in form
order, then the Basic block, and HQ keeps the last value. The reader claims
such a block under the nested-repeat entry, and the lane's classifier
(`manifest_value_classes.py::worker_record_save_to_case_shape`) decides it
there. A model iteration inside another repeat stays refused under its own
entry. Signed Preview runs the captured sources against
Postgres.

A worker update can read the case ID of an earlier conditional creation in
the same repeat row. The reader keeps the dependency on that creation, and
the signed form applies both effects only in the rows where the saved guard
passes. A form with zero rows leaves the worker property unchanged. Both
pinned Core and signed Preview store the exact ID of the created case on
the worker record.

When a Basic worker action reads a Date and time answer directly, Core's
untyped worker case leaf stores the calendar day as text. The answer's
typed node keeps its clock for other calculations and writes. For
**Save only if changed**, the signed submission compares the day with the
worker property at opening. A later update to the Postgres row does not
change that comparison. The disclosed Date and time split keeps the
original answer's clock on its Hidden Value. Its two component questions and
the original answer each keep their published identities on later saves.

The worker profile in HQ owns the identity and owner of its worker record.
Pinned Vellum, Core and HQ accept a conditional update to that owner.
On profile sync, HQ generates a case change that restores ownership to the
worker.
`proof/editors/test_save_to_case_worker_condition.py` covers both the transfer
and the ordinary update beside it.

An explicit date-and-time bind can keep a calculated clock in a Hidden Value
while Basic Case Management saves that answer’s calendar day. Core wraps the
calculated date with its clock in the typed form node and stores the day in
the untyped leaf of the case block. A restored case property can supply a
timestamp as text, which Core does not turn into a date when it copies it.
The writer check uses the native class of the calculation’s possible results.
An imported calculation can preserve CommCare’s direct reading of timestamp
text, shown in Nova as `device-date()`. Preview and export keep its argument
and its native reading when an edit leaves it in place. The same-app Core and
HQ proofs are in `proof/editors/test_hidden_datetime_day.py`.
A typed Hidden Value's opening assignment instead casts its result to the
bind. Nova preserves the original assignment in `device-datetime-default()`
where its input needs the native cast. The same lowering applies when
inspecting project-space dependencies and when compiling the form.

A Basic case write that reads a Hidden Value with more than one result
class uses its actual class in the form instance. A date class saves the
worker's calendar day. A string keeps its spelling, including a timestamp
written as text. Preview supplies the answer class with the corresponding
answer in each participating row. The committed case operation determines
whether to use that class. The Postgres row keeps HQ's received value and
the device view keeps the submitted spelling until the next restore.

A direct Date and time answer can save its calendar day as the case’s
category or state. In a Basic follow-up with **Save only if changed**, HQ
compares the day with the value at opening. The other calculations in the
form still see the full answer. The native proof opens the same app after
publishing and checks both a changed day and a day already on the case in
`proof/editors/test_datetime_external_id.py`.

An Advanced open, a Basic registration and a Basic child case can name the
case they create from the calendar day of a Date and time answer, or of a
Hidden Value whose calculation returns a day. HQ's build copies the question
into the create block's untyped `case_name`
(`xform.py::XFormCaseBlock.add_create_block`), where Core keeps the day alone
(`Recalculate.wrapData`). The action keeps the original question path,
including in a section or the child's own repeat, and HQ's build requires an
answer to that question, so Nova's form and Preview require one too
(`caseScalarTextGuard.ts::caseCreateNameFields`). The question takes no
trimmed sibling. The same answer keeps its full date and time for other
questions and calculations. A Basic create holds this name only as a held
placement (`basicCaseSlots.ts::basicCreatedNameCalendarDay`); a create Nova
places anew keeps the name its Save to Case block computes. If the builder
chooses the Date and time split for Web Apps, the action reads the joined
value at the same path. `proof/editors/test_created_case_day_name.py` walks
each Basic placement through HQ's build, Core and HQ's case processing, before
and after a Nova publish.

A numeric case property can contain text from an earlier type or a restored case.
A direct copy keeps the selected leaf's lexical value. For a conditional calculation
this depends on the branch that ran, including when the form saves the calculation
through an untyped Hidden Value. A new numeric answer still passes the destination's
numeric checks. The signed submission reads the saved case from the opening projection.
Native untyped updates can also retain lexical text in date, datetime, time,
location and multiple-choice properties. Queries that request a typed value
interpret the retained text at read time. The stored text is available for
labels, exact comparisons and recovery.
The Postgres journey in `lib/deployment/__tests__/sharedLookupJourney.postgres.test.ts`
and the Vellum and Formplayer journey in `proof/editors/test_retype_retained_value.py`
share HQ-authored sources, the multipart updates sent to their original app, and the
source returned after a later HQ editor save. Each exercises the copied values
`007` and `blue`, a newly answered `21`, and a calculated fallback of `12`. The HQ
proof observes each submitted transaction, the retyped case and its unchanged neighbors.

A whole-number question applies CommCare's integer cast to its starting
expression. A direct case-property read keeps the saved text until the cast.
The cast accepts leading zeroes and refuses fractional text, nonnumeric text,
and values outside the signed 32-bit range. A calculation that returns a
number truncates fractional values toward zero, clamps overflow to the signed
32-bit range, and yields a blank from NaN. The signed opening and submission
journeys use the same Vellum-saved source as the pinned Formplayer checks in
`proof/formplayer/test_mixed_member_writes.py`. Opening the question does not
rewrite the saved case property.

A case type change also keeps existing Date-property text in its submitted
spelling. A false write condition leaves that text on the case. A relevant
new Date answer replaces it using the form's ordinary Date validation. An
optional Date question can submit a present empty leaf. Postgres and
pinned Formplayer submissions cover these outcomes and keep nearby records intact.

A several-case form submits its shared update against each case ID selected
at opening. It can also run a create with a calculated ID in the same row.
When that create reaches an ID already selected by the worker, the update
keeps its original ID and the stored order determines the resulting type and
values. The server authorizes the selected IDs against the signed opening
before applying any writes. The Formplayer proof exercises a distinct ID and
one shared with a selected case. Both start in HQ and repeat after an in-place
publish, editor save and reopen.

### Case identity storage

The whole case-identity family — `cases.case_id`, `cases.parent_case_id`,
`case_indices.{case_id,ancestor_id}`, and `parked_case_values.case_id` — is
`text`, because case ids are opaque CommCare wire identities rather than
intrinsically UUIDs. Nova-generated ids default to `uuidv7()::text`. Because ids
carry no time order, the durable default ordering is `(opened_on, case_id)`
ascending. `lib/case-store/CLAUDE.md` holds the detail;
`scripts/scan-case-id-storage.ts` is the durable read-only pre/post scan for the
family.

Client-side, `CaseXmlParser::parse` and `CaseXmlParserUtil::validateMandatoryProperty`
reject only null/empty, and `case_id` is deliberately absent from
`checkForMaxLength`; HQ bounds it by `CommCareCase.case_id` at 255 characters.

### Lookup carriers, table expressions, and itemsets

Selects own one required discriminated `optionsSource`: either `inline`, which
owns at least one fully UUID-identified option, or `lookup`, which owns the
table UUID, value-column UUID, label-column UUID, optional row filter, and
optional sort-column UUID (`<sort ref>`: Core's `ItemsetBinding.sortChoices`
orders by the column's text as Java strings with a stable sort; absent keeps
row order). Expressions take `table-lookup` value terms and `table-column` comparison terms
(`lib/commcare/validator/rules/lookupOptionsSource.ts`, `lib/doc/lookupReferences.ts`).
Form logic stores the table and column UUIDs. The printed expression reads
`<tag>_list/<tag>` from the instance declared for `jr://fixture/item-list:<tag>`.
In a form the instance usually has the table's tag. When the tag could name
another data source, Nova uses `item-list:<tag>`. A form reads only a tag of
unaccented letters, digits, `_`, `.` and `-`, the names HQ's form builder reads
(`lib/lookup/pathNames.ts`); an expression holding a column outside them is
written with no `vellum:` copy, which the builder keeps as written. Form links always use this
qualified name. These reads contribute reference edges, publish resources and
device fixtures. Renaming a table or column preserves the read.
Source switching is a complete atomic replacement — no inactive source survives
a switch, and there is no precedence, clear, or fallback state. Field
duplication remints every inline option UUID while lookup table and column
UUIDs remain references to the same Project resources.

`LookupOptionsSource.filter` is authored in a first-class table-row evaluation
scope: columns from the active table, session/current-user values, and form
answers earlier than the select in effective `(order, uuid)` DFS from the form
root or the current/enclosing repeat. Case properties, relations, and Search
answers are not available in a lookup row. The mounting surface composes that
admission oracle with every caller oracle, and the validator independently
enforces the same boundary at commit. Preview evaluates the filter against
every lookup row and recomputes the choice set when an earlier referenced
answer changes — a value no longer offered is cleared (token-wise for
multi-select) — and the XForm emitter prints the same rule in the itemset
nodeset with `current()` contextualized to the active repeat.

Two rows can share a saved code when no worker can see them together.
Bring-in, review, export and publish use the same rule for the Project's
rows and a worker's restored rows. For filters and row expressions with
finite inputs, `lib/commcare/lookup/choiceDisplay.ts` evaluates the
question and its groups under the same answers, including calculations
that supply later conditions. Core propagates a group's relevance to its
children (`TreeElement.setRelevant`) and reads an irrelevant answer as
blank (`XPathPathExpr.getRefValue`). A hidden answer can therefore match
rows with blank cells. Core omits irrelevant nodes from a sum
(`XPathLazyNodeset.performEvaluation`, `XPathSumFunc`), while a visible
unanswered question still supplies a node. A hidden question has no
position (`XPathPositionFunc`). When the check cannot establish which rows
are possible together, including when that depends on a worker's locale
or time zone, a potential filter conflict stays unverified.

The Solutions Architect and MCP share the canonical identity-bearing domain
schemas: `getLookupTables` / `get_lookup_tables` returns table and column
UUIDs alongside readable names, tags, labels, wire names, data types, counts,
bytes, and revision axes; `getLookupTableRows` / `get_lookup_table_rows`
returns bounded snapshot-bound row pages. The shared Project-data write family
creates, updates, reorders, replaces, and removes tables, columns, and rows under
the same lookup service and schema governance. Only UUIDs are durable addresses;
creation keys live for one call and results return every minted identity.
`setFieldOptionsSource` /
`set_field_options_source` takes the complete canonical source and atomically
replaces it. Mutable field paths, operation ids, Search names, worker slugs,
lookup tags, column wire names, and positional module/form addresses reject at
the strict schema boundary rather than being resolved into identity.

The local `.ccz` emits the preservable lookup wire. The binding facts:

- A suite-embedded `<fixture>` may sit at any position, requires `id`, stores as
  global when `user_id` is absent, holds exactly one body element, and is
  overwritten on app upgrade (`SuiteParser`, `FixtureXmlParser`).
- `ItemListsProvider` expects the id `item-list:<tag>`, a `<{tag}_list>` wrapper,
  `<{tag}>` rows, and **every** defined field as a child element in definition
  order — an empty element for a missing value. Instances reference
  `jr://fixture/item-list:<tag>` (`generic_fixture_instances`).
- `XFormParser.parseItemset` requires `nodeset` plus `<label ref>` and
  `<value ref>`, and rejects literal items beside an itemset.
- `ItemSetUtils.populateDynamicChoices` resolves the nodeset by declared id, a
  missing one throwing a runtime `XPathException`, and evaluates the predicate
  with `current()` bound to the question node contextualized to the current
  repeat iteration.
- Decimal cells emit exponent-free. Relation tests inside a fixture-row `where`
  anchor on the containing slot's case. `rootCaseId` is honored. An escaped
  column name is a typed rejection (`lookup-row-escaped-column`), never a
  silently mangled emission.

JavaRosa has no XPath-1.0 first-node coercion — a scalar use of a multi-node path
throws (`XPathNodeset::unpack`) — and JavaRosa numeric predicates are **position**
matches, not value matches. First-match lowering therefore carries an explicit
positional `[1]` predicate structurally. A single bare numeric predicate on a
declared lookup itemset uses the truncated one-based index in Core. Nova reads
an in-range positive integer or a nonintegral decimal with a positive integer
part as an explicit position comparison. For example, `[2.5]` becomes
`[position() = 2]`. An authored `[position() = 2.5]` still offers no row.

The local archive streams complete fixture rows from one validated generation.
Each installed XML value must fit JavaRosa’s 65,535-byte modified UTF-8 string
limit. The pinned Core proof installs a 10,001-row fixture with 110,011 cells
and serves the last row to a worker’s filtered choice question.

Every export mode carries the data a carrier reads, from one validated
generation. `.ccz` embeds it as suite fixtures; `hq-json` and `hq-upload` build
the fixapi workbook (`lib/commcare/lookup/workbook.ts`), which the direct upload
pushes to the project space before the app's content and the manual artifact
ships beside the app JSON. The HQ modes carry one size verdict of their own: CommCare HQ's
whole-workbook row ceiling (`LOOKUP_HQ_PUSH_TOO_LARGE`). HQ's upload reads a data
sheet by its title with no length check and stores a 32-character tag, so a tag of
Nova's full 32 characters pushes; HQ answers a longer one with a server error, so
the cap is Nova's to hold (`lib/lookup/constants.ts::LOOKUP_MAX_TAG_LENGTH`). A
tag that contains `casedb` or `ledgerdb`, case-sensitively, is refused, because
commcare-core picks an instance's storage by substring
(`CommCareInstanceInitializer.generateRoot` tests `ledgerdb`, then `casedb`, then
`fixture`), so a lookup instance named with either word reads the ledger or case
database and its select lists nothing.
A table tagged with an id CommCare HQ's form builder holds for itself
(`lib/lookup/constants.ts::FORM_BUILDER_COLLIDING_TAGS`) takes that id's place in
every form made in CommCare HQ in its project space at the form's next save, since
the builder indexes the project space's tables by bare tag beside its own sources
(harness finding 78, `proof/editors/test_project_space_table_tags.py`). Nova
refuses the acts that would put such a table there: making or renaming a table it
manages, taking one over, and publishing one. A table CommCare HQ manages under one
of those tags comes in, but `hasOwnProperty`, and Nova's own forms read it under
`item-list:<tag>`, which the builder keeps (`hq-runtime-name-tables`).

### Atomic submission and resolved identity

One submission is one transaction. The preview store exposes a single envelope
holding the form's case operations in their array order, its own case's change
first; the server builds the
`CaseOperationProgram` from the **committed** document, and identity resolves
server-side at the action boundary rather than being folded into a
client-supplied literal. The membership gate precedes the program build,
closing a one-bit cross-tenant survey oracle. Staleness rejects wholesale
rather than degrading: a committed operation-bearing form whose submission
lacks its answer bags, a repeat scope the committed document requires but the
payload omits (a client that knew the repeat always sends it, even empty), and
a missing form answer for an iteration that will actually compile all reject
as stale/skewed — empty bindings would blank-write, and an ordinary-only
fallback would silently skip committed semantics. `lib/preview/CLAUDE.md` and
`lib/case-store/CLAUDE.md` own the envelope protocol and executor detail.

The envelope resolves all blocks against one signed opening and its submitted
answers. Core applies the physical block sequence. HQ groups blocks by
received case ID, applies creates before separate update, index and close
blocks, and keeps physical order within each rank. The database saves the HQ
result. A signed receipt keeps the device’s values until the next restore,
including when the physical case ID stays the same and its type changes.
Save to Case guards and writes through a link keep their own block ranks.
A Save to Case link can submit an empty ID with an explicit empty calculation
or without one. Each removes the named index. A saved selector without a
matching guard removes that index on a lookup miss. A guarded selector stops
the submission on a miss. The reader accounts for each selector and its
guard and compares the entire block, including the distinction between an
empty label and a missing type attribute. A saved ID can carry a blank
label. A lookup can test a different type from the label it submits.
The opening filter, the submitted label and the ID calculation each
survive a form editor save and a later Nova publish
(`proof/editors/test_retained_case_links.py`).
A saved guard can calculate a type independently of the case change it checks.
Its expression retains the identities of the questions it reads and runs at
the guard’s position. The guard changes the final type used by later case
operations. The main block still uses its own type for the properties it saves.

Wire facts the envelope rests on:

- A `case_type` update rewrites only the type field: no property pruning, no value
  casting (`CaseXmlParser::updateCase`,
  `SqlCaseUpdateStrategy::_apply_update_action` / `::_update_known_properties`).
- `owner_id` is first-class mutable in create and update, with `@user_id` as the
  acting user and the create-time fallback owner; `-` is HQ's
  `UNOWNED_EXTENSION_OWNER_ID`.
- Blocks apply create → update → close → index regardless of child order
  (`parser.py::CaseUpdate`, `xform.py::order_updates`).
- Across one form's blocks of one case, HQ's server sorts by each block's
  first action (create, update, index, close), equal ranks in submitted order
  (`casexml/apps/case/xform.py::get_case_updates`, `order_updates`), while
  Core applies every block in document order and refuses an update or close of
  a case it does not hold (`CaseXmlParser.loadCase`). Nova holds a form whose
  two orders leave a case different: the
  device's result stands until sync and HQ's after it, the envelope's signed
  receipt keeps the device's rows (`applyServerCaseBlocks`,
  `projectReceivedCaseIdentities`), and the builder names both results
  (`lib/doc/caseOperationOrder.ts::caseEffectOrderDifferences`,
  `lib/doc/casePlacements.ts::caseChangeOrderNotes`). An update or close before
  the create that alone makes its case would stop the device, so the
  placement plan never appends such a create (`case-changed-before-create`).
- An empty index target removes the link (`CaseXmlParser::indexCase`), and
  create-of-existing merges (`acceptCreateOverwrites` is true in every runtime
  caller).
- Formplayer commits a submission's case blocks together with the HQ POST as one
  transaction (`FormSubmissionHelper::processAndSubmitForm`).
- A default HQ domain performs **no** extension-close cascade: the cascade
  (`submission_post` → `casexml/apps/case/xform.py::close_extension_cases` →
  `get_all_extensions_to_close`) runs only under
  `toggles.EXTENSION_CASES_SYNC_ENABLED`, a frozen per-domain toggle that is off
  by default. The envelope closing only its target case **is** faithful device
  parity, and Nova adds no cascade.

### User properties, user types, and preview personas

Three flat blueprint collections answer three separate questions, and the
distinction is load-bearing everywhere downstream (`lib/domain/users.ts`):

- a **user property** is a slot workers carry data in — the app's half of
  CommCare's per-domain custom user-data schema;
- a **user type** is a reusable role template that fills those slots with
  default values;
- a **persona** is a named design/test actor with stable identity that
  *references* a user type and may override individual values. It is who Preview
  runs as.

A **deployed worker** — a real identity on a target HQ domain, with credentials
and its own lifecycle — is deliberately absent. It is owned by a deployment,
created *from* a type or persona, and is not a blueprint identity.
A persona is not an account. An explicit provisioning call makes a CommCare
mobile worker FROM one, carrying that persona's worker information and place
assignment, and the deployment's ownership ledger remembers which account stands
for which persona on which project space. What the app export and upload path
still does not configure is the project space's own custom user-data schema and
its role templates: neither has a REST resource, so both stay setup
instructions.

The builder, Solutions Architect, and MCP API author all three collections
through the same granular mutations and commit gate. Values cross the JSON
tool boundaries as `{ userPropertyUuid, value }[]` and bridge to the
UUID-keyed document record at one boundary; update omission keeps a slot and
explicit `null` clears one, and each changed role/persona value persists as
its own semantic mutation, so concurrent edits to different properties merge
instead of replacing one another. In the builder an absent persona value
inherits its role, an explicit `""` overrides the role with blank, and a
nonempty value overrides it with that value. All normalized identity-keyed
records use own membership and a null prototype, so schema-valid keys such as
`__proto__` and `constructor` survive persistence without inherited properties
masquerading as members; each flat collection's membership array is the only
sequence and is walked, never sorted (`lib/domain/CLAUDE.md`,
`lib/doc/CLAUDE.md`).

Custom worker-information references follow the same stable identity as
role/persona values. Every slot stores
`session-user-property { userPropertyUuid }`; every target resolves the
property's current saved slug only when it projects the tree, so a rename
rewrites nothing and takes effect everywhere immediately. The name-backed
`session-user { field }` leaf is the final vocabulary for CommCare-provided
fields that have no Nova entity, not a compatibility spelling of the
identity leaf. A read of it from the session, `session/user/data/<name>`, is
admitted only for a key CommCare gives every worker
(`BUILT_IN_USER_PROPERTY_SLUGS`); any other is refused by the checker
(`undeclared-worker-field`, every slot, issue #913), and a slug the app
declares is never read by name from either source
(`worker-property-read-by-name`), so the reference index finds every read of a
declared property and a rename keeps it.
HQ's restore holds a key only for a field the project space defines, `''`
where the worker has none (`user_data.py::UserData.to_dict`), and the place
keys only for a worker assigned somewhere (`models.py::get_user_session_data`);
Core refuses a read of a key the device holds no node for
(`DataInstance.hasTemplatePath`, `XPathNodeset.unpack`), which fails the whole
menu screen that reads it (`MenuLoader`'s load exception, which Formplayer's
`MenuScreen.init` and Android's `MenuAdapter.showAnyLoadErrors` show) and a
form at entry. The setup list a publish shows names each declared property
for a person to define on CommCare HQ (the setup artifact's worker
information; HQ has no API that defines one), so a custom field is declared,
never read by name. A read of the worker's record (`#user/<name>`) reads blank
where unset (casedb's wildcard template) and stays admitted; declaring worker
information under that name, or renaming worker information to it, rebinds
every such read to the property's identity in the same batch
(`lib/doc/userMutations.ts`), on all three editors.
Preview refuses a read of an absent key as the device does
(`lib/preview/CLAUDE.md`): on a menu, a case-first menu's forms, a case list,
Details, a Search and a form whose case blocks read it, and in App Tests. The builder exposes the two
as **Worker information** (UUID catalog only) and **Other user field**
(name only, never inferring identity from text); textual XPath
parsing converts a custom `#user/<slug>` to identity only on an exact, unique,
valid match, and every other spelling stays name-backed permanently
(`components/builder/CLAUDE.md` holds the editor's concurrent-rename rebase
rules). The reference index records both custom arms under one `p:<uuid>`
target, so removing worker information refuses while anything still reads it,
names every exact `(carrier, slot)` occurrence, and never silently deletes
expressions or degrades identity to mutable text; once unreferenced, the same
gated batch clears every role/persona value and removes the property.

The wire facts the shape rests on:

- HQ stores one `CustomDataFieldsDefinition` per `(domain, field_type)`
  (`custom_data_fields/models.py::CustomDataFieldsDefinition`); mobile and web
  users share `field_type='UserFields'`
  (`users/views/mobile/custom_data_fields.py::UserFieldsView`) and split only by
  per-field `required_for`. So one app's catalog compiles to that one
  definition.
- Slug legality is enforced at construction so a push can never fail on identity
  grounds. HQ's Django slug validator
  (`custom_data_fields/edit_model.py::XmlSlugField` lists `validate_slug`) admits
  a leading digit or hyphen, but Nova emits the slug as an XML element in both
  the session and usercase projections. Nova therefore requires a leading
  letter or underscore and admits letters, digits, underscores, and hyphens
  afterward — the intersection that keeps every emitted path representable. The
  remaining clauses are at least one non-digit (its
  `RegexValidator(r'\D', '')`), `SYSTEM_FIELDS` and the
  `commcare` / `xml` prefixes (`models.py::validate_reserved_words`), the
  case-reserved words and case-insensitive uniqueness
  (`edit_model.py::CustomDataFieldsForm.verify_no_reserved_words` /
  `::verify_no_duplicates`), and the 127-character column. `RESERVED_CASE_PROPERTIES`
  is HQ's `case-reserved-words.json` plus `name` and `owner_id`, both already
  system fields, so one list covers every clause. Nova compares it lowercased
  and is therefore marginally stricter than HQ on mixed case (`Name` is refused
  here, accepted there) — stricter never costs a push.
- The restore's `<Registration><user_data>` block injects framework keys **after**
  authored data, so they win collisions
  (`users/models.py::CouchUser.get_user_session_data`): `commcare_project`,
  `commcare_first_name`/`_last_name`/`_phone_number`, `commcare_user_type`,
  `commcare_location_id`/`_ids`/`commcare_primary_case_sharing_id`, plus
  `user_type='demo'` for practice users. `commcare_profile` reaches the same
  block by a different route — `users/user_data.py::UserData._provided_by_system`
  always includes the slot, so it rides in through `to_dict` rather than being
  injected after it. That combined set **is** `BUILT_IN_USER_PROPERTIES` and the
  reserved-name list — there is no second source, and
  `lib/domain/__tests__/users.test.ts` asserts the relationship rather than
  restating it.
- **`user_type` is the one key the restore does not decide.** HQ sends it only
  for a practice user, but the CLIENT seeds it: every
  `commcare-core .../User.java` constructor calls `setUserType(STANDARD)` — a
  plain `properties.put` — and `UserXmlParser::parse` builds the `User` before
  applying any `<data key>`. Both runtimes use that parser
  (`CommCareTransactionParserFactory::initUserParser`; Android subclasses it).
  So an ordinary worker's device holds `user_type = "standard"` and a practice
  user's restore overwrites it with `"demo"`; the key is never absent, which is
  why Preview supplies `"standard"` rather than leaving it out.
- Only three keys are read by the runtime framework: `user_type` (demo
  detection — `commcare-core .../User.java::getUserType`) and `commcare_project`
  + `commcare_location_ids`, read together by
  `formplayer .../UserUtils.java::getUserLocationsByDomain` to drive the local
  case purge in `RestoreFactory`. Everything else in `session/user/data` is
  inert.
- The client's registration parser writes every `<data key>` into
  `User.properties` verbatim — no key restrictions, last-wins on duplicates
  (`commcare-core .../UserXmlParser.java::parse`) — and merges into a retrieved
  user without clearing, so a key deleted on HQ lingers until a full resync.
  Nova documents that staleness rather than simulating it.
- The emitted session lookup is pinned byte-for-byte to
  `commcare-hq/corehq/apps/app_manager/tests/test_suite_remote_request.py::test_required`:
  `instance('commcaresession')/session/user/data/<slug>`. The emitted usercase
  lookup is pinned to
  `corehq/apps/app_manager/tests/data/suite/suite-case-detail-tabs-with-nodesets.xml`:
  `instance('casedb')/casedb/case[@case_type='commcare-user'][hq_user_id=instance('commcaresession')/session/context/userid]/<slug>`.
  HQ JSON, local suite/XForm, and HQ-upload XForm tests assert the exact
  corresponding bytes, including a hyphenated slug and a slug rename against an
  unchanged AST.
- `CustomDataFieldsProfile` sits behind the paid `APP_USER_PROFILES` privilege
  and is deliberately not the provisioning model; a user type compiles to plain
  per-user `user_data` values.

**Every app has a worker's case, whether or not it declares anything.** The
`commcare-user` case type is DERIVED from the worker-property catalog rather
than declared beside it, so it is storable but not authorable: it is absent
from `effectiveCaseTypes` (nothing can create, close, or model it) and present
in `buildCaseTypeMap` (the case store materializes it and the wire reads it).
Its contents come from one derivation, the materialized row, which Preview's
`#user/` reads walk in the device snapshot exactly as a device's do in
`casedb`, so Preview cannot disagree with a device for any worker saved once.

The row is Nova-managed. Materialization runs on the commit that changes a
persona, a role, or the worker-property catalog — HQ's "each time a user is
saved" trigger (`sync_usercase.py::sync_usercases`) — plus lazily when a
preview resolves a persona with no row, and the sweep costs zero queries on the
overwhelmingly common commit that touches no worker at all. It diffs like
`::_get_changed_fields`: write only the keys whose value differs, and never
remove one. That is the whole non-clobbering contract — a value a form wrote
through `usercase_update` survives until a persona edit names that same
property. `owner_id` is the persona's own uuid (HQ passes `user.get_id`), the
initial case ID is the persona UUID, and removing a persona closes the row.
Profile sync serializes with form submissions, and a new profile case receives a
distinct physical ID if a form has changed the old case's profile key.
`case_name` uses HQ's `user.name or user.raw_username` fallback.
`external_id` is HQ's key for finding a user case
(`CommCareCase.objects.get_case_by_external_id`, reached from
`CouchUser.get_usercase`). For legacy Nova rows with a null external ID,
profile sync can find the row by its saved worker key.

**A form can save an answer into it.** The worker's record is a case
operation's target, `{ kind: "worker-record" }`, on any form including a survey
with no case type of its own. Any number of updates of it can stand in one
form, writing the same property or different ones: direct blocks, repeated
blocks, Basic Case Management's worker update, an Advanced load of the record,
and the record an entry that shares the form loads in place of one of its
cases. Each is an update, a device applies a form's case blocks in the form's
order (Core's `CaseXmlParser`), and HQ's server sorts one case's blocks stably
by their first action (`casexml/apps/case/xform.py::get_case_updates`), so the
device, HQ and signed Preview keep the last value the form sends
(`validator/rules/caseOperations.ts::workerRecordFindings` refuses only a
change of the record that is no update, or a facet an update of it may not
carry). A basic managed worker update can
accompany a namespaced repeated create because the worker has an independent
UUID. A single direct Save to Case update can also run once for each entry of
one top-level repeat, including a query-driven repeat. A property may live on
the worker case without a corresponding profile field. A Save to Case block for the
submitting worker may also change the case's name or owner with a separate
condition on either effect. The write keeps the case's physical ID. Signed
Preview holds that ID from entry and checks that the worker can still update it
at submission, including when a later profile save created a replacement.
A transfer can remove the record from the original
worker's next restore. A later profile sync can set the name and owner back
on the same row. Workspace roles and the worker's identity stay independent
of those case effects. A basic worker update populates `usercase_update` and emits the
`commcare_usercase` block, the computed `usercase_id` datum, and the
`count(…) = 1` assertion — all three gated exactly as HQ gates them on
`actions_use_usercase`, and the datum rides forms only, so a case list menu
item's entry carries neither. An advanced form loads the record with an
`autoload_commcare_user<n>` action, `auto_select.mode: "usercase"`, which
writes the same datum and assertion. A new starting value from a worker
record belongs to that advanced load. HQ's basic User Properties page only
saves worker properties. A historical basic worker preload can keep an
ordinary worker-property default when the active update supplies the same
record and moving the read preserves every initialization observation.

**The usercase is behind a paid privilege, and the failure is sharper than it
looks.** `app_manager/util.py::domain_has_usercase_access` gates it, and on a
target without it NO usercase rows exist — so the emitted `count(…) = 1`
assertion fails and blocks entry into the form entirely. Not a degraded write, a
dead end. Nova cannot see a target's plan, so authoring stays ungated and this
travels as a publish-preflight attention edge and a line in the setup artifact,
never a refusal.

Two of HQ's `Field` columns are deliberately excluded from constructible state.
`regex` / `regex_msg` sit behind the paid `REGEX_FIELD_VALIDATION` privilege —
`edit_model.py::CustomDataModelMixin.get_field` drops the pattern and keeps
`choices` without it — so an authored pattern would silently not validate on a
stock domain. `required_for` is the mobile/web split, and Nova provisions mobile
workers only: web users arrive through HQ's `InvitationResource`, which resolves
a role by name a user type cannot supply.

Whether a persona satisfies a `required` property is likewise not a document
finding. HQ enforces the flag only when the pushed field's `required_for` names
the user type being created
(`users/views/mobile/custom_data_fields.py::UserFieldsView.is_field_required` —
NOT `edit_model.py::CustomDataModelMixin.is_field_required`, a different
function that returns a bare `field.is_required`), so it is a question about
one deployment target, and gating on it would make marking an existing property
required impossible. The authoring surface says so inline instead.

### Preview identity

`lib/preview/engine/identity.ts` carries **two ids that are not
interchangeable**. `actorUserId` is the signed-in member and the only thing
that ever authorizes; `ownerId` is the CommCare worker the preview acts as —
the `owner_id` stamp on rows it writes and the value
`session/context/userid` resolves to. Keying authorization on `ownerId` would
let authored blueprint content choose whose data a request reads; the split is
pinned by test and carried into the case store, where authorization fences
read the member and `owner_id` / `acting-user` read the worker. Every
persona-aware action authorizes the member, resolves the selected persona once
from the committed blueprint under the same locks, and binds the explicit
pair; a stale or missing persona is a typed refusal behind an explicit
**Preview as me** recovery — never an anonymous or one-frame member fallback.

The identity carries **two readings of one worker**, because the wire has two:
`session` (`SessionInstanceBuilder.java::addMetadata` + `::addUserProperties`)
and `usercase` (`callcenter/sync_usercase.py::_get_user_case_fields`) — same
authored data, different built-in keys (`first_name` there, `commcare_first_name` in the
session block). The three location keys diverge between them, and the
asymmetry is easy to state backwards: `get_user_session_data` writes all three
or none, so the session block omits them while nobody is assigned anywhere,
while `_get_user_case_fields` takes an explicit `else` branch to `''`, so the
usercase always carries them. Preview values are otherwise honest:
`commcare_project` is **absent** in both projections until a deployment target
supplies a domain, the worker's name rides as `case_name` rather than `name`
(HQ pops `name` into the case's name and never writes it as a property),
always-written HQ keys are present-and-empty rather than absent, `user_type`
is `"standard"`, and a **declared** property with no value is
present-and-empty while an undeclared key is genuinely absent — the split a
`= ''` comparison depends on.

The session reading is computed; **the usercase reading is a read of the
materialized row**, not a second computation of the same values. Once a form
can write through `usercase_update`, a computed projection and the row diverge
the moment a worker answers — and they diverge without that, because the
never-remove diff keeps a key on the row after the catalog drops the property
while the projection forgets it. The wire reads `casedb`, so the row is the one
to believe; the derivation survives as the materializer's input.
`lib/preview/CLAUDE.md` (§ Resolved preview identity) owns the full contract
and citations.

**Previewing as a persona shows what that worker's device would hold.** The
identity carries an owner SET beside the single `ownerId` scalar, and the two
are not interchangeable: `ownerId` stamps writes and answers
`session/context/userid`, while the set is the worker's own id plus one id per
case-sharing location group — `CouchUser.get_owner_ids`, whose location half is
(assigned places whose level shares cases) ∪ (descendants of assigned places
whose level views descendants), with the group's `_id` being the `location_id`
itself (`SQLLocation.case_sharing_group_object`). **Preview as me** is a worker
assigned nowhere, so its set is just the member id. Both modes materialize a
usercase, because HQ gives every real worker one and without a row for the
member identity the two modes would answer `#user/<prop>` differently.

That set seeds a restore CLOSURE, not an owner filter, and the difference is
the whole point: CommCare's restore is a liveness fixpoint over the case graph
(`livequery.py::get_live_case_ids_and_indices` — the fixpoint is there, NOT in
`do_livequery`, which only seeds it). A closed case can be in the result while a
closed HOST kills its extension chain. Nova reproduces it as two recursive CTEs
inside the case-store query, and it is applied at every relation hop as well as
the outer scan: restricting only the top level would leave the preview faithful
in the list and wrong one hop down, with nothing to reveal it. Authoring
surfaces — the case workspace, automations, every count that models HQ's
server-side sweep — keep their whole-tenant view; the closure is opt-in by
argument rather than by flag. A held row stays out of the returned list but
still relays liveness through the closure, because parking one property value
must not silently drop an extension subtree from what the preview shows. The
running case list offers a ghosted count of the rows the closure excluded, which
is authoring-only inspection and says which worker's restore it is showing.

Nova's closure is HQ's monotone completion rather than a transliteration.
`classify`'s first branch is order-dependent for an extension edge whose
subordinate is closed, so HQ's own answer changes under permutation on some
graphs; the declarative form is always a superset, never smaller, and identical
on all 45 of HQ's pinned relationship fixtures
(`casexml/apps/phone/tests/data/case_relationship_tests.json`, driven by
`test_extension_indexes.py`). **That file is the oracle, and `livequery.py`'s
module docstring contradicts it** — the docstring's eighth example claims
`a(closed) <--ext-- b <--chi-- c(owned) >> []`, while the pinned fixture of
exactly that shape, `open_child_of_closed_extension`, expects `["a","b","c"]`.
Build to the fixtures.

Deleting a persona never deletes case data: rows it owns keep naming it, and
the confirmation must successfully count every retained row for that owner —
including held rows and retired case types — before enabling Remove; the
dialog offers neither reassignment nor row removal. **This is Nova's own rule,
not HQ parity** — HQ has two different answers and neither is a template for
it. Deactivating a worker, or removing them from the domain, closes their
usercase and leaves their cases alone
(`sync_usercase.py::_get_sync_usercase_helper`). DELETING one is destructive:
`users/models.py::CommCareUser.retire` → `::delete_user_data` soft-deletes
every case the worker owns via `tag_cases_as_deleted_and_remove_indices`. A
persona is a design and test actor rather than a person who left an
organization, and the cases it created are the author's own test data, so
preserving them is the deliberate choice.

### Preview execution

The running preview executes the blueprint in a client-side engine
(`lib/preview/engine`) over real Postgres case rows. There is no mock mode.
`lib/preview/CLAUDE.md` is the engine contract. Every Preview surface
evaluates the device's own XPath: it builds the slot's wire tree with `toWire`
for the `preview` target and evaluates its print, so every lowering is the same
code in Preview and on the wire. A search's Results read the Project's open
cases of the searched type, as HQ's search does, not the worker's restore, and
choosing a case the worker does not hold plays the claim. Preview plays one
platform the app declares at a time
(`lib/preview/platform.ts::effectivePreviewPlatform`, Web Apps by default where
both are declared), through one rule table every Preview surface reads, and App
Tests and `evaluate_form` run each session or check on one platform the same
way.

- Display conditions evaluate live (`displayConditionEvaluation.ts`), hiding
  conditioned items exactly as a device would, with a "hidden items (N)"
  reveal and a person-readable summary (display-only; forks no predicate
  semantics). Authoring surfaces never hide conditioned items.
- Lookup-backed selects render live filtered choices. Choice rows hold stable
  within one form session, matching the wire's install/upgrade fixture
  semantic, while the builder-session cache refreshes on the Project realtime
  clock between sessions.
- The AST→Kysely compiler (`lib/case-store/sql`) carries `table-lookup` and
  `table-column` arms, so a lookup-bearing case-list filter compiles to SQL.
- Preview runs as the signed-in member or as a named persona, and the two
  modes never blend: the running app always states which identity it is
  showing, and an unavailable selected persona blocks execution until the
  author explicitly switches back.

### Case lists, search, and the case workspace

Every module carries a case-list configuration: one ordered column array carrying
display, sort, calculated, and visibility state together, plus search inputs and
their matching behavior. Every rule is one typed `Expression`, so a column
filter, a search-input condition and a display condition speak the same
vocabulary and compile to three surfaces: the on-device XPath dialect, CSQL for
HQ-side search, and Postgres for the preview (`lib/case-store/sql`). Search-button display
conditions, results availability, and default ordering are authored in the case
workspace; `content/docs/case-workspace.mdx` is the user-facing guide.

Search request order (`commcare_sort`) decides which hits fit the project
space's limit (`case_search/utils.py::CaseSearchQueryBuilder.build_query`).
An independent Default order calculation belongs to the short detail
(`app_manager/util.py::get_sort_and_sort_only_columns`). Core evaluates it
for each returned case (`NodeEntityFactory.getEntity`). Formplayer can reuse
the Search response while rebuilding the list for each page
(`MenuSessionRunnerService.doQuery`, `EntityScreenHelper.initEntities`).
Android keeps the values loaded by `EntityLoaderHelper.loadEntities` as
the worker filters or sorts. Preview and App Test give `random()` and
`uuid()` those lifetimes. Preview returns the second argument of `sleep()`
without pausing the shared database. A negative wait fails the list when
the device needs that value. On a deferred Web Apps list, filtering
precedes comparison. A single matching case needs no sort comparison.

A Search prompt carries everything CommCare's `<prompt>` can: a hint, a required
condition (always or conditional, with a message), one check with its message,
lookup-backed `select` / `multi-select` choices, and a hidden system value the
screen works out when it opens (`lib/domain/modules.ts::searchInputDefSchema`,
seven arms; `lib/commcare/suite/case-search/searchPrompts.ts::searchPromptWire`
is the one lowering both wire paths read). The required condition and the check
use the search-screen predicate scope. They read the input and its siblings,
session values, and literals. Both can count a Search field's answer nodes.
Web Apps omits a skipped widget and sends one empty answer for **Search for
blank**. Before the first edit, Web Apps checks the opening response with
the initialized answers, including empty defaults and saved address values.
If it sends the request, Formplayer checks the posted widget values again.
A query replay after registration has no widget post. On a Search-first
menu, Core sends initialized answers for prompts included in the request
(`RemoteQuerySessionManager.getRawQueryParams(false)`). A saved address
can filter by the prompt's name. A property parameter with empty text
matches a missing value. Skip to results omits the prompt filters and
keeps the initialized answers for calculations.
A saved rule that checks for both kinds of quotation marks stays
with the field, including its translations, wherever the published request
does not supply that guard. Both can count the worker's restored records
and restrict the count with a record type or row conditions. A Search check
preserves a period in a literal relationship name. HQ interpolates periods in
required expressions during build, so those expressions cannot address dotted
relationship names. These predicates can use `matches-pattern` (JavaRosa
`regex()`, evaluated in Preview's dedicated Search worker runtime).
Both platforms evaluate the required conditions and the full check for
each nonempty starting answer as the query manager opens, including any
check generated for the Search filter. An evaluation error stops the
opening. A false check still allows the screen to open.
Enforcement of prompt checks is Web Apps only. Where an app also runs on Android, the
Search field's platform note says Android searches without checking the
answer.

Both clients can also test a pattern on the worker's device to choose
which Search condition to send. Core's `XPathRegexFunc` uses Java
`Matcher.find()`. HQ receives the chosen clause. A pattern applied to each
candidate record by HQ has no corresponding server operator.

Search value expressions preserve their suite context through native CSQL
function arguments, including lookup fixture naming and worker/input identities.
A Search can keep an imported first-row lookup value by table and column identity.
A publish guards the missing first row and an unrepresentable quote pair.
A table value can therefore be converted or used in date arithmetic without
losing its declared instance. Later function arguments are explicitly grouped
where they can begin with another function: HQ's pinned eulxml lexer otherwise
reads that function name as a path after a comma. Native Core-to-HQ payload
proofs cover the conversion, calendar result and nested argument structure;
`lib/commcare/CLAUDE.md` owns the emission detail.

An HQ Search value can project a case property, attribute or related record ID
from a literal position in the worker's restored cases. Preview applies the
predicates and then the position to its ordered case snapshot. Pinned HQ
batches IDs through an unordered server query and the installed clients read
their own local case storage, so an ordinal is local to the restore. The
published XPath keeps the filter and the position. Preview's destination
settings include the project's worker-record availability. An explicitly
absent worker record stays out of the restore, including when a previously
materialized profile row exists. Standalone authored cases keep their normal
restore rules. Existing saved settings retain the default when no confirmed
setting specifies availability.

An imported Search condition can keep a JSON list, scalar or term object. The
reader preserves the written numeric token, and a worker's Search answer can
supply part of that JSON. Preview substitutes the answer in the written
position, parses the complete value, and applies the same consumer rules as
HQ. An empty member of a term list is an exact empty term. An empty scalar on
an ordinary property also finds cases where the property is absent. Date
shifts can read the interval from a calculated value. A month or year shift
requires a whole quantity.

Search preserves the written date-time bound and resolves it with the pinned
HQ parser's clock and offset rules. A native date function can return a
year with fewer than four digits. An exact text match keeps that spelling.
A comparison or nested function that needs to parse it as a date reports
the invalid Search value before reading case results.

A direct comparison with an ancestor's case ID starts from the IDs written
in the Search request. It can match a stored link when the destination case
is absent from the Search index. Intermediate cases in a chain still have to
be indexed. This form needs no related-case flag. Conditions on ancestors'
properties still read the destination and use that flag.

The pinned HQ and Elasticsearch proofs live in
`proof/native/test_csql_payload.py` and `proof/hq/test_case_search.py`.
The real Postgres compiler harness starts with the same HQ condition strings
and checks the reader, clause fold and matched case IDs together.

A simple text Search prompt can use a comparison of two session identities to choose its starting value. Core and Preview compare the worker name, worker ID and device ID numerically.

Static search-value reachability follows emitted Core equality: null literals
are empty text, boolean literals are text, and numeric equality uses Core's
absolute tolerance. Unknown numeric/text conversions keep both branches
reachable. This prevents admission from discarding the actual runtime branch
when checking whether a fixed result can be quoted in the server query.

For equality between a custom date property and a numeric Search value, HQ uses
the exact text index. Preview compares the same keyword Elasticsearch queries.
An integer keeps its decimal digits. A double uses the JVM spelling, so
`0.00001` matches stored `1.0E-5` and `2147483648.0` matches
`2.147483648E9`. The reader stores numeric tokens as text where JSON would
lose their precision, their sign, or the distinction between integers and
doubles. Calendar dates use their own comparison rules.

Ordinary Search prompt answers and sort keys use every entry HQ indexes
under the written key. A retained custom value can share a key with a case
header. A blank prompt finds a missing key or an explicit empty entry.
Ascending sorts choose the least indexed value and descending sorts choose
the greatest, after applying the selected text, number or date conversion.
Stored choice arrays use their submitted space-separated text. The primary
result returned to a form uses the case header and omits custom values that
share an indexed metadata key. Exact CSQL comparisons on the case header
keep their separate top-level reading.

A top-level restored case-list filter can calculate with counts from
different case types. The device restore can include a type owned by another
app or a type the builder has retired from the catalog. Preview counts only
the cases in the worker’s authorized restore. Division by zero follows Core’s
numeric rules, including unordered comparisons with the result of zero
divided by zero.

Server Search match functions read the index key written in the condition.
The case header and a saved property can both supply a value under that key.
For example, `case_name` can match the case name or a saved `case_name`;
a saved `name` is under its own key. The bare `status` is a saved property,
and `@status` is the indexed open or closed status. Quoted keys are literal,
including names that contain a slash. A match-all-words test requires all
words in one indexed value. Separate conditions may match different values.
These word tests ignore case, preserve punctuation, and split on the same
whitespace and token-length boundary as HQ's Search index. A blank fuzzy
query and a blank word query find a missing key or any empty indexed value.

A search reads `today()` as the worker's day: Nova sends Core's `today()` in a
runtime segment, so the device's list, HQ's search and Preview read one day.
CommCare HQ's own `today()` in a search is the project space's day. An app
brought in that uses it reads as Nova's `today`, and the reading reports that
the day becomes the worker's (the rewrite `search-today-device-day`).
Nova sends equality on a custom date-and-time property as a closed range.
Elasticsearch reads retained timestamps at millisecond precision. HQ omits
the fraction on whole-second bounds, so the range includes every indexed
value within that second. A specified fractional second narrows the match
to its millisecond. Date-only bounds fill the corresponding UTC day.
`proof/native/test_csql_payload.py` exercises HQ's actual index over raw retained
case values as well as values normalized by the HQ receiver.

Custom property equality in HQ Search uses the indexed spelling for numeric
or text comparisons. Numeric ranges use the double index, including supported
legacy numeric text. An on-device filter compares a restored property against
a quoted literal as text. A numeric ordering on the device reads a case value
using Core's numeric rules. Neither comparison rewrites the saved property.

When an imported Search uses a direct equality with a calculated timestamp on
a custom property, Nova keeps HQ's exact match on the stored text. That includes
the UTC spelling returned by `datetime()`, `now()` and `datetime-add()`.
An authored instant-range match still uses the existing pair of ordered bounds.
In imported date shifts, the function determines whether to return a day or
a timestamp. HQ accepts whole numeric epoch days for `date-add()`, numeric
epoch days with a fraction for `datetime-add()`, and numeric text for the
quantity. A quoted argument to `double()` is tried as a calendar value first.
An unquoted numeric token goes directly to the numeric conversion.

HQ converts a child-case count threshold with Python's integer conversion.
A quoted value is read as integer text. An unquoted decimal is truncated
toward zero. A runtime threshold keeps how the device places it in the
server query. Preview uses the emitted segment value before comparing
counts. For order comparisons, HQ builds the greater-than bucket from
parents with qualifying children and complements it where the operator asks.

#### Search request types and selectable records

A case list offers its primary and additional record types. Standalone Search
requests the saved types even when the project space disables advanced case
search. With the setting off, the built standalone selection offers only the
main type. The form's inline Search uses its existing entry datum, which can
offer the other types, and endpoint Search follows the endpoint's rules.
Search on Clear can stay saved while the project setting is off. Preview
uses the capability the original app actually runs with. A request-only type
still contributes to the server's primary population and the results instance
a form reads. The server orders all requested types and applies its result
limit before the device selects the visible rows. A result carries its actual
case type through details, selection and submission.

When advanced case search is on, HQ's Settings editor offers the case types
of menus in the app. If none of the saved additional types has an available
option, an unchanged save keeps the stored list. If the save includes a
selected available type, HQ replaces the stored list with the submitted
selection. Nova reports the types that would be lost and checks the target
before publishing. Changing the project setting can change the app's worker
behavior while its saved source stays byte-for-byte identical. HQ Review
compares the prior admitted behavior to the current authenticated project
setting before treating the app as unchanged.

Search includes an explicitly referenced related record before expanding the hierarchy or the paths required by the requested types' searchable details. Supporting cases retain their status and stay apart from selectable matches, including when reached through a supporting record. Claim admission repeats the current search under the worker's scope and checks prior selections in the same transaction.

#### The search workflow

What a worker sees first when a menu searches is `caseSearchConfig.workflow`,
read by `lib/domain/modules.ts::searchWorkflow`: absent is search first, the
Search screen; `skipToResults` runs the search as the menu opens and shows its
matches; `listFirst` shows the worker's case list with a Search action.
The Android-only `listFirstWithDefaultResults` also requests default results for the Search action when exported. Android opens the fields and waits for the worker to submit either list-first search.
Separately, `caseSearchConfig.formsReadSearch: true`
(`lib/domain/modules.ts::moduleFormsReadSearch`) runs the search as each case
form of the menu opens, so the forms read what the worker searched for and what
it found. `lib/commcare/suite/case-search/searchWireShape.ts::searchWireShape`
is the one spelling of those two slots on both wire paths:

| Workflow | Forms read the search | `auto_launch` | `default_search` | `inline_search` |
|---|---|---|---|---|
| list first | no | false | false | false |
| list first with default results requested (`listFirstWithDefaultResults`) | no | false | true | false |
| search first | no | true | false | false |
| search first | yes | true | false | true |
| skip to results | no | true | true | false |
| skip to results | yes | true | true | true |

HQ can also save `inline_search: true` when `auto_launch: false`. In this
list-first workflow the flag stays dormant. Nova holds it as
`inactiveFormsReadSearch` and prints it back to HQ without enabling an inline
query in the suite. Choosing Search first or Results first moves the stored
choice into `formsReadSearch` and runs the usual platform and workflow checks.
When an earlier adoption read the menu but left out this setting, preflight
reports that the next publish would remove it. Review compares the current
source with what the deployed Nova revision held, so the builder can take the
setting even if the HQ app has stayed at the same save. The deployed reference
distinguishes that recovery from a subsequent edit made in Nova. A confirmation
to overwrite HQ binds the positions of the menus that would lose this setting.

When the final Search field and filter are gone, HQ's Case List editor can
keep the inline preference and reset the launch mode. Nova keeps the saved
flags in `heldInactiveSearchInline` and applies them to the HQ shell on publish.
The worker has no Search action while those rows are absent.

List first is admitted only where the app does not declare Web Apps
(`lib/domain/platforms.ts`, `list-first`): CommCare HQ no longer offers it for
a menu that searches there, and turns such a menu to search first when its case
list is saved. Android reads no `auto_launch`, so search first and skip to
results are ignored there and the case list opens first (`search-first`,
`skip-to-results`). Results exist only after a completed search and show only
what it found, with **Search again** returning to Search. On a skip to results
menu in Web Apps that Search screen stays until the worker searches, as the Web
Apps client asks for the query screen with `force_manual_search`. Formplayer
builds the screen's query manager before the automatic search runs
(`QueryScreen.init`), reading every choice list, so a choice list that refuses
(a table with no rows) stops the menu before any search, and Preview opens the
screen only once the lookup data it reads has arrived
(`lib/preview/engine/searchRunState.ts::searchScreenOpeningCovered`). The automatic
Web Apps request sends no prompt filters. Core's initialized query input still
has its configured values, including a present empty value, so a calculated
Details field can read them. Preview signs the prompt data separately from the
request's filter and holds it with the offered result. A crumb
above the list, Home, a submitted form and a new Preview session drop it with
the address's query data, and the menu runs its default search again. A
Search action's search, on a menu whose forms do not read it, lets go by the
same rule as one they read (`lib/preview/searchStanding.ts`). Enabling Search with
no visible field, or removing or hiding the last visible field under an absent
workflow, writes skip to results in the same batch, so no edit leaves a bare
Search screen behind; a menu whose author chose search first with no visible
field keeps it
(`lib/doc/caseSearchConfigPatchMutations.ts::workflowAfterInputChangeMutations`).

For a Basic entry that selects cases from this menu, forms reading the
search uses HQ's inline query. This runs in Web Apps. On Android, opening a
case from outside the device restore fails even when the list shows the match.
A form that opens without selecting a case can stay in the menu. An Advanced
form uses its authored case selections and starts from the cases on the
device, including a form that selects a parent before it opens a new case.
Where HQ generates an inline claim for an Advanced form, it names the last
case the worker selected. The saved flag can still supply the query to a
Basic entry that uses the same menu. For a live inline Search route, a Search
button condition has no button to control, and Previous screen is unavailable
as an after-submit destination
(`lib/commcare/validator/rules/case-search/formsReadSearch.ts`). The
wire shape is HQ's inline search, byte for byte
(`lib/commcare/suite/case-search/searchWireShape.ts`): `inline_search` with
`auto_launch`, no `<remote-request>` and no `m{N}_search_*` details, a `<query
storage-instance="results:inline">` plus the claim `<post>` inside each
case-requiring `<entry><session>`, the `case_id` datum over
`instance('results:inline')/results/case[@case_type][@status='open']<filter>[not(commcare_is_related_case=true())]`,
`selected_cases` with `<post relevant="$case_id != ''">` for several cases, the
browse entry carrying the query and no post, and no search `<action>` on
`case_short` (`app_manager/util.py::module_uses_inline_search`,
`suite_xml/sections/entries.py::EntriesHelper.get_query_datums / add_post_to_entry / include_post_in_entry / get_datum_meta_module`;
oracle `tests/test_suite_inline_search.py::InlineSearchSuiteTest`). Inline
search is the only safe shape for a zero-results gate: `instance('results…')`
before the query ran throws `XPathMissingInstanceException`
(`commcare-core javarosa/xpath/expr/XPathPathExpr.java`;
`core/process/CommCareInstanceInitializer.java::setupExternalDataInstance`).
Two inline modules may not share an instance name across a parent-select or
root relation, and a case-requiring form of an inline module may not use
`post_form_workflow == previous` (`helpers/validators.py`). A link INTO a
menu whose forms read the search carries the query as a stack child, as HQ's
`WorkflowQueryMeta` does (`lib/commcare/formLinkProjection.ts`). In the inline
shape every `input(...)` read on both wire paths prints
`search-input:results:inline`, because Core registers only
`search-input:<storage>`
(`RemoteQuerySessionManager.java::getEvaluationContextWithUserInputInstance`).
A form of a menu whose forms read the search reads what it found
(`instance('results:inline')/results/case[…]`, rows of the searched case type,
HQ's related rows excluded) wherever its entry carries the query; a read that
depends on the order HQ returns its results in is refused
(`search-results-order`), and Preview supplies the set the search returned,
capped at HQ's 500.

#### A Search field matched against its parent

The Search field's parameter can follow any number of saved connections.
An ordinary property uses the typed link path and property. Nova's field
name can change while its UUID and the wire request key stay stable.
A case name, case ID, case type, external ID, or a literal indexed key can
also be the terminal of the path. Nova preserves the exact parameter name
for these reads, including property aliases and punctuation. Preview uses
HQ's matcher settings, follows the named connections, and checks HQ's
terminal and intermediate result limits. A hidden text input and a saved
filter use the same matching rule when they send the same key. A case ID
matches the stored link even if the target case is missing. For case status,
HQ treats several nonblank terms together as an open-case check.
A Date Range uses the complete key as a literal property of the result case.
A separately submitted blank uses the related-case comparison, including its
lookup limits. Project Search endpoint parameters go directly to the endpoint.
Nova preserves their names without interpreting them as case paths.

Web Apps Details can display the submitted value of this related-case
prompt. The HQ reader resolves the saved request key to the prompt UUID.
Preview keeps the submitted answer with its signed result and reads that
answer when the worker opens a case. Edits to the current Search draft
have no effect on the result the worker already opened.

#### Search headings

A Search heading has a UUID and its own translation unit. In a grouped
screen, a field can use a heading or keep an imported assignment whose
heading is absent. Changing the order of headings and their fields is one
mutation batch. Adding an empty heading leaves the field sequence intact.
The heading never becomes a Search request parameter.

CommCare HQ's Case List editor derives a group key from the heading's physical
row position. It also reassigns fields by position when the list of rows
changes. Nova allocates generated group keys around active field names and
matches populated headings by their first physical field. This keeps the
heading's identity when HQ renumbers groups or reassigns members after
adding another field. Generated wording follows that heading when several
saved keys move at the same time. A dormant
translation at the new key cannot replace the heading's live wording.
Imported heading labels distinguish a missing translation from a saved blank.
A named locale reads the label in the app's language order. The installation's
default locale uses the profile's language order. Nova preserves the source
label map when it publishes and follows the same fallback in Preview. Web
Apps renders named groups as collapsible headings and keeps their answers when
collapsed. A blank heading keeps the fields visible without a collapse control.
An imported heading sharing a label key with a field keeps that link by the
field's identity. HQ takes the ordinary label from the later physical row and
uses the same generated wording for both controls. The HQ editor applies
the winning label and hint to both rows on save. If a retained source
holds distinct copy before that save, its two authored labels
remain available to their respective editors. Android renders the fields in
the same order.

An imported heading can sit apart from the fields that name it. The
document stores its position relative to a field and keeps the assignment
separately. Web Apps opens each consecutive run of fields under their
assigned heading. A wording edit leaves the physical rows where HQ saved
them. Every row keeps its identity even when two headings read one locale
entry.

A screen with saved headings and no fields keeps its headings for editing and
publishing. Web Apps shows no headings without fields to group. An unfiltered
screen with only headings sends no synthetic query row.

Some saved headings use a different key for their assignment and their
ordinary caption. The heading reads wording from its assignment key. A
field label, hint, error message, another heading or an app translation can
supply that wording. A hidden field's saved hint stays when another row uses
it as a caption. An app translation can supply a hint key even when the
ordinary hint is blank. The wording emitted by a generated Search check stays
with that field's wording unit. If a Web Apps edit would remove the caption
source, the commit gate requires a replacement.
When there are headings, Web Apps also needs every field's saved group key
to identify an actual heading. Android shows the fields in order even when
either lookup fails. HQ's release validator rejects a field with no group key
when any heading is present. Nova reports the field during import.

In a Search field's validation, `.` reads that field's current answer. Nova
keeps the reference by field UUID and publishes the native spelling. Preview
reads the same answer from the live Search draft. Required conditions run
without a current answer node and may refer to Search answers by field.
Both platforms evaluate requirements and checks on seeded answers when
Search opens. An evaluation error can stop the screen from opening. On
submission Android sends the answer without enforcing field checks.
Formplayer stops when a check evaluates a bare `current()` call. A declaration
that includes Web Apps therefore requires an executable check.

The Search prompt has one validation slot on Core. When publication needs
a transport guard, Nova keeps the authored condition and checks both
conditions there. An imported condition keeps its saved message or uses
Core's usual message when its text is blank. Comparing import and export
uses the production guard at the actual field plus the original condition.
The publish review names the added guard at that field. A legacy Name query
can embed the answer in a single quoted literal. The native request fails if
it contains both quote delimiters. That failure belongs to the submitted
value. The import keeps the authored check, including checks of a sibling
answer. The same-app publish keeps the check and adds the disclosed guard
where needed.


HQ emits a Search prompt’s default expression only with Advanced Case Search
enabled. The editor keeps the saved expression with the setting off. Import
records that state on visible, hidden, and address prompts, and keeps the
expression and its references. HQ JSON retains the saved value. Local builds
and Preview skip it when seeding, restoring, or resetting Search answers.
Publish preflight protects the source setting when it affects a retained
starting value.

#### Starting dates on a Search field

A fixed range has two inclusive calendar dates. The editors share one expression slot for its starting value. Fixed dates compile to a single encoded answer that survives the worker’s time zone. Imported calculations can produce a human-readable pair. At the pinned Core revision, `RemoteQuerySessionManager.initUserAnswers` reads it through `DateRangeUtils.formatDateRangeAnswer`. A successful parse uses lenient Java calendar fields and formats the converted midnight in the JVM zone. On parse failure Core retains the evaluated text. Android shows that value and submits it through its query manager. The Web Apps query view decodes the text for its calendars and encodes the visible inputs again on explicit Search. A malformed value can prevent that view from opening. Preview keeps the original answer for an automatic query and identifies the field if Web Apps cannot display it. Its explicit Search encodes every readable piece, including a single date or three dates. Such a value remains visible and replaceable. A simple property criterion refuses an invalid encoded interval. An automatic Search can send an unwrapped value as ordinary property text. Only the saved field’s evaluated answer and its platform’s visible projection may supply a starting answer outside the paired picker.
#### Searches that supply a form

A menu may name its search results independently of whether it offers Search.
The name persists in a menu brought in from HQ, including one whose search is
inactive. A Basic menu that uses a parent selector and a menu nested below another
menu must use an effective name distinct from a supplier with inline Search.
An Advanced form's manual selection does not set the Basic menu's parent
selector, so the default names may coexist on those routes. A child has a parent's results
and search answers only when its physical entry acquired that parent's query.
A structural menu alias contributes no query of its own. A field reference
stores its prompt UUID and, for a parent, its supplier menu UUID. Preview
binds the completed query for the current worker and history entry. A search
form opens from an inline Android result if the worker's phone already holds
the case. If the form entry still needs a claim, Android clears the session
and shows **Session Refresh Required**. Web Apps can post that claim before
form entry. Standalone Search posts from a separate remote request. On Android
the query waits for the worker and supplies its returned cases to the form.
Web Apps supplies both the returned cases and the answers. A form or a
later Search can count one answer for **Search for blank** and zero for a
skipped field. An automatic search keeps an empty starting value as one
answer. Preview reads the same query frame for each platform.

HQ keeps the inline Search setting on an Advanced menu. An Advanced form's
manual choices still open on the restored case lists, including when the
saved Search starts automatically, has excluded prompts, or has defaults.
Its case claim checks the last manually selected case before opening the
form, including a registration that selects a case of another type. A
shared form follows the physical form kind. The Advanced entry supplies
no Search answers or results from that menu's own Search settings. A Basic
entry can still use an Advanced menu as its Search source when it selects
through that menu. The controls a route can actually reach determine which
platforms a builder can declare.

With Case list first, the saved inline setting has no effect on the worker
route. Nova carries it in the HQ source. When Search first or Results first
returns, that setting becomes available again under the route's platform and
dependency checks.

#### A search with no title

`searchScreenTitle: { kind: "none" }` is a search with no title; absent means
"Search". CommCare HQ's Case List page writes `title_label` for every language
on every save, blank where nothing was typed
(`views/modules.py::_gather_and_update_search_properties`); the app string is
that text or empty (`models/case_search.py::CaseSearch.get_search_title_label`),
written into the locale file as a non-breaking space
(`commcare_translations.py::dumps`); and the suite's `<title>` names that locale
at CommCare 2.53 and later (`feature_support.py::enable_case_search_title_translation`).
Web Apps trims it and draws the heading only where something is left
(`formplayer/menus/views/query.js::templateContext`), and Android draws no
search title at all. So Nova writes `title_label` blank for every language and
the `<title>` over a blank locale.

#### Where blanks sort

A sort rule's `blanks` is `first` or `last`, stored only where it differs from
the direction's own, first ascending and last descending. CommCare HQ's sort
rows offer the choice with that default (`sort_rows.js`;
`views/modules.py::_init_new_sort_element`) and copy it to the suite's
`<sort blanks>` (`detail_screen.py::sort_node`). Core reads `first` or `last`,
falls back to the direction otherwise
(`DetailFieldParser.java::parseBlanksPreference`), and places a blank by that
alone, whatever the direction (`EntitySorter.java::getCmp`). Both platforms read
it alike.

For independent calculations, Nova checks the completed edit batch. If a
change to direction and a separate change to blank placement leave an explicit
override equal to the default, the edit is refused before saving. This also
applies when another editor changed the same rule or the author undoes an edit.

#### A date and time on a case

A date and time saved to a case is text, and CommCare HQ rewrites every such
text of a submission to UTC with six fraction digits and `Z`
(`corehq/form_processor/utils/xform.py::adjust_datetimes`,
`dimagi/utils/parsing.py::json_format_datetime`). A phone keeps what it wrote: a
restore sends a case back only where a change came from another sync
(`get_modified_case_ids.sql`). A list orders such a property as text
(`EntitySorter.java::getCmp`), so Nova writes CommCare HQ's own text on the
phone (`lib/commcare/xform/datetimeCaseValue.ts::datetimeCaseValue`): Core
prints a typed date and time in the device's zone with its offset
(`DateUtils.java::getOffsetInStandardFormat`), and
`instant.ts::storedInstantOfText` moves that text to UTC, taking the day before
or after from the written date's own fields, since a day number counts from a
JVM-zone epoch that is UTC's on Web Apps. Stored text is written as it is,
because Core's parse of text with an offset keeps the written date and moves
only the clock (`DateUtils.java::parseTimeAndStore`): a Save to Case row and a
question's `nova_datetime_` sibling each classify their value
(`instantOperand.ts`), and a Hidden Value whose calculate copies stored text
holds that text. For the same reason, wherever Core parses stored text as a
typed date and time on a device (a starting value cast into a node bound
`xsd:dateTime`, a preload among them, `format-date` and `date()`), the text is
first read in the device's own date and clock
(`instant.ts::deviceInstantText`, whole-number arithmetic from the written
fields and Core's own clock and `%Z` for the parsed value), so a form opened on
a case's value and saved unchanged writes the same text back, and Preview,
which evaluates the same printed tree, opens on the same moment. Core's cast
ends by setting the device's date and clock on a calendar, so a moment in the
first of an hour the zone repeats reads as the second whatever text names it.
Nova's case store reads `date()` of a date and time as the viewer's day of the
moment where a device evaluates it, as it reads `format-date`. Core reads a sort text
through `string()` (`Text.java::ensureCacheIsParsed`), which prints a number
past `int` range in a form its number comparator refuses
(`FunctionUtils.java::toString`, `toNumeric`), so a moment cannot be a number
key. Preview and Nova's case store write the same text
(`lib/domain/temporalValues.ts::caseDatetimeValue`), and a list ordered by the
property orders by the moment whichever spelling a row holds.

HQ normalizes datetime-shaped case IDs and relationship targets at receipt.
Core uses the written IDs in the worker's case database. Two spellings of
the same moment can produce two rows on the device and one in HQ. The rows
can have different types and different outgoing links. Nova writes to the ID
HQ receives. Its signed Preview session holds the original IDs, values,
types and links for case lists, Details, selection and later submissions.
That includes ordinary follow-ups and manual or automatic bulk selection.
A fresh restore reads HQ's received identities from Postgres.

A Preview journal is scoped to the Project, app, worker, sign-in session,
device, navigation run and Sync generation. Postgres orders receipts with
their effects. Preview sends the latest acknowledged receipt for that
generation and can recover an earlier committed receipt even if its browser
response failed. Sync starts a new generation. Later responses from the old
generation cannot restore it. Lists use the journal when it contains a
divergent case identity. A case absent from the worker's device remains
unavailable to a typed selector even if the worker knows its received ID.

A signed linked write keeps the device's edge when HQ combined two IDs and
therefore stores a different edge. It compares the physical edge at opening
with the one held in the submit transaction and authorizes both endpoints.
A later edit to the physical edge asks the worker to reopen the form.

The date-shaped ID census uses `scripts/scan-case-id-storage.ts --received-datetime`.
The scan reports aggregate counts, including overlaps between earlier stored IDs
and their received forms. Existing IDs and links must be recovered together.
When two rows would collapse to one received ID, only the original submission
order and content can establish what HQ would have kept. A bulk text rewrite
cannot recover that history.

#### Register when nothing matches

A menu whose forms read the search may offer one registration form from its
case list, shown only after a search completes with nothing found
(`Module.caseListRegistrationForm = { kind: "after-empty-search", formUuid, label? }`,
`lib/domain/menuForms.ts::afterEmptySearchRegistrationFormOf`). The form is the
module's own case type, leaves the menu (no link may target it, it carries no display condition
and no after-submit choice, every menu projection consults `menuFormUuidsOf`),
and its fields read the search's answers through `#search/<name>`
(the `input` leaf, identity-backed like every reference;
`lib/doc/caseListRegistrationForm.ts` plans the form and the carried fields,
and `searchReadDependents.ts` refuses taking the search away while the form
depends on it). A completed search is a context distinct from not-searched and
failed (`lib/session/previewSearchState.ts`: `not-searched | running | failed |
completed {matchCount}` per module); the action is available only for
`completed` with zero matches, and the form refuses a launch without one
(`lib/preview/caseListRegistration.ts`). After submit the worker lands
on Results showing only the case they registered (the module's Search when it
keeps no menu form), mirroring HQ's regenerated frame. The builder authors it
as **When no cases match** on the Search canvas and **How this form opens** in
the form's settings (`components/builder/CLAUDE.md` § Case-list workspace);
the SA and MCP set `case_list_registration` on `create_form` / `update_form`,
which turns on Forms read the search in the same batch.

The registration action owns its ordinary icon and spoken label, sparse
language files and generated App Strings overrides for both ways to offer it.
An empty-search action's files stay on the host's `case_list_form`. The hidden registration form has its own media slots. HQ's archive packages
the ordinary files and an override can select a file supplied by another
ordinary carrier. Web Apps shows the action as a text button. Android's
empty Search remains at the prompt and never opens that list action.

Even a hidden Register button can supply another language's files or a
shared return after submit. **Remove unused Register files** in Module
settings is available only when the app leaves that saved setting out of
the build (`lib/domain/modules.ts::dormantRegistrationMedia`). The edit
clears its file links across languages and keeps its form and return.
Project files remain in the library and every other use stays protected.

Lowering happens only at the CommCare boundary, identically for Preview, local
`.ccz`, and HQ-regenerated output (`lib/commcare/emissionPlan.ts` is the one
derived module sequence both emitters walk). The host module carries HQ's
`case_list_form { form_id, label, post_form_workflow: "case_list",
relevancy_expression: "count(instance('results:inline')/results/case) = 0" }`;
the form itself moves into a synthetic hidden module of the host case type
(`module_filter: "false()"` → `<menu relevant="false()">`,
`suite_xml/sections/menus.py::MenuContributor._generate_menu`; stack pushes
ignore menu relevance, `commcare-core session/CommCareSession.java::performPushInner`).
The Register `<action>` sits on every `*_short` detail, row and tile
(`suite_xml/sections/details.py::DetailContributor.build_detail`;
`features/case_tiles.py::CaseTileHelper.build_case_tile_detail`), with the bytes
pinned to `tests/data/case_list_form/case-list-form-suite.xml`: `<action
relevant><display><text><locale id="case_list_form.m{N}"/></text></display><stack><push><command
value="'m{H}-f0'"/>…<datum id="return_to" value="'m{N}'"/></push></stack></action>`,
no `auto_launch` / `redo_last`, datums copied from the target entry as
`DetailContributor.get_datums_for_action` does (function datums as they are,
selection datums from the host's first menu form). `Action.relevant` is
string-compared to `"true"` and `Detail.get_all_xpaths` ignores it
(`commcare-core suite/model/Action.java::isRelevant`;
`suite_xml/xml_models.py::Detail.get_all_xpaths`), so Nova emits an explicit
boolean comparison and the `results:inline` instance comes from the datum
nodeset. HQ emits that `relevant` only under
`toggles.FOLLOWUP_FORMS_AS_CASE_LIST_FORM` (TAG_FROZEN, domain;
`details.py::DetailContributor.get_case_list_form_action`), which is the
`registration-after-empty-search` project-space capability a direct publish
requires. HQ validates only that the form is a registration form of the search
module's case type (`helpers/validators.py::ModuleBaseValidator.validate_case_list_form`;
`models/forms.py::Form.get_registration_actions`), so the synthetic module
carries the host case type and the emitted form has exactly one `open_case`.
The return frame is HQ's regenerated end-of-form frame for an inline target
under `post_form_workflow='case_list'`: `<create if="count(…return_to) = 1 and
…return_to = 'm{N}'"><command value="'m{N}'"/><query id="results:inline"
value="…/phone/case_fixture/<app>/"><data key="case_type" ref="'t'"/><data
key="case_id" ref="instance('commcaresession')/session/data/case_id_new_t_0"/></query></create>`,
the query child cloned from the target's common datum prefix and no `case_id`
datum (`post_process/workflow.py::WorkflowHelper._get_stack_frames`,
`CaseListFormWorkflow._get_stack_frames / _add_stack_children_for_target`,
`WorkflowQueryMeta.to_stack_datum`; partial in
`test_suite_inline_search.py::test_form_linking_to_inline_search_module_from_registration_form`).
A formless host returns with the host command alone. The XForm declares
`search-input:results:inline` as `src="jr://instance/search-input/results:inline"`
(`post_process/instances.py::search_input_instances`), and `#search/<name>`
emits as `instance('search-input:results:inline')/input/field[@name='<name>']`.
Web Apps is the enforcing runtime: Android never shows a case list on an empty
search response and passes no search-input extra
(`commcare-android …/activities/QueryRequestActivity.java::processSuccess`).
Forms reading the search is itself unavailable on Android, so a menu whose
forms read the search, and its registration from the case list, exist only in
an app that runs in Web Apps only. Nova never emits a session endpoint for a
case list registration form and never offers `respect_relevancy=false` toward
one. `CaseSearch` has removed
`search_filter / search_label / search_again_label / additional_relevant /
dynamic_search` and the `USH_INLINE_SEARCH` / `USH_SEARCH_FILTER` toggles are
gone (`models/case_search.py::CaseSearch`; `models/modules.py::CaseListForm`):
`case_list_form.{form_id, label, relevancy_expression, post_form_workflow}` and
`inline_search / auto_launch / default_search` are the live fields.

#### Register from the case list

The `always` arm of `Module.caseListRegistrationForm` names a registration form of the
module's case type that stays on its own menu, and the module's case list offers it at any
time (`lib/domain/menuForms.ts::alwaysOfferedRegistrationOf`). It is CommCare HQ's
`case_list_form` with a `form_id` (`models/modules.py::CaseListForm`), the Case List page's
"Registration Form Accessible from Case List". Nova writes the block for a form that stays on
its menu, with no synthetic module and no `relevancy_expression`.

**The action.** CommCare HQ's build adds the action to the module's short details when
`case_list_form.form_id` is set. A row list hides the action when the module
shows its forms above (`details.py::build_detail`). A custom tile mounts it
even in Display Only Forms (`case_tiles.py::build_case_tile_detail`).
HQ's editor allows setting the action before changing the menu mode and keeps
the action when the case list is saved again. The named form must hold exactly
one registration of the list's type, counted over its `open_case` and every root subcase of that type together
(`Form.is_registration_form`, `Form.get_registration_actions`). The action pushes the form's
command, its computed datums and `return_to`, the ID of the menu that
displays the host's forms (`details.py::get_case_list_form_action` and
`id_strings.py::menu_id`). The short detail is shared, so the action shows
wherever that list shows. Basic menus can keep Register alongside forms that
open without a case. A form that asks the worker for a case or a standalone
case list entry can still reach it. The HQ picker requires a case-first menu
when initially configuring the button. Its saves and builds retain an existing
button after this changes. Moving the named form into the host keeps its saved
form ID and the action. HQ still looks up and runs the form. Its picker only
lists registrations from other menus. A shortcut uses the source menu's record type and
selection mode while keeping its own button and list layout.

**The return.** Where the form has no after-submit of its own, CommCare HQ writes return
frames that fire only under that `return_to` (`workflow.py::CaseListFormWorkflow`).
`case_list` returns to the host's screen with no case chosen. `default` lands in the host's
menu with the new case chosen, or on the host's screen where the form created none. Where the
form has its own after-submit, CommCare HQ writes no return frame and the worker goes there
from the list too. The arm's `afterSubmit` stays stored and applies again once the form's own
returns to Home (`menuForms.ts::caseListRegistrationReturnOf`). If several saved settings for
the form use the same displayed menu ID, the matching instructions run in module order.
The last frame supplies the active destination. Android keeps earlier frames. Web Apps
reopens the last one. A saved setting on a suppressed row list can contribute a frame
without showing a button.

**What is refused**, each by
`lib/commcare/validator/rules/case-search/caseListRegistration.ts`: a form that is missing
(`CASE_LIST_REGISTRATION_FORM_NOT_FOUND`); a form that is no registration form of the host's
type, or holds more than one registration of it (`CASE_LIST_REGISTRATION_NOT_REGISTRATION`);
a row-list host that shows its forms above
(`CASE_LIST_REGISTRATION_HOST_SHOWS_FORMS_ABOVE`); a host with no
case type (`CASE_LIST_REGISTRATION_HOST_NOT_CASE_FIRST`); and an
advanced host one of whose forms breaks a case-list-module rule
(`CASE_LIST_REGISTRATION_ADVANCED_MENU`, naming that form).

**Advanced menus.** A named form in an advanced menu is offered like any other: its one open of
the host's type outside a repeat is the action's case, and the return frame reads that open's
`case_session_var` (`workflow.py::CaseListFormWorkflow._get_source_session_var`). An advanced host
offers only a registration, since an `AdvancedModule` has no parent selection to follow up on
(`views/modules.py::_case_list_form_options`). CommCare HQ's build holds such a host to six rules
over each form's loads that select no case on their own
(`helpers/validators.py::AdvancedModuleValidator.validate_with_raise`): every form loads the same
case types, loads at least one, each load after the first is indexed to the one before it, the
last is the host's type, every form keeps the last under one case tag, and the last chooses from
the host's own list. `caseListRegistration.ts::advancedCaseListHostBreak` checks them over the
loads Nova's export writes (`advancedSelections.ts::advancedFormLoads`), so a form moved into the
host, or a tag a publish keeps, is refused with that form named. The Register action and both
return frames are HQ's for the shape (`tests/data/case_list_form/case-list-form-advanced.xml`):
the action pushes the form's command and its new case's `uuid()` datum, and the `default` frame
puts the new case into the host's load datum (`case_id_<tag>`).

**A label with no text.** Where a block made in CommCare HQ holds a label that yields no text
in a language, HQ's build writes its fallback words there
(`app_strings.py::_create_case_list_form_app_strings`): in every language where no language
holds text, and in each language whose value is an empty string. The words follow the project
space's FOLLOWUP_FORMS_AS_CASE_LIST_FORM setting: with it on, "Continue To <form name>" (the
form's name as HQ's build reads it in that language); without it, "Create a new Case". A label
Nova writes always holds text: the slot's `label`, else the form's name. The reader of CommCare
HQ's apps reads such a label as the words HQ's build writes for the project space it came from,
in each of those languages (`lib/commcare/reader/menus/registration.ts::emptyLabelText`, from
the reading's `caseListActionsApplied`, through `modules.ts::labelAsBuilt`). A reading asks the
project space for that setting wherever a button's label falls back in some language
(`lib/commcare/hq/caseListActionSetting.ts::sourceUsesCaseListActionSetting`). The reader
records the spelling the first publish writes in its place under the register row
`registration-label-fixed`.

**The button by platform.** Web Apps draws the action's text alone
(`cloudcare/partials/case_list/list.html`); commcare-android draws its image and a button
that plays its audio (`views/EntityActionViewUtils.java`). The platform row
`case-list-registration-media` states it.

### Case tiles

A module's case list is laid out either as a row of columns or as a **tile** — a
grid twelve columns wide with a row for each field it shows, at least six
(`lib/domain/modules.ts::tileRowLimit`), where each Results field occupies a
rectangle. The layout lives on
`caseListConfig.tile` and its presence IS the switch; each column carries its own
`tile` cell (`{x, y, width, height}` plus optional alignment, text size, border,
and shading). Placement is deliberately separate from the case list's two
ordering arrays: a cell is where a field sits on the tile, a sequence is
where it sits in a sequence.

One short detail drives all three tile surfaces. `models/modules.py::Module.search_detail`
deep-copies it for search results, and `caseListConfig.tile.persistOnForms` turns
the same detail into the persistent tile (`detail-persistent` on each datum the
list chooses). Formplayer sets the earliest held such datum's tile on every
response, menus, case lists, searches and forms alike
(`MenuSessionRunnerService.getStepToFrame`), and
`cloudcare/.../formplayer/menus/views.js::PersistentCaseTileView` renders it in a
sticky region, suppressed only inside HQ's own App Preview pane, which Nova does
not target; Android draws the same tile on every screen whose layout holds its
frame, the search screen excepted (`BreadcrumbBarHelper`), and where the frame
names no case its details screen draws the case it shows with the persistent
detail of the datum being chosen (`BreadcrumbBarHelper.loadTile` falling back
to `EntityDetailActivity.requestEntityContext`,
`EntityDetailUtils.populateDetailIntent`, which passes it only beside the
datum's details screen), which Formplayer's details answer never carries
(`MenuController.getDetails`). A search action's results are chosen for its
remote request's `search_case_id`, which names `detail-confirm` and no
`detail-persistent` (`searchSession.ts::buildSearchSession`, as HQ's
`remote_requests.py` writes it), so their details draw no tile until the claim
rewinds the chosen case into the list's own datum. A case chosen on a menu above stays
one of those steps under a submenu of any case type, related or not, since the
frame keeps it (`CommCareSession.findDatumDefinition` reads its datum from the
menu's own entries). Preview follows both
(`lib/preview/pinnedCaseTile.ts`), and `MenuScreensRuntimeTest` holds Core's
own frame walk to the case Preview names, screen by screen, on the
`pinned-tile` document. The case-detail screen's own fields stay a plain field
list.

Nova's free-layout tiles use HQ's `custom` template and per-column grid
fields. Builder presets set those fields directly. An imported
`icon_text_grid` keeps its fixed template and the column identity assigned to
each of its ten slots. A text slot's generated wording belongs to that
Results column even if the stored column format is `invisible`. The slot
prints the heading before the raw value, so a worker-language override changes
the tile's wording without changing the heading saved in HQ's Case List
editor. Image slots do not print the heading. The older `person_simple`
template still has a fixed first-form registration command and separate
worker display behavior.

HQ regenerates a tile whenever `detail.case_tile_template` is set
(`suite_xml/sections/details.py::DetailContributor.build_detail`).

The wire facts that shape the emitter:

- **`<style>` and `<grid>` are one indivisible unit.**
  `commcare-core/.../org/commcare/xml/DetailFieldParser.java::DetailFieldParser.parseStyle`
  runs `GridParser` unconditionally after `StyleParser`, and
  `GridParser::parse` opens with `checkNode("grid")` and then reads all four
  coordinates through unguarded `Integer.parseInt` calls. A `<style>` with no
  `<grid>` is an install-time `InvalidStructureException`; a `<grid>` missing one
  attribute is a raw `NumberFormatException` that escapes the parser's structured
  error path. HQ can emit both (its custom branch guards on `any(... is not None ...)`
  across the four, not `all(...)`). Nova cannot: `TileCell` carries the four as
  required slots of one object, so the partial state is unrepresentable. The
  corollary binds authoring too — alignment, text size, border, and shading are
  reachable only for a placed cell, because they have no wire spelling without
  one. A field is a tile cell iff all four are set
  (`DetailField::isCaseTileField`, against a `-1` unset sentinel).
- **The rendered grid is the occupied extent, not the 12-column canvas.**
  `Detail.java::Detail.getMaxWidthHeight` derives it from the cells, Formplayer
  ships it as `maxWidth`/`maxHeight`, and `views.js::buildCellGridStyle` builds
  `repeat(maxWidth, 1fr)`. A tile ending at column 6 renders six equal columns
  filling the width. `lib/preview/caseTileLayout.ts` is the one projection the
  running list and the authoring canvas both derive from, so they cannot disagree.
- **Named tile headings are part of the value.** HQ's
  `CaseTileHelper.build_case_tile_detail` puts a localized heading and a
  four-per-em space before the value in a text slot. Web Apps' map in
  `menus/views.js` reads the first Address field. Android's
  `EntityMapUtils` tries locations in field order. Both consume that full
  string, so a heading can prevent a marker. Android expects `geo_points`
  for a points layer and ignores the named template's `geo-points`. A link
  keeps its visible label even when a separate field sorts by its address.
- **The 12-column cap is Nova's own.** CommCare Core has no column-count
  constant, and HQ has no server-side grid validation at all — its only
  enforcement is a Knockout dropdown range, and its parity assertion
  (`tests/test_suite_case_tiles.py::SuiteCaseTilesTest.test_case_tile_column_count`)
  lints only the two shipped named templates and never sees a `custom` tile.
  Nova enforces 12 columns itself, plus no-overlap and full coverage, in
  `lib/commcare/validator/rules/case-list/caseTileLayout.ts`.
- **The rows are the rows HQ's own pages keep.** The Case List and Case Detail
  pages offer a cell's start row and height from `max(columns + 1, 7)`, the
  columns being that screen's non-filter columns and, on the case detail, its
  tabs (`details/bootstrap5/screen.js`, `caseTileRowMax`; `column.js`,
  `tileRowOptions`, `tileHeightOptions`), each a Knockout `value` with
  `options` and no `valueAllowUnset`, so a stored start the page does not offer
  comes back as row 1 and a height it does not offer as 1, and the page's next
  save writes that (proof 4 over `targeted-tile-row-bound`). So a cell's bottom
  edge may reach `max(fields, 6)` (`tileRowLimit`; `resultsTileFieldCount`,
  `detailsTileFieldCount`), and a tile of more than twelve fields is taller than
  twelve rows, which both runtimes draw to its last cell. A field or tab that
  leaves a screen takes a row with it, so the batch that removes or hides it
  fits a cell below the new bottom back in (`lib/doc/detailFieldVisibility.ts`,
  `fitTileCellIntoRows`); the reader refuses a cell below the rows the page
  offers (`custom-tile-cell-below-the-rows-hq-s-page-offers`).
- **Vertical alignment is authored in Nova's words and emitted in the wire's.**
  `top` / `middle` / `bottom` emit as `start` / `center` / `end`, because
  `views.js::getValidFieldAlignment` silently rewrites anything outside
  `constants.js::ALLOWED_FIELD_ALIGNMENTS` (`start`, `end`, `center`, `left`,
  `right`) to `start` — HQ's own shipped `icon_text_grid` template emits
  `vert-align="top"` and its renderer ignores it. A clean instance of the wire
  binding where HQ's authoring shape does not.
- **Border and shading are a tile-wide switch at the runtime.**
  `views.js::buildCellLayout` computes one `borderInTile` / `shadingInTile` over
  the whole tile; if any cell asks for either, every cell changes layout mode.
  Nova's renderer reproduces that rather than reading the flags per cell.
- **Every placed cell states its text size.** HQ's Case List save writes
  `medium` into a cell that holds no size, so an absent size is a state the app
  cannot keep: a cell is born `left`, `top` and `medium` (`tileCell()`), and
  the emitter writes `horz-align`, `vert-align` and `font-size` on every cell.
Emitted bytes are asserted against HQ's own fixtures —
`suite-case-tiles.xml` for the `<style>`/`<grid>` shape,
`case-tile-case-detail.xml` for `show-border` / `show-shading`, and
`case_tile_pulldown_session.xml` for `detail-persistent`.
`lib/commcare/CLAUDE.md` (§ Case-tile emission) owns the emitter detail.

### Detail tabs and case context above a form

Each Details tab has a UUID, localized title and first visible column UUID. All visible
columns belong to exactly one contiguous tab. HQ stores physical offsets and creates
one child detail for each span. Nova derives offsets from the current Details order.
HQ gives a group no ID. During bring-in, its least external member key identifies
it across title changes, moves and reordering fields within the group.
A tab's condition reads the selected case. HQ collects instance declarations from
the entry, its query, referenced detail fields and row sources. A condition alone
cannot introduce a fixture. Nova checks the routes that open a tab, including
standalone search and another menu's expanded context. The compiler checks each
condition's instance ID and source against the finished entry. Its optional row source selects either
open children through the parent index or a typed collection of cases, table rows
or places. Each field in that tab reads its displayed row. A direct table column
keeps its identity when the table column is renamed. Hidden ordering fields on
an ordinary data tab use ascending text order in physical order. Duplicate wire
fields take the last position assigned to their first occurrence.

A plain calculated column can select values of different scalar types.
HQ binds the chosen value as `$calculated_property`. Core renders its text
for that row. Preview preserves the selected value's class until the output
boundary so a number, a day, a Boolean and a text code each keep their own
spelling. A device list filter uses the class directly. A Boolean decides
membership, a number tests the position before sorting and paging, and text
does not select a row. A separate sort formula retains its own type rules.

A calculated column can read the app’s language value. HQ binds the column’s
`$lang` variable to `lang.current` in its built locale table. Ordinary
calculated fields and their sort expressions read the selected language’s
stored override or its wire code. Nova keeps the overrides in **Languages**
and Preview reads the same value for each calculated list or Details field.
The session’s language code remains a separate read. HQ’s translated-text
column format binds its own named text pieces.

Results supports either a custom grid or the complete ten-position arrangement
defined by the native reader. On an independent Details grid, cell coordinates
belong to the Details field UUID and can differ from its Results placement. Web
Apps draws this grid. Android's long-detail adapter draws labeled rows. Fields
from distinct tabs at the same grid row require an advanced menu when its
case selections and existing placement allow it.

A form can retain a chosen case using another menu's Results tile, the local
persistent tile or a one-line expression. The source menu supplies the display.
The selecting menu and its chosen case still supply the record. A pull-down
uses the source's long detail, with the local persistent tile's detail as a
fallback. It opens the form directly and shows Details when the worker expands
the context. Project compatibility checks the capabilities required for the
selected layout and line. The source reader keeps a reachable local fallback
and reports a dangling or incompatible source at the selection that needs repair.

### Android Preview handoff

Android Preview can send a form action or case-list lookup to the Nova companion
on Android. The browser is signed in to the app’s Project. The server verifies
that the saved app still declares the action and named inputs and outputs. A link
carries a one-use launch claim in its URL fragment. Android verifies the App Link
against the companion’s signing certificate. The companion exchanges the claim
for a separate return credential, then invokes Android’s activity-result
interface with the authored payload. The external app receives neither
credential. The server stores credential digests and authenticates the reply by
possession of the return credential.

Android evaluates the lookup arguments as it opens the case list. Its current
command determines the entry and menu declarations and can belong to another
menu that asked to choose a parent. A completed query or a selected-case
collection can add an instance through the session frame. Preview uses the
same suite declarations, then loads the selected worker's fixture data through
its signed session. A missing instance faults when an evaluated expression
reads it. An earlier argument replaced by another argument of the same name
and a branch Android never evaluates require no data read.

A match key runs in its own case row context. Core binds a path through the
same instance to the row's unbound positions. A predicate on a step supplies
its own position or filter. With two cases in an inline query, an unfiltered
count of that instance can send two before case selection and return one
when calculating each row’s match key.

The browser reads the reply for the app, Project, signed-in session, Preview run
and invocation frame that opened it. The form checks the invoking question and
repeat row before applying returned answers. A returned file can be staged only
for a mapped capture field at its authorized repeat path. The companion opens
files it can read on the device and streams them to the ordinary attachment
upload boundary. A usable write includes the confirmed attachment identity. A
cancellation keeps the current answers and list state.

A text lookup scans the case list available to that worker, including cases past
the visible page. A keyed reply ranks matching cases in received order and keeps
the distinct returned keys for the form’s opening context, including keys the
case list could not resolve. An empty keyed reply supplies a count of zero. Web
Apps opens the ordinary list. A browser without a device handoff can show the
lookup requirement or use the form’s sample answer controls.

A form can read the ordered results from its opening frame. With no reply,
the session entry is absent. Counting the entries returns zero, while a
scalar read can fail when evaluated. A condition can guard that read and
supply a fallback on an ordinary list route. A branch that establishes
exactly one entry can read that entry without a position, even if either
of two lists could have supplied it. When a named opening value shares
the native session entry, it precedes the companion results. Nova exposes the
result as ordered text in that case. A named opening value by itself is
available by name. Signed Preview resolves the entry from the active frame
and keeps the distinction between an absent entry and a returned zero.

Android displays lookup scores with a named or blank column heading. A saved
blank translation map entry produces a locale element that Core can install.
HQ emits a header without a text element when the whole map is absent or
empty. Core refuses that build. Nova emits a map for the enabled column even
when every language has a blank heading.

An evaluated companion argument can read the worker session when the Android
list's opening command or menu loads it. HQ keeps the argument without adding
the session instance for it (`post_process/instances.py::
InstancesHelper._get_all_xpaths_for_entry` scans a detail's fields, never its
lookup). A field's template is scanned, so a calculated column that reads the
session makes HQ declare it on every entry that asks for the list
(`tests/data/suite/suite-case-detail-instances.xml`). Where a list's lookup
sends a session read and nothing else on a route into the list loads it,
Nova writes one more stored column, generated and stored nowhere in the
document (`suite/case-list/lookupSessionColumn.ts`): hidden on both screens
(`detail_screen.py::Invisible`), last, blank text read from the session,
`substr(instance('commcaresession')/session/context/userid, 0, 0)`. Blank,
because a worker's search text is matched against every field and a blank
one is skipped (commcare-core `util/EntitySortUtil.sortEntities`); last, so
no authored column's position, header id or positional sort element moves.
The HQ JSON and the local suite both carry it, so Nova's archive, HQ's build,
the Search results list HQ copies from the short detail and Preview's
callout scope all load the session. The reader drops the column where the
emission of what it read writes it again (`reader/caseList/
lookupSessionColumn.ts`), so a publish reads back as the document it was, and
a column of that shape HQ holds where Nova would write none stays a column.
A list with a tile layout gets no column, so the commit gate refuses that list
for an app that runs on Android
(`validator/rules/case-list/caseListDeviceLookupSession.ts`, through the
shared `hq/lookupArgumentSession.ts`, asked of the suite Nova's build ships).
A named tile holds no lookup at all: HQ
replaces the list's detail with the tile's template, which carries no callout
(`suite_xml/features/case_tiles.py::CaseTileHelper.build_case_tile_detail`),
and Nova's schema refuses the pair. On a custom tile, a column with no cell is
one HQ's Case List page does not keep: a save gives it a cell over the top left
of the tile (`menus-and-case-lists/custom-tile-column-with-grid-null-unplaced`).
Web Apps ignores the lookup. Where a custom tile needs the session column,
the reader offers Web Apps only. For a plain list the reader checks the
source routes (`reader/caseList/details.ts::lookupSessionStatus`) and the
suite the accepted document will generate. If publishing adds the hidden
column, review lists the change and the effect on what the companion can
receive. The same check runs after a save in HQ removes the column.
The pinned Android proof checks the companion argument on the same app
after publishing, an HQ editor save and a later Nova edit.

A child lookup can read earlier identification results in its arguments and
in the expression that matches returned keys. Android supplies counts in
selection order. A selection without a response contributes no count. The
signed Preview request verifies earlier receipts against the worker, app,
run, and selection sequence before evaluating the child result. When the
child expression depends on those counts, its receipt also binds them to
the current call. The Basic and Advanced HQ sources exercise the same
calculation edit in signed Preview and an installed Android app.

Unclaimed and unreturned requests expire after five minutes. The browser retires
settled form and text lookup handoffs. Completed keyed lookups retain a scoped
receipt for up to 24 hours so a form opened from that list can read the result.
Issuance and the capture cleanup job reclaim expired rows in bounded batches.
Moving the app, signing out or removing Project membership invalidates outstanding
device credentials.

The installed Android Preview host keeps the worker screen in a foreground
Android activity. A browser connection starts with an app ID and the hash of
a private verifier generated on the device. After the signed-in browser
confirms the connection, a one-minute grant returns via the verified App Link.
The host redeems it once with the original verifier. Nova checks the session
and Project access before it attaches the signed session to the host’s
same-origin WebView. Android Preview can then start an automatic case-list
lookup as the worker enters the list. Android invokes the same companion
action used for a manual lookup. Nova signs the reply for the invoking
Preview frame.

For a release, sign `app.commcare.nova.androidpreview` with the intended
distribution certificate and configure its public SHA-256 fingerprint as
`NOVA_ANDROID_PREVIEW_CERT_SHA256` for the Nova app service. Set
`NOVA_ANDROID_PREVIEW_INSTALL_URL` to the HTTPS distribution page for the
signed companion. Verify that `/.well-known/assetlinks.json` returns that package and fingerprint without a
redirect, and that Android opens `/android-preview/open` in the installed release
APK. Then run a synthetic form return and list lookup before distributing the
companion. The emulator proof builds a separate debug handler on a loopback
origin. The debug handler stays outside release APKs. To suspend device handoffs,
withdraw the companion from distribution, clear its public association, and
restore the last verified app release if needed. The handoff rows expire through
the existing cleanup job. Confirmed files follow the ordinary attachment retention
and recovery policy.

### Grouped case tiles

A tile can also GROUP its cases: `caseListConfig.tile.grouping` carries an
`identifier` (a case-index name accepted by XML and the worker's XPath lexer,
including periods, hyphens and supported Unicode letters) and `headerRows`.
The group key can be the target ID, the
recorded target case type, or the recorded connection kind. A wildcard considers
all direct connections. Filters and one-based positions apply in order, so a
filter before a position chooses among matching connections and one after it
can discard the chosen connection. Connection filters can match text exactly
or by prefix, suffix or substring. A comparison can use another connection
value, literal text or a join. A connection filter can also read a property,
attribute, or named sibling connection on the case carrying that connection.
The sibling can supply its target ID or one of its attributes. Core unpacks a missing leaf as
empty text. Counting the leaf still distinguishes an absent value from a
saved blank. The list and the opening value evaluate those reads on the
same case. A conditional applies only its selected test.
HQ's restore writes the index names in
lexical order. Core truncates fractional positions toward zero. The list reads
one key per case and stops if the selector returns multiple values, even if
their text is the same. Unindexed Web Apps Search leaves the relationship
attribute off child connections, so those connections contribute no value
when the key is the relationship. The
form-entry companion can collect distinct keys across selected records. The case list and its
form session read the same index attribute when a key is selected. Grouping lives INSIDE the tile
layout, so "a group on a detail with no tile" is unrepresentable rather than
merely rejected, and turning the tile off clears the grouping in the same write.

A connection name can use a Unicode letter the pinned worker accepts.
Web Apps and Android use different character tables. If the name is
available only in Web Apps, the app needs a Web Apps declaration. Android
still parses the grouping even when it displays each case as a separate tile.

A tile may select a named connection or choose among all direct connections.
Position tests run in the order the builder sets them, starting again at one
after a filter. A condition keeps each match. A numeric calculation selects
a connection only when the truncated result equals that connection's
position among the remaining candidates. Preview's grouping query and
connection count use Core's binary64 arithmetic and comparison rules.
The displayed group and the value passed into its form use the same connection. A wildcard needs to resolve to at most one connection for
each case.

Nova emits `<group function="string(./index/<id>)" header-rows="N"/>` on both
short details, `m{N}_case_short` and the deep-copied
`m{N}_search_short`, because
`suite_xml/features/case_tiles.py::CaseTileHelper.build_case_tile_detail` gates
on `detail_type.endswith('short')` — plus a companion
`<datum id="<caseDatumId>_parent_ids">` on every FORM entry that loads a case
(`suite_xml/sections/entries.py::EntriesHelper.get_case_datums_basic_module`
adds it only under `if form:`). HQ JSON writes the same thing as
`case_tile_group`. The native proof in `proof/native/` imports Nova's
actual export and regenerates its details with HQ's `DetailContributor`;
Core's `SuiteParser` reads both paths. Child order is not a runtime constraint:
Nova appends the group last, while HQ can put the Search action after it.
`header-rows` is always written, because the client falls back to `1`
(`DetailGroupParser::ATTRIBUTE_NAME_HEADER_ROWS`) while HQ's model defaults to
`2`.

Three facts shape everything above the wire:

- **The header/body split is a cell's START ROW alone.**
  `cloudcare/.../formplayer/menus/views.js::CaseTileGroupedListView.initialize`
  computes `isHeaderRow = (y) => y < groupHeaderRows` and never splits a cell, so
  a field crossing the line is drawn wholly in the heading, from the group's
  first case. Zero draws only the body, and a heading covering every occupied
  row draws only the heading. A negative depth keeps the server's group order
  and gives every case its own selectable tile. The editor accepts the signed
  integer range Core reads. A Search Only or Address cell retains its zero-width
  format and its grid placement. Web Apps displays its saved value as Markdown
  in the body, and hides it in the heading and in ungrouped tiles.
- **A group is ONE choice, and it opens the group's first case.** That same
  `initialize` clones the models and removes every non-first one from the
  rendered collection, and
  `templates/cloudcare/partials/case_list/tile_grouped_item.html` gives the body
  rows no id, no checkbox, and no click target. Nova reproduces exactly that and
  says so where a worker sees it and where an author turns grouping on, rather
  than inventing a per-row selection the device does not have. Formplayer
  filters before it groups (`EntityScreenHelper.java::initEntities`), so under
  the list's filter a group's first case is its first match, and the groups
  stand in the order of those matches. Preview makes its cards from the rows
  that remain by the same rule (`lib/preview/caseTileGrouping.ts::tileGroupCards`).
- **Cases with no such connection all land in ONE group.**
  `commcare-core/.../cases/entity/NodeEntityFactory::getEntity` evaluates the
  function to a plain `String`, which is `""` for them, and the clustering map
  takes it as an ordinary key. The commit gate cannot speak to that — it is case
  data, not document structure — so the authoring surface MEASURES the population
  and states the consequence (§ *What the commit gate may read* in
  `contracts.md`).

The clustering runs in SQL, between the user's sort and the page window, because
that is the only place it can: `CaseStore.queryGrouped` reproduces
`EntityScreenHelper::groupEntities` (first-appearance ordinal, members in
post-sort order) and
`formplayer/.../beans/menus/EntityListResponse::getEntitiesForCurrentPage`
(boundaries on adjacent keys) in one four-level window statement. Its window
counts GROUPS, so a page holds whole groups and however many cases they carry —
the platform's own row-unboundedness, reproduced rather than clamped.

The group key is narrowed to a case index, which is Nova's choice and not a
platform rule: `DetailGroupParser::parse` accepts any parseable XPath and a
shipped fixture groups by `string(case_name)`. A heading drawn from the group's
first case is only honest when its value is invariant across the group, and an
index is the only key Nova can statically prove invariant. Property-keyed
grouping, a synthetic "ungrouped" bucket, clickable-icon endpoints, the
multi-select `instance-datum` variant, and long-detail grouping all stay out.

Grouping renders on Web Apps only. `commcare-core` parses `<group>` and
evaluates its key, but the only consumers are `EntityScreenHelper` and
formplayer's `EntityListResponse`; nothing in `commcare-android` reads it, so on
Android a grouped list is an ordinary tile list.

### Carrying a column without showing it

`width="0"` on a short-detail `<header>` and `<template>` is CommCare's own
reserved spelling for a column the list carries but does not display — not a
Nova convention and not a hack.
`commcare-core/.../org/commcare/suite/model/Style.java::Style(DetailField)`
records it in its own comment ("`'0'` is reserved for hidden (Search) fields")
and defaults an absent width to `-1` precisely to keep `0` free for it. Both
Web Apps tile templates honor the contract explicitly, branching on
`styles[index].widthHint === 0` to render the value inside a `d-none` wrapper —
`cloudcare/templates/cloudcare/partials/case_list/tile_item.html` and the
identical branch in `tile_grouped_item.html`, so grouping inherits it unchanged.

This is what lets Nova's zero-width sort carrier work on a tile with no special
case: the field occupies no cell (its `-grid-style-N` class has no rule, because
`views.js::buildCellLayout` filters null tile entries before building the style
block, and `formplayer-common/grid.scss::.box` adds no box size), and the
ordering still applies because the runtime sorts entities before it draws them.
Ordering by a field workers never see behaves the same on a tile as in a row of
columns.

**That only holds because a hidden column contributes no cell to any surface**,
and that refusal is load-bearing rather than incidental. A hidden column keeps
its stored cell — hiding and unhiding restores the drawing — so without the
refusal a carrier that retained a placement would emit a complete
`<style><grid>`. All four coordinates set makes it a tile cell by
`DetailField::isCaseTileField`, at which point it claims a real `grid-area`,
enlarges the extent `Detail.getMaxWidthHeight` computes across every field, and
joins the tile-wide border/shading switch — while its `width="0"` content still
renders inside `d-none`. The visible consequence is a tile silently widened, or
every cell boxed, by a column no worker can see; and the overlap rule cannot
catch it, because that check deliberately walks only the columns the tile shows.

**The decision therefore has exactly one home**:
`lib/domain/modules.ts::tileCellFor` answers "does this column hold a square?"
and every emission path calls it — the suite emitter
(`suite/case-list/columns.ts::tileStyleChildren`), the HQ JSON writer
(`hqJson/caseList.ts::applyTileLayoutToShortDetail`), the preview
(`lib/preview/caseTileRendering.ts::tileResultsColumns`), and the SA read
surface. Paths agreeing by hand is not an invariant, it is a coincidence with
a short half-life; `lib/commcare/__tests__/tileEmissionParity.test.ts` asserts
the agreement directly on one document carrying that exact shape, and the
suite fuzz generates hidden sort carriers that retain their placement.

The validator's visible-only overlap walk is sound **only** while that predicate
governs every path; a new delivery path or renderer must call it rather than
re-derive it.

The fact reaches past tiles. Any column that must ride the detail without being
shown — so its value is available to sorting, to a calculation, or to a later
surface — uses this shape rather than being dropped from the detail.

### Where an app runs

An app declares Web Apps, Android or both (`appSettings.runsOnlyOn`, absent
for both, which a new app declares); nothing infers it from a feature.
`lib/domain/platforms.ts::PLATFORM_FEATURES` states, per feature, whether each
platform runs it, ignores it, cannot run it or runs it differently, held to the
surface manifest's readings by `platformFeatures.test.ts`. A feature one
declared platform cannot run is refused at the commit gate: a structural use as
`PLATFORM_FEATURE_UNAVAILABLE`, an expression leaf by the checker's
`platform-unavailable`. A date-and-time question is unavailable in Web Apps,
whose client has no entry for it (`entries.js::getEntry`); the builder splits
it into a date question and a time question joined by a Hidden Value
calculated by the clock-keeping date, which Core holds as the same
`DateTimeData` (`lib/doc/datetimeSplit.ts`). A CommCare Connect app runs on
Android only, because no Connect worker can sign in to Web Apps.

### Question display and worker input

Question settings are properties of the question in the blueprint. The field
kind declares its available keyboards, choice layout, capture behavior and
other settings. The mutation and export gates check the combination against
the writer and both workers. For example, West African phone numbers can
keep their leading zero in a text answer, and a civil date picked with the
Ethiopian calendar saves as the same ISO date as an ordinary date question.
An unanswered Android date widget shows the device's local civil day. The
instance takes that day when the worker leaves the displayed screen or
submits it. Gregorian with a clear button can send an empty answer. A new
visit constructs its picker from the stored answer again. Web Apps sends a
date only after the worker chooses one.

CommCare's form editor determines the question type from the complete
appearance of a control. Web Apps matches individual words and sometimes
their position, while Android uses several whole-string and substring
comparisons. The adapter in `lib/commcare/xform/readDisplaySettings.ts`
compares a candidate spelling with the source on the same control, including
both choice widgets, keyboard and editor type. A picture may collect a
signature in Web Apps and a photograph on Android. A searchable single-choice
question can use a different match rule on each platform. Their blueprint
values describe those behaviors, so moving the question or changing the text
keeps its display and saved answers.

Web Apps displays an ordinary group's collapsible header, border and row
width. A group with a directly nested repeat can distribute its repeated
rows across a line. Core's wrapping group around the repeat transfers its
label only. An ordered channel stores a name and a returned property. Web
Apps delivers a selected address or filename within the current form and
nearest concrete repeat, using each receiver's own choice labels.

### Media

Assets are Project-scoped: bytes in GCS, a metadata row in Postgres, and
`project_id` set authoritatively at upload as the only access gate. Attach- and
export-time verdicts, the export budget, the wire manifest, and the deletion guard
live in `lib/media`. The manifest filters a document's referenced ids to the
Project, which is also the exfiltration-via-compile defense — a foreign-Project
reference resolves to `MEDIA_ASSET_NOT_FOUND` rather than being emitted. This is
authoring media (menu icons, field images); a worker's own captures are the
attachment questions below and never enter this library.

Each media asset stores the variant its bytes are (`media_assets.media_format`,
`lib/domain/multimedia.ts::MEDIA_FORMATS`). Upload accepts a variant that plays
on at least one platform and that HQ types and stores as its kind; a reference
is accepted only where its file plays on every platform the app declares, held
at the commit kernel's media admission on every editor and at the export
boundary (`MEDIA_FORMAT_NOT_PLAYED`).

### Attachment questions

Five capture kinds — image, audio, video, signature, and file — carry a label,
hint, `required` and `relevant`, and a case operation's write can save a link
to the captured file.
`captureFieldKinds` (`lib/domain/fields`) is the single home for which kinds
are captures; the reference-slot applicability groups, the capture-only
destination shape, and the wire emitter all read it. Each emits `<upload ref mediatype>` over a `<bind
type="binary">` and nothing else — no suite entry, no app-level declaration
(fixture: `form_preparation_v2/attachment.xml`).

**The `mediatype` is a closed four-literal enum with no fallback, and the
emitter makes an unmatched value unrepresentable rather than checking for one.**
`XFormParser::parseUpload` matches with literal `String.equals` against
`image/*`, `audio/*`, `video/*`, and `application/*,text/*` (comma, no space).
Anything else leaves the control at `CONTROL_UPLOAD`, `entries.js::getEntry`
falls through to `UnsupportedEntry`, and that constructor **sets the answer** to
the literal string `Not Supported by Web Entry`, which then submits. The failure
mode is silent bad data, so `UPLOAD_MEDIATYPE_BY_CAPTURE_KIND`
(`lib/commcare/xform/captureUpload.ts`) is a total table over the capture kinds
into a four-member literal type, and a new kind fails `tsc` until it names one.

Signature is its own Nova kind emitted as `image/*` plus
`appearance="signature"` — the wire collapses it onto the image control and
`entries.js::getEntry` splits it back apart on that appearance, but every
worker-visible property differs. `appearance="face"` stays out: Vellum authors it
and it is inert on both runtimes Nova targets. `jr:imageDimensionScaledMax` stays
out for the same reason — `UploadQuestionExtensionParser` is registered only by
`commcare-android`, so Web Apps does no downscaling and uploads the picked bytes.

File attachments are a first-class Web Apps kind (`entries.js::DocumentEntry`,
accept list `.pdf,.xlsx,.docx,.html,.txt,.rtf,.msg`) with full receiver support,
and they carry one asymmetry stated where the author picks the kind:
`CONTROL_DOCUMENT_UPLOAD` appears nowhere in `commcare-android`, so
`WidgetFactory::createWidgetFromPrompt` falls to `StringWidget` and a worker
there types free text into a `binary` node.

Nova writes no `build_spec`: HQ ignores the one a create or an update carries,
gives a new app the project space's default CommCare version, and never changes
it on an update. Publish reads the target's `build_spec.version` from the app's
source and stops below 2.57 (`lib/commcare/versionFloor.ts`), saying how to
raise it in CommCare HQ. A local `.ccz` states the same floor in its profile
(`requiredMajor`, `requiredMinor`).

`FORM_TOO_MANY_ATTACHMENTS` rejects a form whose **non-repeating** capture
questions exceed `MAX_FORM_ATTACHMENTS` (50). Formplayer counts at submit time
over the session media directory (`FormSubmissionHelper::getMultiPartFormBody`,
before any per-file logic) and the whole submission aborts, with no worker-facing
way to shed a file — so a form past the cap is a dead end once fully answered.
The walk stops at a repeat deliberately: a capture there produces one attachment
per iteration and the worker chooses the count, so no authoring-time number
bounds it, and counting the template once would imply a guarantee the check
cannot make.

**Capture wording names what is captured, never how.** Web Apps has no camera,
microphone, or recorder anywhere in cloudcare: `entry_file.html` binds only
`accept` on its file input, and `getUserMedia`, `MediaRecorder` and `capture=`
occur nowhere in it, so every kind but signature is the OS file picker there,
while CommCare Android takes a picture, records sound and records video. The
capture kinds' `saDocs` name what to capture, the platform table's notes say how
each platform captures it, and Preview plays each platform's controls
(`lib/preview/platform.ts`, the `capture` rule).

**A capture reaches a case as a `capture-link` write, and the case update names
a node the capture question is not.** A capture's answer is the submitted
file's name, so the answer can never BE the case value; the write's value is
`capture-link(#form/<question>)`, a link to the file, built as
`if(<capture> = '', '', concat('<origin>/a/<domain>/api/form_attachment/v1/',
/data/meta/instanceID, '/', <capture>))`. Where the write takes a basic slot,
the address is a SIBLING node (`lib/commcare/xform/captureUrlNode.ts`), which
`formActions.ts` then names as the update's `question_path`; a Save to Case row
has no sibling and calculates the same address over the capture where the row
reads it (`lib/commcare/xform/caseOps.ts`). The sibling follows the capture's
relevance: a hidden capture emits no update, preserving the old case link; an
active blank capture emits a blank property. `capture-link` stands only as a
write's whole value (`lib/domain/expression/profiles.ts`,
`captureLinkWholeValue`), and capture answers are never preloaded from case
properties, since an old address is not a filename in the current submission.

That indirection is the unit's whole reason for existing.
`xform.py::CaseBlock.add_case_updates` routes an update into an `<attachment>`
block whenever its question path has an `<upload ref>` in the body
(`::is_attachment`) and consults no toggle, while
`update_strategy.py::_apply_attachments_action` drops that block on a stock
project space. Pointing the property at the capture question therefore writes
nothing, silently. Nova writes no case attachment, so no case property is an
attachment slot.

The origin and project space arrive already resolved from the app's deployment
record (`lib/deployment/attachmentTarget.ts`, de-duped on `(server, domain)`
because the three CommCare installations can hold same-named project spaces);
a publish uses its own target authoritatively. With no single answer the node,
the bind, and the case update are all withheld, and the download says so
through `lib/publish/exportAdvisories.ts`. A link to a captured file is refused
as a case's name or external id (`CAPTURE_CASE_WRITE_STANDARD_PROPERTY`),
because CommCare keeps those as the case's own values rather than links.

A `capture-link` write contributes one semantic requirement to Nova's
project-space compatibility gate: **Links to captured files** is required or a
worker cannot open the stored link. Nova checks that capability before
publishing to a concrete target without exposing the underlying HQ settings.

**A `link` column renders a property holding an address as something a worker
can open.** `<template form="markdown">` over
`if(<field> = '', '', concat('[<linkText>](', <field>, ')'))`, and
`format: "markdown"` with `useXpathExpression` on the HQ JSON, so an
HQ-imported app and a local `.ccz` agree. Two CommCare limits ride with it and
are stated wherever the kind is offered: `linkText` is ONE string for every app
language, because `detail_screen.py::Markdown` inherits the base `variables`
(`$lang` only) and has nowhere to carry a translated label; and the cell is a
real link in Web Apps only, because `Style.getDisplayFormat()` has no callers
in commcare-core or commcare-android and `EntityView` branches only on
image/audio/graph/address/callout, so Android shows the raw markdown text.

### Attachments a worker captures

A worker attaches files in the running preview, and they ride the submission.
The lane is `form_attachments` plus two GCS prefixes — **never `media_assets`**:
a captured photo is data, not an authoring asset, and a row in the library would
surface it in the media picker, count it against the export budget, and make it
deletable through the library UI. CommCare's own model agrees, keeping staged
capture bytes under the form session and disposable.

The acceptance lifecycle is
`pending → staged → preparing → prepared → submitted`; Clear or expiry sends a
`preparing`/`prepared` row through `discarding` instead. A form answer may name
an attachment only once it is `staged`, because a `pending` row's object may
never have been PUT. Bytes take the media lane's initiate → signed-PUT →
confirm shape so they never travel through Cloud Run. Two tenancy axes:
`project_id` is the tenant, matching case rows, so every member of an app's
Project sees the same submissions; `created_by` is narrower and scopes the
writes, because reservation is keyed on a client-minted `entry_key` — without
it a co-member could reserve or delete another member's in-flight attachments.

**Names are server-minted and derived from nothing about the question** — not
the field id, not the node path, not the repeat index — because
`MediaHandler.kt::saveFile` is not either, and a field-derived name would
collide across repeat instances exactly where CommCare's does not. Nova cannot
produce CommCare's trailing-dot edge (`<uuid>.` from a filename with no
extension), since an unrecognized extension is rejected before an id is minted;
a consumer must still not assume a capture answer splits on a dot, because a
submission that went through Formplayer can carry it.

**Accepted means the bytes are already durable.** Before any case effect, the
server builds capture authority from the authorized committed document and
moves the selected rows to `preparing`; a row reaches `prepared` only after
its bytes are verified at a durable key outside the staging TTL's reach
(`lib/db/CLAUDE.md` owns the copy-and-verify mechanics). The case-store
transaction independently
requires every selected row to be `prepared`, applies every case effect, and
stores the replay result atomically — a case failure rolls back to `prepared`,
a matching retry returns the stored result, and a different payload under the
same entry key is rejected. The client emits the intent with
`attachments: []` even when the current projection is empty, so replay
protection still runs after a worker clears an answer, a condition hides it,
or a repeat removes it. There is no cross-system interval in which external
bytes exist without a DB recovery record, and no post-commit attachment await
can make an accepted form appear failed. The Project move protocol blocks
whenever capture rows or submission intents exist, because no partial move may
strand their rows or bytes in the source tenant.

Nova diverges from the platform in exactly two places, both toward correctness:

- **Only named attachments ride the submission.** The real runtime enumerates
  the session media DIRECTORY, not the answers
  (`FormSubmissionHelper::getMultiPartFormBody`), so a deleted repeat
  instance's file still uploads, still consumes one of the 50 slots, and lands
  in HQ referenced by nothing.
- **Clear and replace touch the answer first, bytes second.** The runtime does
  the reverse and strands a required question naming a file it just deleted.

Retention has two traffic-independent mechanisms with deliberately different
authority. The GCS lifecycle TTL reaps ordinary staged and browser-abandoned
source bytes even if the app receives no traffic, but GCS-only policy cannot
atomically distinguish a DB-accepted submission — so an accepted generation
must first live at a durable prefix the lifecycle never matches. A scheduled
bounded worker (a Cloud Run Job every five minutes, collapsed to one active
worker by a session advisory lock) owns the cross-system
`preparing`/`prepared`/`discarding` recovery and the row expiry sweep.
`lib/db/CLAUDE.md` owns the worker, IAM, and bucket-policy detail;
`lib/preview/CLAUDE.md` owns the client capture queue, retarget recovery,
signature draft, topology-move, and write-authority mechanics.

Clear and Replace carry no confirmation on the picked kinds, deliberately:
the device does not confirm either, and nothing is actually lost — the file
is still on the worker's disk, and replacing one means they already went
through the picker and chose another. Signature is the carve-out, because
it is drawn rather than picked and clearing destroys the only copy; it gets
inverse-action undo (the retained stroke buffer, re-emitted through the
ordinary upload path) rather than a confirm, per the contracts' preference
for undo over confirm-then-destroy. The real protection on both is the
ordering — answer first, bytes second — not a prompt.

Preview's Web Apps control is device-faithful: a filename and one visible
removal action (Nova says **Remove**, where `entry_file.html` says **Clear**), no
thumbnail, no playback, no way to reopen the file, and Formplayer declares no
route serving a staged capture back. The Web Apps control could render a
thumbnail, which is why it must not; an author laying out a form against a
preview that confirms attachments would ship a form whose workers cannot.
Running as Android, an image question shows the chosen photo with **Remove
image**, as Android's `ImageWidget` does.

**The preview does not resume a partially-filled form** — nothing persists
runtime answers and `deactivate` wipes the store — so the entry key is minted
per activation and lives on the `EngineController`, not the engine. That is
also why the runtime's blank-pad-over-live-signature behavior has no Nova
counterpart to be faithful to; a future resume story must carry the entry key
forward with the answers, and leave the signature pad blank rather than
helpfully restoring it.

### Export, publishing, and the deployment record

`lib/commcare` compiles a `BlueprintDoc` to the wire on three paths: a downloadable
`.ccz`, an HQ import file, and a direct HQ upload through the REST client. All
three re-run the full validator with zero tolerance, and
`lib/export/boundaryValidation.ts` adds the boundary findings that depend on
things the document alone cannot know — Project media membership, and which
carriers a given export mode can represent. Credentials are KMS-encrypted per
server, and `lib/commcare/client.ts` resolves its base URL from the selected one.

**A publish is durable target state, not a fire-and-forget POST.** An
`app_deployments` row records what one CommCare HQ project space holds of one
app, keyed by app, Project, server, and domain — the server belongs to the key
because HQ's US, India, and EU installations share no account database, so a key
issued by one authenticates nowhere else. An `app_deployment_resources` row is
the ownership ledger: Nova repoints or updates what it created (`nova-created`)
and what somebody explicitly handed it (`adopted`), and never infers ownership
from a name, because two project spaces can hold unrelated apps — or unrelated
lookup tables — sharing a name and picking one would attach a deployment to
somebody else's work. An adoption is never inferred: the publish REFUSES,
names the resource, and only a caller naming that exact Nova id records it,
attributed to who and when. An app is `adopted` by one route alone, bringing
it in from CommCare HQ, which records who did. A Project's lookup table is
accounted for in a project space when any app of the Project holds a live
mapping for the table CommCare HQ has under its tag, so a second app publishes
the Project's own table without being asked to take it over, inheriting the
first adoption's who and when. `pushed_identity` holds the external name a
resource carries there, which is what makes a renamed resource reportable as
left behind. `lib/deployment/CLAUDE.md` owns the detail.

Remote inventory is authority for replacement only after every identity and
pagination cursor has been validated against the selected space and resource.
Malformed inventory stops publishing before data writes. Unknown lookup-upload
verdicts preserve the possibility of partial acceptance and trigger the
ownership re-read. An app import acknowledgement must identify the app that
was created or the exact mapped app requested for an update. After import and
its mapping commit, media transport failures remain warnings alongside that
published app and its retry guidance.
Organization reads preserve complete foreign JSON metadata and resolve level
parents from the whole inventory. Every paginated inventory shares one bounded
deadline. Place batches remain atomic, but a lost acknowledgement is an unknown
outcome; only confirmed batches acquire mappings, and a retry resolves unowned
site-code matches through explicit adoption. Lookup warning verdicts and lost
responses remain distinct, with actionable HQ details preserved through MCP.

The lifecycle is `preflight → resources → uploaded → built → released →
runnable`, plus the
terminal refusal `incomplete`, which carries the phase a retry resumes at and
withholds both `released` and `runnable`. Every phase is independently
retryable, and a retry never re-imports the app because the mapping already
holds the remote id. A refused ATTEMPT never touches what the target holds:
preflight failing against an already-released deployment writes nothing durable
— the refusal is reported on the attempt itself (`PublishOutcome.refusal`),
because the failure belongs to the caller's key or draft rather than to the app
every Project member shares — and an observation that could not reach HQ at all
writes nothing rather than demoting a healthy deployment. A later read failing
mid-pass keeps the rungs that pass already confirmed. Observation may move a
deployment BACKWARD, because a build that stops being released on HQ makes a
`runnable` deployment not runnable; an answered pass also re-confirms the
upload, which is what heals a deployment whose HQ app was deleted and then
restored. No lock spans the HQ round trips: every record write is one short
transaction folding against the freshly locked row, and an observation applies
only while the mapping it asked about is still the active one.

`resources` is what the app's content DEPENDS ON, put there before that
content: its lookup tables and its organization's places. A first publish makes
the empty app first, which holds nothing that reads a table or a place. Take the
tables before the content: the app's selects read them by name at runtime, so
content that arrived first would install and misbehave. CommCare
HQ has no REST endpoint that takes a table's rows in bulk — the row resource
keys rows by a server-minted UUID with no natural key — so the push is the Excel
fixture upload (`POST /a/<domain>/fixtures/fixapi/`, synchronous, `replace=true`,
`waf_padding` first), whose types sheet creates the table definition and whose
`replace` makes each table in the workbook equal Nova's copy while leaving every
table not in it untouched (`fixtures/upload/run_upload.py::_run_upload`). The
synchronous path is the only one with a real verdict: `tasks.py::fixture_upload_async`
skips `validate_fixture_file_format` and drops the row errors. The verdict is in
the BODY — `views.py::UploadFixtureAPIResponse.response_codes` maps fail/warning/success
to 405/402/200 and `JsonResponse` carries all three over HTTP 200 — and a warning
is a refusal here, because Nova pushes whole tables and a partial result is a
project space whose data no longer matches the app about to be sent to it.

Because the upload matches tables BY TAG, the ownership read before it is
mandatory rather than defensive, and the two endpoints AUTHORIZE DIFFERENTLY:
the tastypie `lookup_table` read needs the domain's paid API_ACCESS privilege
and the account's `access_api` permission, while the upload needs neither. So a
project space can accept the push while refusing to say what it holds, which is
exactly the case Nova must refuse rather than push into. A publish refused at
`resources` sent none of the app's content, so its retry re-pushes the data and
then sends the content once; a first publish refused there leaves the empty app,
which the retry fills. The empty app comes first so that its CommCare version,
which nothing can read before HQ makes the app, is held to the floor before any
Project data is written (`lib/commcare/versionFloor.ts::compareToVersionFloor`,
the refusal `hq_app_version_below_floor`): every stop a person could decide
differently precedes that first write. The floor's stop folds at `resources` as
well. A SUCCEEDED push folds through `applyAttemptOutcome` so a
republish of a `runnable` app is not walked backward by its own data landing.

`resources` also carries the app's PLACES, through
`locations/resources/v0_6.py::LocationResource`. Its `patch_list` is `@atomic`
and capped at `patch_limit = 100`, upserting on the presence of `location_id`,
so the push is one batch per level working down, threading each parent's
returned `location_id` into its children's batch — and each batch is the
partial-failure boundary, so a tree that stops partway really did leave the
levels above it there. Those are recorded (`ResourcePushOutcome` distinguishes a
`complete` push, which supersedes what it did not name, from a `partial` one,
which supersedes nothing and folds no rung), so a retry updates them rather than
making a second copy. The answer is a BARE ARRAY of ids in request order with
status 202 (`api/resources/__init__.py::patch_list_replica`), so position is the
only link back and a mismatched length is refused rather than recorded.

**The LEVELS are not pushable at all** — `v0_5.py::LocationTypeResource` allows
only `get` — which is why the `organization` preflight edge reads them and
refuses shapes CommCare HQ will not hold, rather than fixing anything: a level
the target lacks; a place whose level is not the IMMEDIATE child of its parent's
(`forms.py::LocationForm.get_allowed_types` filters
`parent_type=parent.location_type`, while Nova deliberately allows a skipped
rung); two live siblings sharing a name (`util.py::has_siblings_with_name`,
where Nova constrains only the site code); and a place Nova moved to the top
that the target holds under a parent, which `_update` offers no way to undo.
Two more are unknowable from here and surface as CommCare HQ's own sentence: a
site code an ARCHIVED place still holds (`util.py::validate_site_code` queries
`SQLLocation.objects` while the v0.6 list is `active_objects`), and a level
change on a place with children over there. Both location resources sit behind
four authorization gates — the project space's `LOCATIONS` and `API_ACCESS`
privileges and the account's Edit Locations and Access APIs permissions, the
last two checked together by `users/decorators.py::require_api_permission` —
and two of the four answer with an identical bodyless 403, so the refusal names
all of them rather than guessing.

A place's site code is create-once in Nova and domain-unique on CommCare HQ, so
unlike a table's tag it never renames; the route to `pushed_identity` mattering
is ARCHIVING, which stops the push naming the place while v0.6 offers Nova
neither archive nor delete, so the place stays there and its code stays
reserved. `location_data` is sent for every place the app models information
for, merged over whatever the target already holds, because `_update` REPLACES
`metadata` wholesale and the fields Nova does not model belong to whoever made
them. The field DEFINITION has no REST resource, and
`custom_data_fields/models.py::CustomDataFieldsDefinition.get_validator`
iterates the project space's own fields without rejecting unknown keys, so an
undefined slug arrives as real but unvalidated loose data while a field the
target marks required with no value takes the whole batch down.

**Mobile workers are provisioned by an explicit call, never by a publish.**
Making somebody an account hands out a credential and is aimed at named people,
so it is a button and an MCP tool (`provision_workers`) rather than a rung: it
folds no phase and leaves the deployment's states where it found them. The
ledger's `worker` kind keys a mapping on the PERSONA, with the complete username
in `pushed_identity`, because a persona is a design actor that can hold a
different name on each project space — so no blueprint schema changes and the SA
gains no vocabulary. Nova generates a strong password per new account, hands it
back once in the answer, and stores it nowhere. It never issues the resource's
DELETE: that is `users/models.py::CommCareUser.retire`, which soft-deletes every
case the worker owns, so a removed persona is reported as left behind, which is
also why a worker Nova already owns is UPDATED rather than remade even when the
account has vanished from the search.

Everything knowable is refused before the first account exists, because
`api/resources/v0_5.py::CommCareUserResource.obj_create` calls `_update` and
DISCARDS the errors it returns — a create whose location ids do not resolve
answers 201 with the worker standing nowhere and says nothing about it. So the
call refuses up front on an unusable username, on required worker information a
persona has no value for (the same rule the publish reports as attention, since
a publish creates no workers), and on a persona standing in a place the project
space does not hold; and a create that DOES carry places sends them as a second
call, which reports. The username is create-only
(`users/util.py::generate_mobile_username`, popped before `_update`), the update
field map is closed (`api/user_updates.py::CommcareUserUpdates.update`), and
`primary_location` and `locations` travel together or not at all. Nova speaks
about places only when the app has an organization, so an adopted account on an
app with none keeps whatever assignment a person gave it. Web users stay out of
reach: `InvitationResource` resolves a role BY NAME against the domain's roles
and fails without one, which is why the user-property catalog authors no
`required_for` and every pushed value is `["commcare_user"]`.

**Nova drives the first three states and observes the last three, because HQ
draws that line.** `app_import_api.py::import_app_api` passes
`login_decorator=api_auth()`, so an API key may import; `views/releases.py::save_copy`
and `views/releases.py::release_build` both go through `require_can_edit_apps`,
which is `require_permission(HqPermissions.edit_apps)` with the default
`login_and_domain_required` — a browser session and nothing else.
`cloudcare/views.py::FormplayerMain` is session-only too. The three reads an API
key can make are `views/releases.py::current_app_version` (`@login_or_api_key`)
for the version numbers, the read-only
`api/resources/v0_4.py::ApplicationResource.dehydrate_versions` for build ids and
release flags, and one build's `profile.ccpr` as the runnable proof. That last
response must be a valid profile referring to the selected build's exact remote
suite; a successful HTTP status with empty or unrelated content does not prove
readiness. The request is the device's own install request rather than a pure read: the catch-all
`^download/<app_id>/<path>` route reaches `views/download.py::download_file`,
not `::download_odk_profile`, and that view regenerates a build's files when
they are missing — CommCare HQ repairing a build for a device, which cannot
change the version or what is released. **It always names a build id and never
`?latest=true`**, because on a working app `download_file` falls through to
`download_odk_profile` and `autogenerate_build`, starting a whole new version.

`built` means a build of what the project space currently holds rather than
merely that some build exists, so an app edited on HQ after its last build is
reported pending with the version gap named. The import endpoint updates in
place when the POST carries `app_id`
(`views/app_import_api.py::_handle_import_app`: update →
`models/applications.py::overwrite_app_from_source`, 200 with `version`;
create → `import_app_util`, 201 without; unknown `app_id` → 404). The update
is an overlay merge (`::_merge_source_into_app` keeps
`ApplicationBase._update_excluded_fields` plus any non-excluded field absent
from source, and applies `extra_properties` last, which is how `app_name`
renames through the `name` exclusion), and `save_attachments` persists with
exactly one version bump. Publishing again therefore updates the mapped app; a
mapping is superseded only by the recreate after an HQ-side deletion, and the
superseded row is retained rather than deleted so an app left behind stays
nameable. `name` is one of the excluded fields, so an update writes the app's
name only from `app_name`, which `views/app_import_api.py::_handle_import_app`
passes as the extra property `name` and Nova sends on every publish: a rename
in Nova is an ordinary unpublished change the next publish sends.

**An update writes no entry of the app's media map, and only an upload moves
what a path points to.** `multimedia_map` is excluded from the merge too, and
the update only prunes paths nothing references
(`models/applications.py::_update_valid_domains_for_media`, through
`hqmedia/models.py::ApplicationMediaMixin.get_media_objects(remove_unused=True)`).
The map is keyed by "the paths to each file in the final application media
zip" (`ApplicationMediaMixin.multimedia_map`), and each entry's
`multimedia_id` names one `CommCareMultimedia` document, which every upload
finds by its content (`CommCareMultimedia.get_by_data`: `get_by_hash` over
`generate_hash`, an MD5 of the bytes, answering the first document of that
hash or a new one). So one id is one file's bytes for good; the converse has
one exception, since two documents can hold one hash. A person's replace under
an existing path (`hqmedia/views.py::BaseProcessFileUploadView.process_upload`)
gives the path a fresh entry naming the new file's document
(`ApplicationMediaMixin.create_mapping`), under the same key; uploading the
bytes already there finds the same document, so the id stays. Nova's own bulk
upload (`hqmedia/tasks.py::process_bulk_upload_zip`) maps every matched path
the same way, reports each one through `get_media_info`, whose `m_id` is that
document's id, under `matched_files`
(`hqmedia/cache.py::BulkMultimediaStatusCache.get_response`), and saves the app
once after the loop, so in a report with no error each `m_id` is the id the
map holds at that path. Nova records those ids on the deployment's baseline,
compares the id at each path it publishes before a publish and settles a path
it holds no record for by the file's content, so no publish writes a file over
one a person replaced in CommCare HQ without that person's choice
(`lib/deployment/CLAUDE.md`, "Baselines" and "Bringing in what changed in
CommCare HQ").

The emitted app document carries the fields Nova authors, and in three keys
the target's own part beside them. App content Nova does not author yet
(`case_sharing`) and target-owned settings and state (`secure_submissions`, the
build/release metadata, and the rest of HQ's app Settings page) are absent, so
the overlay merge retains a project's HQ-side configuration across
republishes. `cloudcare_enabled` is where the app runs, written on every update
from the declaration. Publish writes no
`logo_refs`, because the logo is uploaded in HQ, and publish says so: an update
takes out only an entry whose only key is `path`, which HQ's own uploader never
stores. `cc-show-saved` and
`cc-show-incomplete` are app content (`appSettings`), written as a key-level
overlay, and they are the only two profile settings Nova owns on HQ.
Web Apps reads the stored `cc-show-incomplete` when it draws its home
screen. An app missing this setting can show Incomplete Forms even though
its built profile says `no`. Nova discloses when the first publish would
remove the app's contribution to the tile. Turning on Show incomplete
forms preserves it. The fifteen other settings keep the project space's
values. A newly created target receives Nova's defaults for missing
settings. A target Nova brought in keeps them absent on both an HQ update
and an archive built for that target.
Required Android apps have one generated package name in every language.
A destination's UI translation replaces the name only for its own language.
The default archive locale merges each language's generated and translated
names in reverse build order, as HQ's app strings writer does. Android
Preview reads destination text as Core reads the resulting locale record,
including its escaped number signs and line breaks.

In `translations`, of the keys HQ generates Nova writes only
`app.display.name` and `homescreen.title`, each only in a language whose
localized app name differs from `appName`, and it writes every current
language's name; `android.package.name.*`, every runtime UI-catalog key and
any other key keep HQ's value verbatim, and a generated key is never carried
(`appStringKeys.ts::translationKeyOwner`): Nova holds no UI string overrides.
`add_ons` sets needed slugs `true` and keeps the rest. Nova writes
`auto_gps_capture` on the app and separately on each form. Connect requires
the app switch to be on. Otherwise the app switch follows the document’s
setting, including when a builder turns Connect off. The reader resolves
the app setting and the form’s own request before binding expressions that
read the generated location.
A publish reads the current HQ app source before it imports: in preflight for
an app that is already there, after the create for one it makes, and once more
where it pushed a lookup table or a place in between.
`lib/commcare/targetOverlay.ts` projects `profile`, `translations` and
`add_ons` against the last of those reads: each carries what the target owns,
and a key whose result equals that read's value is left out of the body.
`lib/commcare/hqShells.ts`, `appProfileSettings.ts`, `derivedProfile.ts` and
`targetOverlay.ts` state the rule.

Preflight is a dependency graph with two kinds of edge. A blocking edge is a
real prerequisite: no connection, an app the export boundary refuses, required
project-space support Nova cannot confirm, or Project data or places Nova may
not write over. Failing one leaves the deployment `incomplete` before any
remote write. The `managed-data`, `project-data`, `organization`, and
project-space compatibility edges talk to HQ during preflight, each appearing
only when the app carries that thing. `managed-data` comes first: it reads the
lookup tables CommCare HQ manages for the app, refreshes Nova's copy where only
rows changed, and stops the publish where something the app reads is gone; the table
refusal is all-or-nothing because the workbook is one upload and a half-pushed
project space has no honest state to describe it, and the place refusals are
decided in full before the first batch for the same reason one level down. An attention edge is something the target needs that Nova
cannot do from here, so it becomes a line in the setup artifact rather than a
refusal; whether a persona satisfies a `required` worker property is one of
these, because refusing a publish over it would refuse one that works while
Nova creates no workers. Search-result indexing is another attention edge: it
can make large Search results open faster, but its absence never removes Search
or blocks publishing.

The setup artifact regenerates from the document on every read and is never
stored — a stored copy goes stale the first time a worker property is renamed,
and somebody following stale instructions has no way to tell. It is target-aware
throughout, and never claims a prerequisite was installed. **Project data and
Places are the sections that flipped from instruction to record** — they name
what Nova keeps on that project space, which is the shape every other section
takes as its push driver ships. The rest are instructions still: the user-data
schema, the location-fields schema, and organization levels are session-only
HTML forms (`users/views/mobile/custom_data_fields.py::UserFieldsView`,
`locations/views.py::LocationFieldsView`, `locations/views.py::LocationTypesView`),
automations have no REST resource, and building and releasing are the pages
above. Its Web Apps section is there exactly for an app that declares Web
Apps. `models/applications.py::_create_app_from_doc` sets a new app's
`cloudcare_enabled` from the domain's Web Apps privilege, so a first publish of
an app that declares Web Apps to a plan without it stops at `resources`
(`hq_plan_lacks_web_apps`) and withdraws the person's `web-apps` answer. Every
update writes `cloudcare_enabled` from the declaration
(`lib/commcare/hqShells.ts`), and preflight asks before an update changes the
value HQ holds (`hq_web_apps_change`), so a change made on HQ's **Web App**
setting (`views/apps.py::edit_app_attr`) is a question, never a silent
overwrite.

Preview's `commcare_project` is supplied from that record: present when exactly
one deployment has reached `uploaded`, absent when none has and when several
have, since choosing between two real answers is a guess. It is a usercase
property in a way it is not a session key —
`callcenter/sync_usercase.py::_get_user_case_fields` writes it unconditionally,
while `users/models.py::CouchUser.get_user_session_data` is the sole injector
of the session copy — but NEITHER projection emits it empty, because the domain
is never empty on a device and `= ''` would therefore fire in Preview and never
in the field. Every identity resolver threads it, browser and server alike: the
server-resolved identity binds `sessionUser` for the SQL compiler, so a
client-only value would make one expression answer two ways.

`publishAppToHq` is the one lifecycle the browser route and MCP's
`upload_app_to_hq` both use; a refused publish answers 200 carrying the
attempt's refusal plus whatever record the target has (none, when the app
never reached it), and both callers read whether THIS attempt landed rather
than inferring it from a state that describes the target. Deployments
are reachable from the Builder and from MCP (`get_deployment`,
`refresh_deployment`) and deliberately NOT from the Solutions
Architect, the same standing decision that keeps
`check_project_space_compatibility` off
that surface. Deployments carry `app_id` and `project_id` but not the composite tenant key
case rows use, because the auth-app tenancy migration keeps an exact catalog of
everything referencing `apps.project_id` and blocks additions; coherence is
proved under the app lock every write already takes, and a Project move
re-tenants them in the same transaction.

**The Builder splits publishing across two surfaces: the dialog publishes, App
setup's Publishing section manages.** The App setup workspace
(`/build/<appId>/setup/<section>`) is complete — Users and personas,
Organization, Languages, Automations, and Publishing — and the Publishing
section is the durable home of everything a publish starts: one full record
per project space the app has reached (the progress ladder, a refusal and the
phase a retry resumes at, what an earlier publish left behind, the
set-up-by-hand notes), Check status, and "Publish again", which reopens the
one Publish dialog preseeded to that target through a one-shot session-store
request so a retry never grows a second publish flow. The record read
authorizes as a Project `view`, so a viewer sees exactly where the app stands;
checking and provisioning write and are withheld from viewers. The Workers
panel lives inside each record's card there and NOWHERE else — it is the only
place a worker's password is ever shown, and `DeploymentStatus` takes the
panel as a composed slot precisely so a second credential surface cannot exist
by accident. Confirmed and uncertain credentials share one session outcome per
server/project-space target. Every distinct uncertain retry password survives;
another destination can neither show nor clear it. Display and clipboard retain
account-versus-password uncertainty. The Publish dialog keeps the destination select, the
project-space compatibility check, the publish itself, and the landed outcome's record; above its form
the targets the app has already reached render as compact rows linking to the
section rather than as a second full copy that would have to be kept honest.
`components/builder/CLAUDE.md` and `lib/deployment/CLAUDE.md` own the
mechanics; `content/docs/publishing.mdx` is the user-facing guide, and
`content/docs/cross-facility-referrals.mdx` is the worked cross-facility
walkthrough (a district/facility organization, owner-relative routing,
preview-as-persona restore scope, provisioning, and publishing in one
scenario).

Publishing reports whether the selected project space can run the app in Nova's
own vocabulary: Case search, CommCare Connect, links to captured files, and the
other capabilities `lib/publish/projectSpaceCompatibility.ts` names. Direct upload checks required support before any
remote write. Confirmed missing support and support Nova cannot verify both stop
the attempt with a concrete next step; the large-Search optimization is an
advisory and never blocks. JSON and CCZ describe the capabilities a destination
needs without claiming one has been checked. Builder and MCP share that semantic
contract. The downstream names that establish it stay inside the CommCare
boundary: the surface manifest (`lib/commcare/surface/`) holds a gate entry for
each HQ flag, privilege, build version and project-space setting that gates app
content, and the project-space check reads each probed flag's slug and
namespace from its gate entry. The weekly pin pull request
(`.github/workflows/upstream-pins.yml`) regenerates the surface from HQ's
latest code, so upstream drift in a flag or in the HQ resources the check calls
shows there as a classified difference and, where a gate entry no longer
matches, as a failing check, without exposing those implementation details to
an author or agent. `content/docs/publishing.mdx` and
`content/docs/project-space-compatibility.mdx` are the user-facing guides.

### Bringing an app in from CommCare HQ

An app that lives in CommCare HQ comes in as an ordinary Nova app exactly when
a document and ledger rows exist such that the document passes the absolute
gate and export readiness; publishing it back changes nothing a runtime,
CommCare HQ's servers or existing data read, apart from the first-publish
changes Nova declares; reading Nova's own emission of it gives the same
document; and every item of the HQ app's source has one standing in the
surface manifest. There is no partial bring-in: an app Nova cannot hold whole
is answered with every finding it met, and nothing is created.
`lib/commcare/CLAUDE.md` ("The reader") and `lib/deployment/CLAUDE.md`
("Readings", "Accepting a reading", "One HQ app, one Nova app", "Ending a
deployment") own the detail. The binding facts:

- **A read stores nothing.** It answers a stop, an account or a review. A
  create reads the app again and checks the digest against the review. It
  publishes accepted media to the Project library before the birth transaction
  commits the app, its media references, lookup tables, places and deployment
  claim. Ready files can survive a failed birth (`lib/deployment/reading`).
- **The source and the resource are read as one bracket.** The stored source
  and the application resource share no revision
  (`corehq/apps/app_manager/models/applications.py`: `ApplicationBase._meta_fields`
  holds `version`, and `Application.export_json` deletes every key of it from
  the source it serves), so a reading brackets them with the app's save counter
  read before and after, and reads again where it moved
  (`lib/commcare/hq/appReading.ts::readHqAppForReading`).
- **A form's own id needs API access.** The source read serves a freshly
  minted id for each form (`models/applications.py::Application.scrub_source`,
  through `corehq/apps/app_manager/util.py::update_form_unique_ids` with an
  empty map, which gives every form a new random id), and the application
  resource serves the stored one
  (`corehq/apps/api/resources/v0_4.py::ApplicationResource.dehydrate_module`).
  So bringing an app in needs API access on the project space, checked when
  the space is chosen (`lib/commcare/hq/apps.ts::probeHqApiAccess`) and again
  at the read, whose first request is the application resource
  (`lib/commcare/hq/appReading.ts::readHqAppForReading`).
- **CommCare HQ's ids stay on the project space they came from.** A brought-in
  app's menu ids, form ids and `xmlns` are rows of `app_deployment_identities`,
  and its media paths rows of `app_deployment_media_paths`, for that project
  space alone. Every other project space, and the HQ app file, take Nova's
  derivation (`lib/commcare/wireIdentity.ts::targetWireIdentity`).
- **Spelling is free; behavior is declared.** Nova writes every form in its own
  spelling. What a first publish changes beyond spelling is the closed register
  `lib/deployment/reading/firstPublishChanges.ts::FIRST_PUBLISH_CHANGES`, drawn
  from `lib/commcare/emissionRewrites.ts::EMISSION_REWRITES`, and the proof
  lane holds the predicted set equal to the observed one on every app made in
  CommCare HQ (`proof/first-publish-changes.json`).
- **The reader is proven over HQ's own apps.** The proof lane authors apps in
  CommCare HQ's own pages, models and form builder at its pins (`proof/matrix`,
  retained under `proof/hq-apps/`), reads each as a first reading would, and
  holds every check of the hop to them: Nova's reading of the app reads back
  to itself from HQ after Nova publishes it (proof 6), the reader's claim log
  agrees with the lane's own manifest classifier (parity), and each variant
  of a base reads as its row says. Every manifest entry is shown by such an
  app, by a variant, or exempted with one of five reasons
  (`lib/commcare/surface/__tests__/entryCoverage.test.ts`; `proof/README.md`,
  "Apps made in CommCare HQ").
- **One HQ app, one Nova app.** A unique index over live app mappings holds it
  across Projects (`lib/db/hqAppClaims.ts`).
- **Project data comes in as copies CommCare HQ manages.** The lookup tables
  and places an app reads are read for Preview and validation, refreshed
  before a publish, and never written in the project space that manages them
  (`lib/lookup/CLAUDE.md`, "Tables from CommCare HQ";
  `lib/organization/CLAUDE.md`).

### Projects, moves, and multiplayer

Projects are the tenancy and sharing unit: every app carries a `project_id`, every
user has a personal Project, and shared Projects let members co-edit an app plus
its case, media, and lookup data at viewer/editor/admin/owner roles. Invitations
are domain-gated (`lib/projects/invitePolicy.ts`). `apps.project_id` is
nonblank, `NOT NULL`, and foreign-keyed to the Better Auth Project; membership
is the only authorization path and `apps.owner` is provenance only. A deferred
composite foreign key binds every case row's `(project_id, app_id)` to the same
app tenant, so Project moves may change the complete closure in one transaction
without admitting a mismatched row.

Cross-Project moves are live. An admin/owner of both ends moves an app plus
its case, media, and conversation history — including chat-attached files — as
one transaction (`lib/db/moveAppToProject.ts::runCrossProjectMove`; media
bytes copy content-addressed into the destination first, so a retry dedups).
Governance requires `delete` on both ends, `deleted_at IS NULL`, owner
retention, and an exact empty lookup closure: an app whose blueprint
references lookup tables or has capture rows or capture-submission intents
cannot move, and stored lookup edges that disagree with the blueprint are
themselves a refusal until repaired. Same-Project case-data recovery is a
separate, always-available repair. Project deletion is globally disabled until
Nova has an audited whole-tenant deletion lifecycle. `lib/db/CLAUDE.md` owns
the move protocol and lock discipline.

### Multilingual app authoring and translation

An app has one canonical source language, one runtime default language, and an
ordered catalog of target languages. The canonical values on modules, forms,
fields, case lists, and Search remain ordinary Nova domain values; an optional
app-level localization overlay stores only target values, provenance, source
fingerprints, and review state. Legacy documents with no overlay are exactly an
English-only app. Missing or stale target values resolve to the current source,
so every document remains complete and valid throughout authoring.

One domain-owned translation-unit inventory enumerates every supported static
worker-facing string with stable identity, role, breadcrumb, semantic context,
value policy, and protected reference parts. The Builder's global language lens,
Languages workspace, ordinary inline editors, Preview engine, SA/MCP tools,
translation finalizer, validator, and CommCare compiler all consume that same
inventory and resolver. Authors can add any Classic-valid language by copying
the complete effective content of an existing language, then edit or review each
string without maintaining a second app model. Coverage diagnostics explicitly
name mutable lookup labels and other carriers that cannot honestly use the
static overlay.

Manual authoring, copy, Preview, and export accept every language code CommCare
Classic accepts; the vendored Classic picker catalog supplies discovery rather
than an allowlist. Automatic translation is a separate policy with Available,
Not evaluated, and Withheld states. At launch, every direction between two
distinct members of the checked-in 57-language set is Available; exact listed
variety aliases resolve before ordinary regional fallback, and equivalent
two-letter, ISO 639-2, and regional CommCare codes resolve to the same launch
identity. This is a product allowlist rather than a claim of provider-published
coverage or completed bilingual certification, so every machine-authored value
starts Needs review. All other languages remain copy/manual-only. Conversation
language is independent of app languages: the SA responds in the user's
language while preserving exact authored identifiers.

An accepted initial-build localization intent runs only after all build slices,
when the complete string inventory exists. Its bounded structured batches use
protected prose tokens and persist generation claims, outputs, failures, usage,
and protocol identity before one canonical localization commit and receipt.
Retries reuse accepted work; a failed protocol cannot be retried for random model
variance, while a deployed protocol generation may replace it. The design
session remains unfinished until the receipt exists, and usage accounting is
exactly once.

`lib/commcare` emits complete language maps in HQ JSON, one complete itext
translation per XForm language, and one suite app-string table per configured
language. A direct CCZ includes both the initialization-only `default` locale
and every named locale including the runtime default, with `homescreen.title`,
`app.display.name`, language endonyms, and `lang.current`. The domain, Builder,
agent, and CommCare subtree contracts own the detailed invariants; public usage
and MCP behavior live in `content/docs/languages.mdx` and
`content/docs/mcp/tools.mdx`.

### Run holders and the app-write surface

A run holds its app through a server-minted nonce; every claim mints one and
every terminal write compare-and-sets against it exactly. Only
`lib/db/apps.ts` and `lib/db/credits.ts` may issue `apps` DML, and
`lib/db/__tests__/runHolderWriteGuard.test.ts` pins that structurally — a new
writer outside those two files fails the build rather than quietly skipping
the holder proof. Operator recovery (`scripts/recover-app.ts`) delegates to
`recoverAppStatus` behind paired explicit token flags and never writes
directly. Request and run timings are three independently authored fields in
`config/runtime-capabilities.json`; none derives from another.
`lib/db/CLAUDE.md` owns the run lifecycle.

### Advanced modules

A menu is emitted as CommCare HQ's advanced module exactly when its kind is
held or one of its forms holds a create that an after-submit link carries and
that no basic placement gives a session datum, and no kind blocker holds
(`lib/commcare/moduleKind.ts::emittedModuleKind`: a several-case list, forms
that read the search, a case list in the menu whose list is narrowed, children
linking to their parent under more than one name). Its forms' selections are
the menu's parent chain, each load tagged `load_<case type><n>`, and an
operation an advanced case action cannot express takes a Save to Case block. An
extension child case is a create with an `extension` link: a Save to Case block
in a basic form, or an advanced open action where a link carries it, whose
owner Nova writes because HQ's build leaves it unowned. HQ's advanced rules are
eligibility clauses (`lib/commcare/advancedPlacement.ts`), and the one rule
with no fallback is `FORM_LINK_NEEDS_NEW_CASE_DATUM`.

The CommCare facts this rests on, read at the pins `proof/pins.json` names
(paths under `corehq/apps/app_manager/`):

- HQ gives a basic form's new case a session datum only as the registration's
  own case or as a subcase outside a repeat, and an advanced form one per open
  action outside a repeat, `case_id_new_<type>_<id>`
  (`suite_xml/sections/entries.py::EntriesHelper.get_new_case_id_datums_meta`,
  `configure_entry_advanced_form`). A link's target reads the first source datum
  of its case type (`suite_xml/post_process/workflow.py::_find_best_match`), so a
  carried create needs one of those datums.
- An advanced load's datum is `case_id_<tag>`, its nodeset narrowed by
  `[index/<reference_id>=<the parent load's datum>]`, where a basic parent
  selection reads any non-extension index
  (`models/form_actions.py::LoadUpdateAction.case_session_var`,
  `suite_xml/sections/entries.py::get_datum_meta_assertions_advanced`,
  `EntriesHelper.get_parent_filter`). A child module's entry is aligned to its
  root's first form by `EntriesHelper.add_parent_datums`.
- HQ's case configuration page tags a load `load_<case type><n>` and an open
  action `open_<case type>_<n>`, and checks a tag against its own pattern and
  for uniqueness (`static/app_manager/js/forms/advanced/case_config_ui.js::addFormAction`,
  `actions.js::actionBase.validate`). Nova writes the action's own case type
  where the page writes the menu's, and spells a type's `-` as `_`, because the
  tag names the data element `case_<tag>`.
- HQ's basic case builder ignores `OpenSubCaseAction.relationship`; its advanced
  build writes `relationship="extension"` for an extension index
  (`xform.py::XForm._create_casexml`, `_create_casexml_advanced`,
  `XFormCaseBlock.add_index_ref`).
- An advanced open action takes its owner from `meta/userID` unless `owner_id`
  is among its properties, its indices are all `extension`, or one is
  `question`; otherwise its `<create><owner_id>` is `-`
  (`xform.py::autoset_owner_id_for_advanced_action`). So for an extension-only
  open action owned by the worker, Nova writes `owner_id` from a generated
  Hidden Value, `nova_owner_<operation id>`
  (`lib/commcare/xform/generatedNodes.ts::advancedOwnerNodeValue`).
- HQ's build appends a load's preload after the form's authored ready writes.
  Nova keeps the question's own starting value and calculation, the UUID of
  the assignment and its destination, and each named connection to the source
  property. Different loads can fill one question. The assignment order
  within each load matters when calculations or relevance read intermediate
  values. A new form uses the advanced editor's load for these assignments.
  An imported basic form retains its saved load. A previously adopted field
  default keeps its equivalent representation while the original source still
  establishes it. The document, the HQ read-back comparator, the local archive
  and Preview preserve each of these distinctions.
- HQ's build checks an advanced module and its forms in
  `helpers/validators.py` (`AdvancedModuleValidator`,
  `AdvancedFormValidator.check_actions`); Nova holds each rule as a kind
  blocker, an eligibility clause or a validator finding, and an advanced menu
  asks no plan privilege of its own
  (`helpers/validators.py::ApplicationValidator._check_subscription`).

`lib/commcare/CLAUDE.md` § Advanced modules holds the emission: the one plan
per form (`casePlacementPlan.ts::planFormCaseWire`), the HQ JSON shells, the
tags (`advancedTags.ts`), the local injection
(`xform/advancedCaseBlocks.ts::addAdvancedCaseBlocks`), the datums on both
paths, the case list menu item and the add-ons. A menu CommCare HQ holds as
advanced stays advanced while it can be one (`Module.heldKind`), and an edit
that turns a published menu basic or advanced is an identity move
(`lib/doc/moduleKindMoves.ts::planModuleKindMoves`).

### After-submit links

A form's after-submit links are entities of the form (`Form.formLinks`, an
ordered array of `{uuid, condition?, target, datums?}`) with their own four
mutation kinds (`addFormLink {formUuid, link, after?}` / `updateFormLink` /
`removeFormLink` / `moveFormLink {formUuid, uuid, after}`), so two authors
editing different links merge and a reorder is an anchor, never a rewritten
array. Where the form goes when no destination that may not run runs is
`Form.otherwise`, set whole by `setFormOtherwise {formUuid, otherwise | null}`.
`lib/commcare/formLinkProjection.ts` is the ONE projector both wire paths
print: it emits each destination's own condition in reverse order, so the
author's first that holds runs first (and alone in Web Apps), the otherwise as
HQ's fallback or a link conditioned on the negation of every other, and a
held-case conjunct per carried case, derives frame children
exactly as HQ's `WorkflowHelper.get_frame_children` does, and, through the
validator, refuses a form target whose selection datum nothing can satisfy,
because the runtime opens such a target with an EMPTY case id rather than
prompting. `lib/commcare/CLAUDE.md` § After-submit links holds the binding
facts (the six workflow words, the `previous` pop loop, session scope, the HQ
JSON shape, the validator codes). The builder authors links on
`/{formUuid}/links[/{linkUuid}]` (`components/builder/CLAUDE.md` § After
submit), Preview follows them against the case rows as the submission left
them (`lib/preview/CLAUDE.md` § End-of-form links), the SA and MCP speak
`add_form_links` / `update_form_link` / `remove_form_link` /
`move_form_link` / `set_form_otherwise`, and `content/docs/form-links.mdx` is the user-facing guide.

The same raw `previous` frame exposes stable task and selection provenance to
`lib/commcare/previousTaskProjection.ts`. Preview and App Tests resolve that
neutral projection through `lib/preview/engine/previousTask.ts` against the
submitting entry plus its exact receipt. It reopens the exact forms-first
selector or returns to the case-first menu with its retained records, rather
than treating `previous` as visited-screen history. Retained commands finish
their existing task even if the save changes its offering conditions; a module
menu evaluates its current form offerings. Authoring navigation reads and
mutation results use this same projection, qualifying private incomplete
neighbors explicitly instead of inventing a destination.

### Form sections

A `section` is a field kind of its own: a root-only container whose
questions sit at depth 0, one page of the form. On the wire it is a DATA
group with `appearance="field-list"` always (`lib/commcare/CLAUDE.md`
§ Sections); by schema it carries no expression slots (the design fence: a
page that wants a condition or a repetition is a group or a repeat); and it
changes no persistence, because sections live in `fields` + `fieldOrder`,
moves are `moveField` anchors, and history replays exactly. Three soundness
rules make a sectioned form a closed state (`FORM_SECTION_NOT_TOP_LEVEL`,
`FORM_SECTIONS_INCOMPLETE`, `FORM_SECTION_USER_REPEAT`). A repeat workers add
entries to cannot sit inside a group shown on one screen either
(`FIELD_LIST_USER_REPEAT`), since Core skips the add-entry prompt while it
collects a one-screen page (`FormEntryController::getQuestionPrompts`). Every gesture is a
planner over ordinary mutations (`lib/doc/formSectionMutations.ts`, one
`planPartition` core emitting the minimal re-anchored batch) and one
placement verdict (`lib/doc/formSectionVerdicts.ts::fieldPlacementVerdict`)
answers drag, keyboard, the inspector, and the SA's `add_fields` /
`move_field` / `set_form_sections` before the commit gate does. The edit
canvas draws a page header row over the shared `SectionHeading`
(`components/builder/CLAUDE.md` § Sections); Preview running as Android pages
the form on Android's rules, one section per screen, Next validating and Back
not, an empty or all-irrelevant page skipped, Submit routing to the earliest
invalid page, the open page a session slot shared across the flip
(`lib/preview/CLAUDE.md` § Form screens per platform). Running as Web Apps, it
shows the same form as titled groups on one screen, as Web Apps does
(`content/docs/form-sections.mdx`).

### Question display and text

**The Phone Number question.** A Text question holding `keypad: "numbers"` is the form builder's
Phone Number or Numeric ID question (`src/mugs/types/text.js::PhoneNumber`): `<input
appearance="numeric">` with bind `xsd:string`, read back as that question exactly when the bind is
a string and the appearance is the whole string `numeric`
(`parser.js::buildControlNodeAdaptorMap`), and typed `PhoneNumber` by CommCare HQ's question
summary (`xform.py::VELLUM_TYPES`). The answer is text on every reader, so a leading zero and a
plus sign are kept. Core keeps the appearance and reads nothing from it. Web Apps draws its phone
entry where `numeric` is one of the appearance's tokens and stores an answer only where it matches
`^[+-]?\d*(\.\d+)?$` (`form_ui.js::getMatchingStyles`, `entries.js::getEntry`). Android builds its
string-number widget where the whole appearance equals `numeric` or `numbers`
(`WidgetFactory.java::buildBasicWidget`): the keypad offers digits, a period, a dash, a plus and a
space; a + or - only starts the answer, and it takes one period, as the lane's Android reader
shows (`proof/android/test_form_reads.py`). The
platform row `number-keypad` states the difference, and `lib/commcare/xform/appearance.ts` is the
one writer of a control's appearance.

**A calculated value in text.** A prose part `{ kind: "value", expression }` is an `<output
value>` holding any form-rule expression. Core reads each output of a text as an expression of
its own (`XFormParser.java::parseOutput`), evaluates it at the question's node
(`FormDef.java::fillTemplateString`) and prints the result by XPath's string rule
(`XPathConditional.java::evalReadable`): a date as its ISO day, a number as XPath prints it, yes
or no as `true` or `false`. Formplayer and Android show Core's text. A value that only reads one
reference is stored as that reference, so one meaning has one stored form. In a validation
message a value is composed as it stands, with no `count` guard: Core's `count` takes a node-set
alone (`XPathCountFunc.java::evalBody`), and Core answers an error raised while it composes a
message with the expression's own text. The form builder shows an output whose text matches its
date pattern as a date chip and any other output as written, and keeps both on save
(`richText.js::extractXPathInfo`, `outputToBubble`).

**Text CommCare HQ reads as an instance.** CommCare HQ's build renders the whole form to one
string and searches it for instance reads by a text pattern, `instance(`, a quoted name and a
closing bracket, labels, titles, attributes and data nodes included
(`xform.py::XForm.add_missing_instances`,
`suite_xml/post_process/instances.py::get_instance_names`). For a name the form does not declare
it adds the instance where it has a source for the name and refuses the build otherwise, and an
added fixture the device does not hold stops the form from opening
(`CommCareInstanceInitializer.java::loadFixtureRoot`). So literal label text that holds
`instance('x')` is written with its bracket as a literal output, `<output value="'('"/>`, after
the word (`lib/commcare/hqInstanceScan.ts::instanceScanCuts`, the cut the serializer already makes
inside a string literal). A worker reads the same characters, and the text stays one `text` part
in the document. A form's name and a Connect block's name and description are plain text in the
form's source, which CommCare Connect and the form builder read as the element's own text
(commcare-connect `opportunity/app_xml.py::get_element_text`; Vellum `src/commcareConnect.js`), so
no spelling keeps the scan out there and the gate refuses the text
(`FORM_TEXT_READ_AS_INSTANCE`, over `lib/commcare/xform/sourceTexts.ts::formSourceTexts`).

**Text shown as typed.** Who reads a text's formatted copy (`<value form="markdown">`) differs
by text and by platform. A label: Android and Web Apps both format where the copy exists and show
the text as typed otherwise (`QuestionWidget.java`; `caption_markdown`). An inline choice: Android
the same, while Web Apps formats every choice. A help text: Android formats where the copy exists
(`QuestionWidget.java::createHelpLayout`), and Web Apps formats the default text always
(`form_ui.js::Question.prototype.fromJS`). A hint: Android shows it as typed always
(`QuestionWidget.java::addHintText`), and Web Apps formats the default text always. A validation
message: as typed on both (`FormEntryPrompt.java::getConstraintText`). So `plainLabel`,
`plainHelp` and a form's `plainText` each leave the copy out, a hint and a validation message
never write one, and a form holding `plainText` carries `vellum:ignore="markdown"` on `h:html`,
the form builder's Disable Text Formatting (`core.js::showFormPropertiesModal`). The form builder
writes a copy only where it loaded one or the text looked like formatting
(`javaRosa/plugin.js::contributeToModelXML`, `loadXML`), so a text Nova writes without one stays
without one through a save there.

### One-tier nested menus

A module may sit at the app's root or one level beneath another root module.
`Module.parentModuleUuid` is the Nova-native parent reference, and
`moduleOrder` is the one canonical depth-first preorder: each root is followed
by its contiguous child block. Every Form still has exactly one owning module.
A module may show its forms in the menu above (`Module.formsInMenuAbove`, HQ's
`put_in_root`): its forms list on that screen and it has none of its own. Mark
form sources separately from placement for menus listing another menu’s forms.
The domain gate enforces the one-tier topology. `lib/domain/CLAUDE.md` and `lib/doc/CLAUDE.md` own the
topology, mutation, replay, and deletion contracts.

HQ’s ordinary parent setting can change the tree while leaving its stored menu
sequence in place. Nova holds that sequence by UUID when it differs from the
Builder tree. The worker suite, generated strings, and ordered return frames
read the retained sequence. Sibling order remains consistent across both. An
edit that moves a menu updates that part of the stored order. An ordinary form
edit preserves every menu position. The retired rearrangement mode stays out
of Nova’s authoring controls.

Menu nesting organizes navigation. A separate menu identity determines whether
a worker chooses another record before this menu lists its cases. A basic list
follows the saved records' direct non-extension indexes to that choice; an
advanced list follows its named index. A menu with no forms contributes no
form datums to its child. Home shows roots, a parent menu shows its own content
plus child-menu tiles, and UUID-addressed screens, breadcrumbs, search, recovery,
and Builder placement controls keep their identity through reorder or reparent.
`components/builder/CLAUDE.md`, `lib/routing/CLAUDE.md`,
`lib/session/CLAUDE.md`, and `lib/preview/CLAUDE.md` own those surfaces.

Module placement is one historical-safe mutation contract. `moveModule` keeps
its old `{ uuid, after }` form as a reorder within the current sibling group;
an optional `parentModuleUuid` atomically reparents to a root, promotes to the
top level with `null`, or leaves parentage unchanged when omitted. Anchors are
siblings in the destination group, root moves carry the full child block, and
a parent cannot be removed while children depend on it. The Builder, Solutions
Architect, and MCP API all use that same contract.

At the CommCare boundary, a child emits ordinary `root_module_id` HQ JSON and a
suite `<menu root="…">`. One root-aware session projection supplies the exact
selected-case datums to entries, XForms, display conditions, case operations,
Form links, and navigation stacks, so local `.ccz` output and HQ regeneration
run the same case workflow. Child conditions remain their own menu conditions;
containment supplies the parent gate. `lib/commcare/CLAUDE.md` owns the lowering
and its pinned HQ fixture provenance, and `content/docs/nested-menus.mdx` is the
user-facing guide.

#### Menu layouts

The first menu and the other menus each have their own layout. Other menus can all
use lists, all use grids, or use individual choices. App settings hold the policies.
Each ordinary menu keeps its individual grid choice when the app-wide policy changes.
A new app and a menu without an individual choice start with lists.

A layout belongs to the screen the worker sees. HQ assigns a style to each menu
contribution by its actual suite id. On a shared screen, Core ignores absent styles,
so a grid contribution from a child showing forms above also lays out the parent's
choices as a grid. HQ adds an empty styled first menu if the first menu has no
explicit contribution. The local package follows both rules. Android workers hold
a tile to hear its spoken label. Web Apps offers the player on list rows and omits
it on grid tiles. Both keep each choice's name, image and navigation.

#### Forms in the menu above

`Module.formsInMenuAbove` is CommCare HQ's `put_in_root` (`ModuleBase.put_in_root`, offered
while the add-on `menu_mode` is on). The module's forms and its case list entry list on the
screen above, the app's first menu for a top-level module and its parent's screen for a
submenu, and the module has no entry and no screen of its own. `lib/domain/menuScreens.ts` is
the one statement of which screen lists what. CommCare HQ's build does fourteen things with
the setting, and Nova writes or refuses each:

| # | What HQ does | Source | Nova |
|---|---|---|---|
| 1 | A menu's id is `m<N>`; above, it is its parent's id, and `root` with no parent or a parent that is above too | `id_strings.py::menu_id` | `menuScreens.ts::menuScreenOf`; `formLinkProjection.ts::menuIdOf` |
| 2 | An above menu's `<menu>` has that id and no `root` attribute; a menu not above has `root="<menu_id(P)>"`, which is `root` under an above parent | `menus.py::get_module_contributions`, `_generate_menu` | `compiler.ts`; such a submenu lists on the first menu (`menuTileScreenOf`) |
| 3 | An above submenu's `<menu>` takes P's name where P is not above, and keeps its own image and audio locales | `suite_xml/utils.py::_should_use_root_display`; `_generate_menu` | `compiler.ts`; the menu's own name and media are shown nowhere |
| 4 | An above submenu's condition is `(own) and (P's)`, or P's alone where it has none; nothing else is conjoined | `_generate_menu` | `compiler.ts`; `menuScreens.ts::conditionModulesOf` |
| 5 | The case list of an above menu gets no Register action and no Search action. Its ordinary remote request and the form-entry claim on a project space that syncs cases when a form opens survive. | `details.py::build_detail`, `entries.py::include_post_in_entry` | `shortDetail.ts`, `menuAboveSearch`, `formEntrySyncReasons` |
| 6 | The build refuses an above menu with an endpoint or with inline search | `validators.py::validate_display_only_forms` | `FORMS_IN_MENU_ABOVE_NOT_A_DESTINATION`, `FORMS_IN_MENU_ABOVE_WITH_SEARCH` |
| 7 | The build refuses the after-submit `module` in an above menu and `parent_module` under an above parent; the form page offers neither; the link editor never lists an above menu as a target, and lists its forms | `validators.py::FormBaseValidator`; `views/forms.py::get_form_view_context`, `_get_linkable_forms_context` | two reasons of `POST_SUBMIT_NOT_OFFERED`; `menuTargetOffered` |
| 8 | A frame's module command is the menu id; where that is `root` there is none, and the common datums are those of every form of every above menu in the app, ahead of the form's command | `workflow.py::WorkflowHelper.get_frame_children`, `_root_module_datums` | `formLinkProjection.ts`; the first selector supplies the shared case on a frame (`firstMenuSharedCase`) |
| 9 | `previous` in an above submenu of a parent that keeps its screen names the parent's command twice | `get_frame_children(…, include_root_module=True)` | `formLinkProjection.ts`, written as HQ writes it |
| 10 | A form's display condition that reads the case is a build error in an above menu, unless P has the same case type and all P's forms need a case | `menus.py::_get_commands`; `ModuleBase.root_requires_same_case` | `FORM_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE` over `screenChoosesCaseFirst` (stricter: Core evaluates a command's condition when it lists the screen, before any case where the screen lists forms first) |
| 11 | From CommCare 2.54 each `<menu>`'s instances are declared on that `<menu>`; below it they are folded into every entry of every menu of the id | `instances.py::InstancesHelper._add_menu_instances`, `_menu_xpaths_by_command`; `feature_support.py::supports_menu_instances` | declared on each `<menu>` from its own printed condition, as HQ does at Nova's floor of 2.57 |
| 12 | A case list endpoint is built with no command for an above menu | `endpoints.py::_make_session_endpoint` | refused (`FORMS_IN_MENU_ABOVE_NOT_A_DESTINATION`, arm `case-list-entry-point`) |
| 13 | The editor withdraws registration from the case list on an above menu | `views/modules.py::_case_list_form_not_allowed_reasons` | `CASE_LIST_REGISTRATION_HOST_SHOWS_FORMS_ABOVE` |
| 14 | The form page offers `previous` in an above menu, and for a form listed on the first menu its frame is the root datums, the form's command and its own datums with the last popped: the form's command alone where the root datums are empty, the root datums and no command otherwise | `views/forms.py::get_form_view_context`; `workflow.py::EndOfFormNavigationWorkflow._get_static_stack_frame` | not offered there (`menu-forms-on-first-menu`) |

**Which screen chooses a case first.** Core lists a screen by walking every `<menu>` in suite
order (`MenuLoader.getMenuDisplayables`), so the forms of a menu that shows above appear in
place, in module order. For the command a worker chose, Core asks what every entry behind it
needs first (`CommCareSession.getNeededData`, `getDataNeededByAllEntries`): every entry of
every menu with that id, a case list entry among them. The case list shows before any form
only when each entry needs the same case choice first. So
`menuScreens.ts::screenChoosesCaseFirst` answers for a screen and never for a module alone:
the app's first menu lists forms first, since no command is chosen yet; a screen that is a
bare case list opens on its list; a screen holding a form that opens without a case lists
forms first; and so does a screen any of whose entries asks for another datum first. Each
entry's first datum is read by what supplies it: a basic form's first selection, a selection
aligned with a root menu's taking that datum's id (`formLinkProjection.ts::alignWithRootMenu`),
and an advanced form's first load's `case_id_<tag>`
(`models/form_actions.py::LoadUpdateAction.case_session_var`), the tag held where a publish
keeps it or derived as `load_<type><n>` and stepped past a name the form's root already holds
(`advancedEntryDatums.ts::advancedLoadTags`, the domain's allocation that
`lib/commcare/placement.ts` names the actions with). The case list entry of a menu emitted
advanced asks for HQ's `case_id_case_<type>` (`entries.py::EntriesHelper.entry_for_module`),
the datum of a load tagged `case_<type>`. So contributors that choose different cases
(`chooses-another-case`), two forms of an advanced menu kept under different tags
(`form-chooses-apart`), and an advanced entry beside forms loaded under another tag
(`case-list-entry-apart`) each keep the screen forms first, while forms kept under the
entry's own tag ask for its case first with it. A submenu is a `<menu root>` of its own, no entry of the screen's
command, so it never keeps a screen forms first: Core asks for a case-first screen's case
before it lists anything there, the submenu tiles included, and Preview opens such a screen on
its case list, submenus or not (`navigation.ts::moduleScreenLanding`).
`lib/commcare/__tests__/screenCaseFirstParity.test.ts` holds that answer to the first datum
the wire gives every entry, and `MenuScreensRuntimeTest` holds Preview's landing
(`landsOnCaseList`) to Core over the `menu-screens` documents. A form of a submenu that creates a case of the type its parent's
first form opens never stands on such a screen: HQ's `entries.py::EntriesHelper.add_parent_datums`
matches its new case's `uuid()` datum to the parent's selection by case type alone
(`_same_case`) and gives it the selection's id, so HQ's build would list the screen case first
and the form, whose case block reads `case_id_new_<type>_0`, could not open there. The gate
refuses that form (`NESTED_MENU_NEW_CASE_TAKES_ROOT_CASE`), in a submenu that shows its forms
above as in one that keeps its screen.

**A submenu under a grouped list.** The same alignment carries the parent's first form's
`<case datum>_parent_ids` (`get_extra_case_id_datums`, written where the parent's list groups
its tiles) into every submenu entry. The companion reads the parent's chosen case, which a
submenu of another case type or a survey submenu never chooses itself, so it is held only
where a screen on the way asked for the case first. Where the parent's screen also lists a
form that opens without a chosen case, or a submenu's forms shown there (`formsInMenuAbove`),
whose entries need the companion first, it asks for nothing, and Core's computation of the
companion throws as the worker chooses the submenu, or the submenu's form on the parent's
screen, on Web Apps (`MenuSession.computeDatum`) and Android (`SessionNavigator.handleCompute`)
alike. Where the parent's list chooses several cases the companion reads the selection's own
instance, which no step of the frame loaded, and Core throws that the instance has not been
loaded. `TileGroupingRuntimeTest`'s scenarios bound it: a registration or a survey first
carries no companion, a case list entry beside the follow-up still has the parent ask for its
case, a submenu of the parent's own type chooses the case itself, and a parent of one
follow-up, choosing one case or several, asks for it first. The gate refuses the submenu
(`NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN`), the reader refuses it on a bring-in, and the
lane's manifest check classifies it from HQ's built suite at the parent's
`case_tile_group.index_identifier`.

**Which case list entry a screen lists.** A case list entry is a view command, and Core lists
a view only while the session still needs one of its datums (`MenuLoader.addRelevantCommandEntries`:
`if (e.isView())`, skipped where `getNeededDatum(e) == null`); Formplayer and Android both list
through `MenuLoader`. Before listing, Core has collected every datum all the screen's entries
need first, on this screen and each screen on the way (`CommCareSession.getNeededData` →
`getDataNeededByAllEntries`, asked over every entry of the command, relevant or not). The
rule has no shortcut by screen shape: an entry is listed exactly while one of its datums is
still missing after that collection, and choosing it opens the list of the first one. A
case-first screen lists, once its case is chosen, only an entry whose datums go past that
case, such as a menu above whose list chooses a child of the chosen case; the entry of a menu
that chooses exactly that case is not listed, and the menu shows its forms alone. A forms-first
screen collects nothing of its own, yet it does not list an entry whose case a screen on the
way already chose: a forms-first submenu under a case-first parent of the same case type is
one. A forms-first menu whose cases are chosen under a parent case (`parentCaseModuleUuid`)
lists its forms the same way, and asks for the parent after the command of a form whose entry
needs it; a parent's list goes on at the row, since the parent's datum names no `detail-confirm`
on a basic menu, where an advanced menu's parent load keeps it wherever an open action indexes
the load (`lib/preview/engine/parentCaseSelection.ts`, held by `MenuScreensRuntimeTest`'s
pinned-tile walks and, for the advanced load, by the compiled suite in
`parentCaseSelection.test.ts`). Back from a later parent's list of a chain pops the parent just
chosen and asks for it again (`CommCareSession.stepBack`), and App Tests walk these rules as
Preview does (`lib/preview/app-tests/navigation.ts`). Core never opens a lone form from a menu by itself: where the menu's command holds one
entry, `getNeededData` asks `getEntryForCommand` for the menu's id, finds no entry and returns
`STATE_COMMAND_ID`; Android opens `MenuActivity` on it (`HomeScreenBaseActivity.handleGetCommand`)
and Formplayer advances past a menu only under `cc-auto-advance-menu`
(`FormplayerPropertyManager.isAutoAdvanceMenu`, off by default), which Nova never writes. So
once a case is chosen Preview opens a form only where one was requested (chosen before the
case, a link's, a retained command's), and otherwise lists the menu
(`menuProjection.ts::previewRequestedForm`). A requested form opens without the menu being
listed, so no display condition is read on the way: Core reads a command's condition only in
`MenuLoader`, as it lists a menu, and a refusal a sibling form's condition would raise there
never arises. A form chosen from the menu after its case sits
above the case in the session, so one step back from it stops on that menu with the case held
(`CommCareSession.stepBack` pops the form's command and stops where the session waits for a
command, `shouldPopNext`; Android shows `MenuActivity`, Web Apps the selections less the form),
and a second reaches the case list with nothing chosen. Preview marks that target
`formChosenAfterCase` with the list that chose the case: a list whose own form menu listed the
form holds that menu with the case on a history entry of its own at the list's URL, so a step
back off the form shows it and a step back off the menu shows the list with nothing chosen
(`previewCaseListHeldChoices`, `lib/routing/previewHeldMenu.ts`); the entry carries its own id
and the held cases are kept with the Preview session that took the step, in memory
(`lib/routing/previewEntryRecords.ts`), never in the browser's history, so an entry of an earlier
session has none and after a change of worker, platform or Preview run Back shows the list, as a
case the previous worker chose has no standing in the next one's session;
a menu screen holds it in its selection, the trail reads menu, case, form as Web Apps' does, each
crumb cutting the session back to its screen and keeping every selection named before it
(`lib/routing/previewBreadcrumbs.ts::previewBreadcrumbLetGo`) and naming one
selection, as Formplayer adds a breadcrumb per step (`MenuSession.handleInput`): a parent case a
list off the trail chose, or a forms-first menu's list chose for its submenu, follows the menu
whose command asked for it and reaches the screen after it (`lib/routing/previewBreadcrumbs.ts`);
a menu's crumb keeps only the cases held as its command was chosen, those a case-first menu above
chose (`lib/preview/menuProjection.ts::previewSelectionsBeforeCommand`); and a crumb keeps only the searches recorded before the
screen it names, as `utils.js::CloudcareUrl.spliceSelections` keeps only the query data before its
cut, so a search that chose a submenu's parent case on a forms-first menu's list, after the
submenu's command, goes on the submenu's own crumb, the same selections deciding where a search
stands as where a case does (`lib/preview/searchStanding.ts::previewSearchPathModules`), while a submission lets every search go on the screen it lands on and leaves the earlier
history entries theirs, as Web Apps clears the query data only of the address it pushes after one
(`app.js`'s submit handler, `onSubmit`), and Home lets them go (`clearExceptApp`;
`lib/preview/searchStanding.ts`, each history entry naming the searches standing on it by id and
the session keeping, per entry, each search's context, `lib/routing/previewSearchHistory.ts`). A
history entry records only that its search stands: Web
Apps runs it with the answers the worker last gave its query, which the page keeps per query key
and no submission, crumb or Home clears (`CloudcareUrl.fromJson` over `Utils.getCurrentQueryInputs`,
written by every `setQueryData`: a Search press and a field changed as the client checks it, each
with every prompt view's answer, hidden ones included, `query.js::getAnswers`, and the Search screen
shown with none, after which Formplayer answers every prompt, a hidden one too, with nothing,
`QueryScreen.answerPrompts`), and Preview does the same on Web Apps: the list on show runs it and
settles it (`lib/session/previewSearchState.ts::searchWithLatestInputs`), and a menu or a form past
the list, where Formplayer's replay of the whole address runs the query step again
(`MenuSessionRunnerService.advanceSessionWithSelections`), holds the search completed with those
answers, so a form of a menu whose forms read the search reads what they find, the chosen case
standing as Formplayer's confirmed selection does (`RestoreFactory.isConfirmedSelection`), and the
list counts it again as it comes on show (`searchRunPastItsList`,
`lib/preview/searchStanding.ts::previewSearchArrival`; past a submission's commit Formplayer looks the
case up in the new results, `EntityScreen.setSelectedEntity`, which Preview does not), while Android's frame keeps the query
its step ran (`CommCareSession.setQueryDatum`), so a search that stands again there keeps its own
answers (`lib/preview/platform.ts::searchReplay`). Home also leaves every earlier address its
`selections`, and Web Apps routes a popped address to Formplayer's `navigate_menu`, which replays
them (`router.js::listMenus` → `menus/controller.js::selectMenu`,
`MenuSessionRunnerService.advanceSessionWithSelections`), so Back past Home shows that screen with
its cases, and so does Back within one task after a crumb let a case go: the Preview session keeps,
per history entry, the selections it was shown with and the task it was shown in (in memory, never
in the entry's state, which holds identifiers and topology only,
`lib/routing/builderHistoryState.ts`), and a
popstate onto an entry whose selections differ from the session's returns them on Web Apps before
the screen renders, taking up the entry's task again where Home ended it
(`lib/routing/previewSelectionsHistory.ts`, `lib/preview/platform.ts::poppedEntrySelections`);
Android has no address. A Web Apps form's address also carries its form session
(`menus/controller.js::selectMenu` sets `sessionId`), and Formplayer drops a request's last selection
when it names one (`advanceSessionWithSelections`, `nonAppNav`), so Back or Forward onto a form's
address shows the screen before the form; Preview's address is the builder's, which names the form,
so Back onto a form's entry opens the form with the entry's selections. Android's home screen starts the session over
(`HomeScreenBaseActivity.processCanceledGetCommandOrCase` → `CommCareSession.clearAllState`), so
Preview's clears every navigation fact and mints a new session there. A route back to a list goes to the one that chose the case holding no
form (`previewCaseListReturn`), the list ignores a form so chosen
(`previewCaseListFormRequest`), and the next case lists the menu again. A form chosen before its
case stays beneath it: one step back reaches its list, which opens it again.
`MenuScreensRuntimeTest` replays both in Core (`stepBacks`: `oneStepBack` and `afterStepBack`).
Preview replays the collection over the suite's datums
(`lib/preview/engine/caseListEntryListing.ts::caseListEntryStillNeedsDatum`), and
`proof/native/core/MenuScreensRuntimeTest.java` holds Preview's listing to Core's.

**A chosen case on the first menu.** Core retains a commandless Previous frame’s selected datum. Choosing a form or another menu whose command requests that datum reuses the case. Formplayer rebuilds the first menu with a fresh case choice. Nova offers Previous for forms listed on the first menu and describes the difference alongside the destination. On Android another command can use the same scalar datum to open its form on a case of a different type. Preview carries the selecting menu through the navigation and signs the selected case’s actual identity and type before submission. Links, menu endpoints and Register actions whose frames would put the first menu’s shared case before their first command retain their own eligibility checks.

### Multi-select case workflows

A case-list module chooses one case by default. In Web Apps it can choose an
ordered set with a maximum from 1 through 2,147,483,647. The default for that
setting is 100. `caseListConfig.selection` stores the multiple-selection
setting and its maximum. The
Builder, Solutions Architect, and MCP API all edit that same setting, and the
running Results screen uses checkboxes, a selected-count review tray, and an
explicit Continue action. Search, paging, Details, Back, and compatible nested
navigation retain the ordered set. A lower maximum never drops a choice
silently. Continue pauses until the worker removes enough cases.

In Preview, a configured maximum above 100 materializes the eligible case
list in Postgres under the authenticated worker and the saved blueprint. Page
requests select from that immutable population. The form receives the sealed
selection in its opening evidence, and the write transaction rechecks
eligibility, identity, order and the maximum before any effect. A compatible
form link can carry the seal with a receipt for the preceding submission. A
retry can return that receipt after the selection expires.

Multiple selection is a form-execution contract, not only a case-list display
flag. A form expression may read the selected set
(`instance('<datum id>')/results/value`), for example to count it; reading it
where one value is needed is refused. Follow-up and close forms consume the selected set. Answers
the own arm writes begin without borrowing a value from any selected case. The
own arm applies its one shared patch to every selected case: every nonblank
answer it writes reaches every selected case, while a blank answer preserves
each case's existing value; authored defaults and calculations count as
answers. A `capture-link` write follows that rule when the submission carries a
file, and each selected case stores the file's published address, which Preview
does not create. The operations that run per selected case (the own arm, a
session-targeted update or close, a create linked to the loaded case) run once
for each selected case, in array order, while form-level operations run once.
Two of them may write one property of a selected case, and one may close it:
HQ builds no Case Management block for such a menu, so the own arm is a Save to
Case block in that order too, and a device and HQ's server apply one case's
updates in submitted order and a close after them
(`casexml/apps/case/xform.py::order_updates`). The later update's nonblank
value stands on both, and the builder names it
(`lib/doc/casePlacements.ts::caseChangeOrderNotes`). The same holds on a
single-case follow-up or close form beside Case Management's appended block
or an own arm Case Management cannot state; only a registration refuses a
change that reaches its case before the form creates it.
A case change can use `selected-case-row-id()` in a write value or in its
conditions. The XForm reads the same ID from each bind's position, including
the group that checks for work and the individual property that stores it. Signed Preview reads the same ID
from the authorized selection for that iteration. An imported Save to Case
block keeps its owner row order, value and guard, including a missing text
guard where HQ and Core handle the source value directly.
An authored repeat remains the outer iteration and the selected-case order is
the inner iteration. The complete submission, every case operation and its
receipt, commits once or rolls back once. A
multiple-selection module therefore needs a follow-up or close consumer rather
than ending at an informational list.

Changing Case selection is one reviewed semantic transition. A pure document
planner follows the complete compatible form-link chain in both directions and
includes any bare case list parent/child handoff needed by the workflow. The
Builder names every module limit and persistent-tile change before one atomic
commit; a condition, case action, shared case read, or non-repairable direct
link leaves the document unchanged and opens at its owning form item. The
commit preflight validates only the exact affected module/form/link slice, not
the whole app, and confirmation replans against the newest document so a peer
edit cannot turn an accepted review into a stale batch. The Solutions Architect
and MCP tool expose the same result as `applied`, `unchanged`, or a mutation-free
`needs_changes` response carrying either the exact linked module identities to
confirm or the exact blockers to repair.

Case selection is module behavior, including for a form host that uses only
its default Results screen and has no authored work list. Workers choose one
record by default. A module can select several records once compatible
follow-up or close consumers exist. The architect authors that behavior through
the same atomic tools and document planners as Builder and MCP. The private
workspace can prepare dependent forms together before a valid checkpoint; no
separate build compiler schedules the selection change.

Results rows and tiles both support multiple selection. A grouped tile remains
one selectable group whose selection is its first case, its first match while
the list is filtered; its other body rows are display only. A tile cannot remain above a form because that runtime surface
looks up one scalar selected case, so enabling multiple selection clears only
`persistOnForms` in the same authored change and explains the consequence.
Menu navigation carries a set only between compatible modules: the same case
type and same selection cardinality, with a destination maximum large enough
for every set the source allows. A bare case list parent may hand that set to a
compatible child whose follow-up or close form consumes it. A child with a
separate single-case parent selector applies the authored parent filter before
starting its own selection. A related child of a several-case parent has a
separate limit in HQ's build. The generated scalar join receives the
selection storage ID and finds no children. Core's nested-menu proof retains
that runtime outcome.

At the CommCare boundary, HQ JSON carries `case_details.short.multi_select`
and `max_select_value`, while suite entries replace the scalar datum with an
`<instance-datum ... max-select-value="N">`. The runtime materializes the ids
as `jr://instance/selected-entities/...` `<results><value>` rows, and Search
claim sends all absent ids in one POST. The exact list/Search bytes are pinned
to
`commcare-hq/corehq/apps/app_manager/tests/test_suite_multi_select_case_list.py::MultiSelectCaseListTests`
and `data/suite/multi_select_case_list/basic_remote_request.xml`; the selected
instance and form shape are pinned to
`tests/data/form_preparation_v2/multi_no_actions.xml`. The separate session
endpoint fixture under `tests/data/session_endpoint_remote_request_multi_select.xml`
pins the session endpoint collection transport built on this datum foundation.

### Related-case Search results and derived project-space compatibility

Default Search filters use the exact names in HQ’s request configuration.
An ordinary property such as `x_commcare_service_region` remains a case
criterion. Pinned HQ keeps the key on the Search editor’s save, indexes its
value and returns the matching rows to Formplayer. Nova retains the filter’s
identity and publishes its edited value in place.

Search-result display has one shared supporting-case inventory. When an emitted
Results, Details, or Default-order calculation is exactly one parent-property
read, Nova asks the Search response to carry the related cases automatically.
The query emits `x_commcare_include_all_related_cases` with a true ref, while
the visible nodeset excludes rows marked `commcare_is_related_case=true()`.
Those rows can supply parent values without becoming selectable cases, form
data sources, or automatic navigation targets. A saved definition hidden from
both screens and absent from sorting does not change the query. HQ's
`tests/data/suite/search_command_detail.xml` pins the calculated parent read;
Nova's suite tests pin the additional query datum and exclusion bytes.

For apps created in Nova, effective Search derives a profile optimization
that indexes returned cases in Formplayer's temporary storage. Local CCZ
and new-app HQ JSON include it automatically. Direct HQ publishing adds it
when the target project space confirms support. If the advisory check is
inconclusive, a new app leaves indexing out and an in-place update preserves
the target's setting. The compatibility report explains when large result
sets may open more slowly.

Nova keeps unindexed Search on an app brought in from HQ with that result
mode. HQ's Search XML omits the relationship attribute on child connections.
Indexed Formplayer Search supplies `child` there and unindexed Search reads
the missing attribute as blank. An imported grouped Search keeps that
distinction in Preview and on publish. A grouped form's companion reads the
worker's restored cases, where the child relationship is available.

A working source can request indexing while the project's feature flag
suppresses it. The reader checks the flag through the connected HQ account
when a source requests indexing and offers Search. Nova keeps the original
request on the adopted HQ app and uses the observed effective mode in
Preview and local archives. A separate publish from that document keeps the
effective unindexed mode in the new destination. Review compares the
adopted baseline's mode with the connected space's observed mode when the
builder reads later changes.

A direct in-place update reads the target app source immediately before import.
Nova removes only its allowlisted derived profile keys, overlays the values the
current app still needs, and preserves every foreign profile member. When that
overlay is already current, the import omits `profile`; when the source or its
profile bag is missing or malformed, the app import stops instead of guessing.
A downloaded HQ JSON artifact remains a complete new-app description, not a
safe patch for an existing app.

Project-space compatibility is semantic on every public surface. Builder and
MCP name the app feature, its checked state, the consequence, and the next step;
downstream setting names, namespaces, and probe arrays stay private to the
CommCare boundary. Case search, CommCare Connect and worker-openable links to
captured files are among the required capabilities. Missing or
unverified required support blocks direct publishing before any remote write.
The large-Search optimization is advisory and never blocks construction,
Preview, downloads, or publishing. The design agent does not carry a deployment
constraint ledger; the explicit MCP compatibility read is deployment-only, and
the shared upload lifecycle always performs its own authoritative check.

The removed upstream `CaseSearch` fields `search_label`,
`additional_relevant`, `dynamic_search`, and `search_filter` are not modeled or
reproduced.

---

### Session endpoints and deep links

Modules, case lists, and forms own optional UUID-bearing entry points with stable,
app-unique external IDs. Renaming the destination preserves its external ID;
duplication remints both identities. Builder, SA, and MCP use the same granular
mutations. Required case selections derive from destination navigation rather
than a second authored graph. Only form entry points can explicitly bypass
display conditions; that choice never bypasses Project authorization.

The shared navigation projection emits matching HQ JSON and suite endpoints:
selection arguments, claim pushes, and a navigation push. Multiple selections
carry instance metadata and preserve ordered occurrences, including repeated
case IDs. Formplayer builds their instance directly from the endpoint’s comma
separated argument. The list maximum applies when a worker checks cases on
the list. Signed Preview binds the endpoint and stores each supplied occurrence
under the actor, worker, Project, app, run, and committed revision. The write
transaction verifies the same ordered occurrences. Case-list destinations omit the last
selection only when the regenerated frame actually reaches the list. Flattened
modules, case list registration forms, registry smart links, and unbound query
arguments are excluded. Formless modules retain their actual module-menu step.
HQ chooses the claim request's argument shape from the destination menu.
When a several-case destination takes a single parent case, HQ's claim
request refers to a selected-entities instance the parent never supplies.
The native build fails before release. Two scalar arguments for a parent and
child use the ordinary case datums.
HQ's `EndpointsHelper` and `WorkflowHelper.get_frame_children`, plus
`session_endpoint_remote_request.xml` and its multi-select fixture, define the
wire contract. Search, claim, and known-case hydration URLs all use the selected
HQ server.

Preview validates a committed document, persona, and complete case selections
against real Project data, then installs the navigation state atomically. It does
not simulate an HQ sync; a Web Apps entry point's launch posts its claim as a
claim row, as CommCare does. Unavailable cases, stale requests, and
invalid selections fail without changing the current Preview or choosing a
fallback case. Known-case navigation does not fabricate completed Search input.

Result calculations can address the displayed case, the matched cases, or all
records delivered with the completed Search, including supporting records.
CommCare Core contextualizes an unfiltered result case step to the displayed
case's position. An explicit predicate, including a predicate that always
passes, reads the collection without that contextualization. Predicates and
ordinals follow the returned fixture order before list display sorting.
Preview binds the SQL column to the displayed case and the signed result
membership and order. Its stored legacy cases with no status restore as open,
as HQ restores them. Paging uses the same signed result collection.

Core's `CaseDataInstance.hasTemplatePath` and
`EvaluationContext.expandReference` match the root at its depth.
On either a local or a returned case, `count(current()/../../results)`
therefore returns one. A saved alternative behind this test stays in
the exported formula. A case-only calculation uses its positive branch
on both routes. Only an actual Search can supply response data.
On Android a separate Search can open the local list before the query,
even when automatic launch is on. Both the guarded and unguarded reads
of the results can then stop the list from opening. Nova offers Web Apps
only when a column depends on that Search. An inline Search supplies
results on Android but leaves the submitted answers unloaded.
`EntityScreen.evaluateAutoLaunch` considers the actions returned by
`Detail.getCustomActions`, which excludes hidden actions. A layout that
uses a Search response must account for how the worker opens the list,
the selected case's Details and any tile that expands above a form.

Publishing records the exact uploaded entry-point manifest. Link generation
checks the released build's exact profile and suite, target prerequisites,
dependency availability, and the current publish generation before returning
HQ's normal working-app URL. A partial remote write invalidates prior eligibility.
The check is an observation at copy time: HQ chooses the recipient's build when
the link opens. It never probes a link by executing it, because execution may
claim cases. HQ IDs are explicit external inputs; multiple selections use HQ's
comma-separated transport and reject IDs that cannot round-trip. The domain,
CommCare, Preview, and deployment subtree contracts own the detailed behavior.

### Manual links into Search

Core defines every frame step against the source evaluation context. HQ's
manual link matcher leaves an inline hydration query pointed at the target's
old selection even when the following datum assigns another value. Native
`StackFrameStep.defineStep` reproduces the resulting missing-value failure
from both emitted suites. `projectFormLinks` uses automatic matching when all
non-query steps are identical to the manual projection, preserving authored
intent while letting HQ bind hydration to the actual source case. Otherwise a
manual query may only retain an existing source selection under the same datum.
`FORM_LINK_SEARCH_CASE_UNREPRESENTABLE` refuses incompatible manual assignments
at both shared mutation gates. Ordinary list destinations retain manual values.

### Local calendar consistency

Preview record expressions evaluate `today()` in the browser-supplied, validated
IANA timezone, using UTC only when no valid viewer zone is available. PostgreSQL's
connection timezone cannot choose the worker's calendar day. Form evaluation and
CommCare Core's `XPathTodayFunc::evalBody` / `DateUtils::roundDate` use the local
calendar. Isolated app journeys run their form workers, record queries and
submission expressions in the evaluator's process timezone and include that
clock in observations. This is not a geographic timezone inferred from a place.
The Postgres regression uses independent Intl calendar projections in zones
25 hours apart and non-UTC connection settings, so it exposes the midnight
disagreement at any test execution time. A Nova-authored comparison of two dates and times
compares the moments on every device: Nova lowers each operand to zone-free
integer microseconds wherever a device evaluates it, Preview evaluates that
same text, and Postgres compares instants. When a list calculation draws a
fresh value inside the text of a moment, the case store reads each field as
the device does. The printer and the case store share the calculation for
both an instant comparison and a conversion to the worker's local clock.
A person who opens such a form in
HQ's form builder sees the longer lowered formula in the logic field; it keeps
its meaning.

An incoming bare comparison that would otherwise turn into an instant
comparison carries `heldCoreComparison` on the comparison itself. Core's
ordering converts Dates to local day numbers and timestamp text to NaN.
Equality follows the Boolean, number and text conversions of `XPathEqExpr`.
Preview evaluates the preserved operator. Case queries keep that distinction
between stored text, typed values and quoted literals. Reading Nova's
generated instant formula recovers its original instant comparison. Server
Search uses HQ's own query rules.

### Live counted repeats

Count-bound repeats follow CommCare entry semantics: increasing a count adds
rows, while decreasing it retains created rows, their answers, and their case
operations in the submission. A count is a whole number: an integer
question, an integer single select or a Hidden Value calculated as one is read
directly, and anything else is a formula Nova keeps in `nova_count_*`, beside
the repeat, preserving each enclosing row's context. A query repeat's rows are
a snapshot at the opening event in model iteration. Its ordered ID assignment
runs first, then its count reads the IDs visible at that moment. Both values
survive edits and resume. A query can use an earlier answer, a fallback or a
worker's profile. The count placement follows later answers and hides rows
past the result. An explicit choice of timing on an already published list
reviews the change to the row identifiers' export addresses. The reader
distinguishes a missing required ID, suppressed initialization and an absolute
inner index that could select a different outer row. Republishing
removes old `__nova_count_*` paths and their HQ export columns; expression counts
introduce `nova_count_*` columns. No blueprint migration is needed.

### Native case timestamp columns

Core's `CaseChildElement` exposes `date_opened` and `last_modified` with
`DateData`, which rounds to a calendar date before suite Results/Details
expressions read them. Nova retains real datetime storage and server-search
semantics. A fresh restore reads both calendar days from HQ's UTC wire dates,
on Android and in Web Apps alike and in every zone: HQ writes `date_opened` as
the UTC date and `date_modified` as UTC text, and Core's
`DateUtils.parseDateTime` keeps that text's date fields while moving only the
clock into the device's zone, so `DateData` rounds to the UTC day
(`proof/native/core/RestoredCaseDayRuntimeTest.java`).
For an unsynced device transaction the opening day of a newly created case
and the last modification day come from the local submission date. A signed
Preview continuation carries these dates into the next form until a fresh
restore supplies them. Calculated sorting uses the same reading as its list. A custom business-event datetime is
required when a workflow needs visible time of day; changing a metadata
column's format cannot recover a discarded clock.

Primary source: `commcare-core/src/main/java/org/commcare/cases/instance/CaseChildElement.java`
and `org/javarosa/core/model/data/DateData.java`. Native replay of exact suite
Text templates confirmed date-only Results and Details despite retained
nonmidnight case metadata. A separate custom-property transaction retained its
full ISO timestamp and formatted clock. The full ISO pattern `%Y-%m-%dT%H:%M:%S.%3%Z` matches native datetime
serialization. Current Core can retain the source calendar date when timezone
conversion crosses midnight; Nova follows that existing custom-string parsing
behavior. Full timestamp storage does not establish universal cross-timezone
localization.

Because a device holds `date_opened` and `last_modified` as days, in every slot
a device evaluates an ordering of either against a date and time that is not
day-aligned is refused, and so is an equality with any date and time; an
ordering against a day-aligned one (a date turned into a date and time, or the
other system date) compares by day, and a comparison with a date is refused as
any date against a date and time is. In search results `date_opened` is the
UTC day HQ writes and takes the same day rule. XML results keep HQ's
`last_modified` instant. When Formplayer indexes the response,
`CaseSearchHelper.shouldParseIntoCaseSearchStorage` and Core's
`CaseChildElement` give the worker calendar days for both fields.
Preview and App Tests use the same response mode for Results and Details.

Postgres reads hold what the device holds: a `casedb` system date compared with
an instant is that day's midnight in the worker's zone, which is the instant
the device's lowering reads; an explicit coercion of a date is its UTC
midnight; and naive datetime text is UTC. The database connection's zone
decides nothing.

For a server Search, a calendar comparison on an opening, closing or
modification timestamp uses HQ’s project-zone midnight boundaries.
The reader retains the written spelling while Preview binds the parsed day.
A text answer is interpreted by the same query-time date parser. The index
holds millisecond timestamps and fills the query's upper whole-second bound
through its final millisecond. This matters when a result falls in the
first second of the next day.
Search compares header keywords against the text indexed by HQ. A numeric
case type can participate in a range through its indexed value. A fixed
numeric keyword follows Elasticsearch’s numeric spelling, and a numeric
zero in a header equality requests an empty field. Quoted values use their
text directly.


### Case choices inside forms

A case choice set can order the available rows by one property of the chosen
case type. The writer emits a typed child or attribute reference as the
itemset’s sort expression. Core compares the property’s text in Java string
order and reindexes the choices. Preview applies the same stable comparison
after the device-context filter and keeps record IDs as the answer values.


Single- and multiple-choice questions can use the worker's available cases as a
source, with a declared type, a label property and an optional typed filter.
The source saves exact case IDs and emits standard casedb itemsets in both local
and HQ exports. Candidate records and the form's scalar selected record have
distinct typed references. Filters admit earlier eligible answers, worker values
and existing case relationships; no filter expands restore scope. Preview uses
its existing captured device snapshot.

A single-select question over all available cases emits the bare casedb case
nodeset with `case_name` and `@case_id`. The optional `status: open` or
`status: closed` adds the matching `@status` predicate over that same snapshot. It
can offer retained cases outside the
current Blueprint catalog because Preview's existing snapshot already covers
the authorized worker restore closure for the app and Project. The form
treats the answer as an opaque ID. A case operation checks the live target
against its expected type when it resolves that ID.

A batch attendance workflow uses a stable roster query, per-row identity, and
explicit updates conditioned on final checklist membership. It does not bind
repeat membership to the changing answer: initialized repeat rows survive
deselection. The native case-choice proof exercises changing answers and actual
Core case processing for both export paths. Mobile reports and arbitrary
choice-source nodesets are outside this source contract.


### Case image files and generated keys

An image-map row owns its saved language map, including absent entries, explicit blanks, and former language codes. Package selection and displayed strings use different rules. HQ first prunes media against the full app's ordinary carriers, then selects the named profile's languages from that eligible set. For an image-map carrier, `ModuleMediaMixin.all_media` reads the requested code followed by the app's language order. A present blank can stop a file from qualifying for the media package. A missing named locale string can still fall back to the first nonblank value in the installed language order.

HQ's generated image keys attach to a row in a physical list, case detail, or standalone Search screen. The reader joins each source key to the column and row identities. The publisher derives the key from the current output of that view. A saved image override changes the locale string, while the ordinary carriers still decide which bytes install. The uploaded target logo is also a carrier in the full app and every named installation. An image from Nova’s bundled catalog keeps its identity if HQ reuses the published file on another menu, in a case view, on a lookup button, or in a form. Where the same image uses several addresses, it is the address that must install. Nova joins matching Results and Details rows only where their addresses are carried by the same installations. It can retain the address named by a generated override even when its only ordinary carrier uses a former language code. The local archive and signed Preview use the same modeled package rule. The suite oracle still rejects a missing file introduced by Nova. An imported unavailable address is held only at its exact image locale and value, so it cannot excuse a missing dependency in another slot.

Web Apps trims the address for case list images, including tiles, and case detail images before resolving it. Plain HTTP goes directly to the browser. Other addresses must match the released media map after trimming. Android resolves its installed file aliases separately. The reader and publisher preserve the original locale value for both platforms.

Menu pictures and recordings use the ordinary media maps to determine which
files are installed. Their generated App Strings values then select an address.
In the worker's named locale Core reads the first physical line of an override.
HQ builds the default locale by reading the saved locale tables back and taking
the first nonblank value in installation-language order. Nova's archive and
Preview use those same two steps for pictures and recordings. The reader checks
the decoded address when identifying the only ordinary carrier of a file, and
keeps the builder's original spelling for publishing. A carrier under a former
language can supply the full release while a named installation omits the file.

HQ also packages ordinary files on a saved Register action suppressed by
Display Only Forms. Nova retains a referenced picture or recording there
with the original form identity and language placements. The action stays
hidden. The build still requires a valid registration or selected-parent
follow-up and applies the advanced menu's case loading rules. A return from
the same form can reuse a menu command shared with a parent, so the reader
checks whether both Register return paths could run after the same action.
An explicit after-submit destination takes precedence.

## Inline choice initialization

An inline choice question receives the value the form calculates or preloads.
Its effective relevance and the worker platform determine whether the control
can display the value. The structural gate can reject a fixed unoffered answer
when the app runs on Web Apps alone and the question always appears. It also
rejects a fixed leading empty selection which Core cannot initialize.
Conditional answers and potential case writer mismatches are checked when a
worker reaches the question. The read-only starting-value audit follows returned
branches, Hidden Values, case writes and automations across forms for support
and recovery.
A numeric case operation can copy the restored text of a case property. The
expression evaluator keeps the identity of the selected source through
conditional branches and fallbacks. The store validates fresh numeric answers
and calculations against the destination declaration. A copied leaf keeps its
spelling under that declaration, including leading zeroes and nonnumeric text.
The case store uses the signed entry's case rows when the form supplies them.

Core holds a nonempty unmatched Selection but refuses its label and
restoration. Formplayer attaches a choice while rendering a relevant question.
Web Apps Preview names that question and its stored answer when the choice
cannot attach. The Android widget presents the matching rows, and Preview
shows the unoffered answer separately so the builder can test a replacement.
Leaving the visited screen saves the displayed rows, including a blank answer
where the widget had no selected row. This follows Android's question screen
save and leaves unopened case data untouched.
The pinned evidence and retained regression are recorded in
`docs/research/inline-choice-starting-values.md`.

For a tab over an explicit collection, HQ’s `get_child_case_types` independently reads the tab’s child type from every search-enabled menu of the matching case type. Nova keeps it as `rowSource.includeChildrenOfType`. Search expansion includes related cases even when the detail collection does not display them.

## Forms listed in another menu

One form may appear under several menus. A route refers to the source menu and forms by UUID. Both menus open the same form identity, namespace, edits and case writes. A route can exclude source forms and own separate deep links, case details and search. Child routes follow the source hierarchy while retaining their own settings. Selecting a shortcut's source initially copies that source's parent. An HQ move of the source itself preserves the shortcut's stored parent, which continues to locate its commands and Register return. Moving an ordinary submenu reconciles the shortcuts of its old and new parents. Nova holds both parent references independently. HQ `models/modules.py::ShadowModule`, `views/utils.py::handle_shadow_child_modules`, `suite_xml/sections/entries.py::get_datum_meta_module` and `suite_xml/post_process/endpoints.py` define the wire behavior. The reader binds stored exclusions and endpoint references to real source IDs from the application API and keeps those deployment identities through subsequent reads.

In a Basic shared entry, the source supplies the case types, selection limits and ancestry of each case picker. The listing menu supplies the last picker's filters and details. When both menus configure a parent list, the listing can also supply the immediate parent's screen. Any earlier selections still follow the source's ancestry. The signed opening binds the cases chosen on that route to the same form and transaction. When the form's next step opens itself, Preview keeps the listing menu and its selections.

### Case creation IDs supplied by deep links

A source form can choose case creations whose IDs an external link supplies. Each choice names a case operation UUID. HQ stores these choices even when the source form has no deep link of its own. `entryPointProjection.ts` resolves the UUID on the actual ordered frame after parent alignment. The writers put the resulting argument ID in HQ's form and the suite. A computed ID replaces its own value on the navigation frame. Only eligible selection arguments create claim frames. The deployment manifest retains this argument order with the verified suite signature. Preview validates the operations and checks ID availability in the app and Project before installing selections or writing claims. The case transaction allocates a supplied ID only for the creation the committed form exposes, refuses an occupied ID, and replays the receipt for the same submission.
### Several paths to the same form

A person can add another entry to an advanced menu and select the form whose questions it opens. Editing those questions or their record changes affects every entry. Each entry chooses how to find records at launch, what it is called, when it is visible and where a worker goes next. The Builder opens the parent when a person wants to edit its questions and shows the opening choices on the entry that owns them.

The wire distinguishes a command from a resource. HQ's `ShadowForm._merge_actions` walks just the extra load rows. A repeated parent tag keeps its writes and replaces the selection, and a new tag supplies an additional read-only record. Open actions come from the parent. HQ's form picker restricts the parent to an ordinary advanced form. A shared entry whose parent questions or case changes require an absent load cannot submit safely. Nova identifies the dependent entry and lets the person restore that opening choice.

On Android, a standalone Search result or an automatic form link can
supply the case ID directly. Web Apps rebuilds the original list and
checks the supplied ID against its rows. A local list still respects
the parent selected for that choice. Preview and App Test bind the
form’s answers to that entry’s primary IDs. A later selection or a
supporting row returned by Search cannot replace them.

The original form supplies the type printed in its Save to Case blocks.
Even a close can carry an update of the declared type, and a check on
an external ID can write that type in a second block. A shared entry
changes the selected ID. Its list type cannot replace the type in
either update. A saved close with no update leaves the type alone.
An update that writes only a connection can also assign a case type.
Preview follows the selected ID and applies these changes in submission
order. The resulting type determines which case can hold the connection.

HQ's `ShadowForm.source` keeps the parent's XForm. A Save to Case update or
close that takes a selection ID directly follows the replacement. A lookup
by case ID and type keeps the parent's filter on the opening case database
(`xform/caseOps.ts::emitTarget`). A miss cannot widen a property on the
replacement type. If the block runs with an empty ID, Core rejects the case
block (`CaseXmlParserUtil.validateMandatoryProperty`) and HQ rejects the
submission (`casedb_base.py::get`). A condition can omit the block entirely.

### Automatic location on submitted forms

Ordinary apps can request an Android device location for all forms, or on
individual forms. Turning the app setting off reveals each form’s independent
choice. Connect requests location on every form. HQ’s basic and advanced form
settings keep their own value even when the app requests location. Its build adds
a metadata node, geopoint bind, and targeted sensor action whenever either
switch requests it. A geopoint question still records what the worker answers.
On Android, the sensor can supply a fix if permission and a reading are
available. Web Apps submits no automatic fix. Nova Preview and app tests accept
a simulated fix and return the committed submission location separately from
question answers. These behaviors originate in HQ’s `FormBase.get_auto_gps_capture`
and `XForm._add_meta_2`, and Android’s `PollSensorController`.

### Searches supplied by a project space

A menu can ask an external search in a CommCare HQ project space for matches.
The app names that dependency once and menus reuse its identity. Visible or
hidden answers and ordered named values describe the request. Result details
and expressions describe which fields the app reads. A result needs a case ID
for the worker to claim it. A returned field whose type is unknown is text.

The destination owns the service ID, configuration and data. An import from
HQ associates the observed ID with its source project space. Reviewing later
HQ edits compares the two saved source definitions and the proposed local
binding. On another destination a contributor chooses the ID. Direct publish,
manual import files and Android packages check the destination's capability
before writing or generating the artifact. The ledger fences the intended
binding at each dispatch. A change to the query behind the same remote ID
takes effect for installed apps and leaves the app's own source unchanged.

HQ runs either its active Elasticsearch search or active ProjectDB query.
Elasticsearch results can carry real case index edges. ProjectDB columns are
text children, including a column named `index`. Inline selection under a
parent still needs a real edge. Ordinary selection uses the returned case
elements. Preview and App Tests show the prompts and explain where the search
runs. They leave the actual search and claim to the connected project space.

## Android answers from another app

A text question can own an Android action, named expression inputs and
named return destinations. A second input references the owning question by
UUID and keeps its own datatype. A destination is a question in the same form
whose concrete repeat row is known at each invoker. The action's head ID,
input appearance and response paths derive from those identities at emission.
Copying a group copies its internal request and result references. A callout
owner's question ID is unique among the form's callout owners.

HQ's `ApplicationBaseValidator._validate_intents` checks the action against
the three actions in `vellum-app-callout-templates.yml`. Custom integration
admits every action. Templated integration alone admits those three, including
an existing configuration of their inputs and outputs. Vellum's
`intentManager.js` requires the custom feature to create arbitrary actions or
edit their mappings. Referencing a callout from another ordinary input adds no
second plan requirement. The standalone control requires Android. On its own
the auxiliary appearance is ignored in Web Apps.

Android's `IntentWidget` supplies the current invoking answer on relaunch.
`IntentCallout.processResponse` selects the native identity registration,
verification or identification parcel, then Simprints registration, then the
generic result. The latter writes the primary even when absent. Named values
come from the bundle when supplied, otherwise the direct extras. Destinations
keep their own datatypes and contextualize at the invoking repeat row.
Cancellation, a missing handler and an unreadable parcel keep the current
answers. When two present names fill one answer, Android's handler enumerates
its form-side response table. Preview uses Android 15 libcore's
`java.util.Hashtable` traversal of a newly parsed form. Different Android
versions and restoring the table from a cached form (`ExtWrapMap.readExternal`)
can change the surviving answer. The inspector identifies overlapping mappings.
A local Preview result applies those same writes. File results go through the
entry's attachment staging and submission ownership boundaries. The stored
schema adds an optional field property, so documents saved before support keep
their representation and can use the capability on their next edit.


### Calculations that read generated case transactions

The form's primary instance contains the case transactions that the device
will submit. A calculation can read its generated case ID, name, type, owner,
modification time, update properties, and the ID, type and relationship held
by a case link.
The expression identifies the case change by
UUID and names the part it reads. The compiler locates it in the emitted
instance, including related-case chains and separate close blocks. Renaming
a property rewrites its write and its references together. Wildcard reads
use the ordering, attributes and relevance of the emitted instance.

A filter on a named repeat step sees the repeat rows, including rows without
a descendant case transaction. Filters on case value steps apply within each
parent that the preceding steps reached. Each successive filter sees the
remaining siblings in their new order. A relative reference inside a filter
reads the candidate row. A `current()` reference reads the original
calculation's row. A count can use all matching leaves. A conversion of that
collection to one string fails when it reaches more than one value and the
submission leaves the cases unchanged.

Load-time reads honor the order of the form's starting values and generated
actions. Preparing a selected-case repeat sets its IDs and count during
initialization. Core creates its case transactions when it walks the repeat.
A starting value can therefore see the count while a read of the generated
case IDs still returns an empty value. A calculation updates after the
transactions appear. In an authored repeat, insert actions run before the
new row's dependencies and its own calculations are initialized.

For a fresh case inside a repeat, Preview and the signed submission use the
same derived ID. They share the form entry and case operation identities,
the authored row token when there is one, and the selected case ID when the
operation runs per selected case. This keeps references stable through row
reindexing and a submission retry. Postgres derives these IDs from the
signed opening and the submitted row structure before applying any case
changes.

### Answer writes through an undeclared case link

A Basic follow-up or the first manually selected Advanced load can retain a direct
`parent/property` or `user/property` answer when the HQ app omits the linked
type. HQ builds the selected case’s index ID into the update block. Nova retains
the literal path and its original placement. Preview authenticates the opening
and verifies its exact current edge before it types and writes the answer. A
single form can therefore save to cases of different types on different entries.
The pinned editor, Core and HQ case-processing witness is
`proof/editors/test_first_advanced_parent_write.py`.

A first, unindexed Advanced load can prefill a question from a named restored
connection, including a hyphenated or supported non-ASCII name. Nova keeps the
assignment with that load and follows the worker’s actual links. The same proof
uses two destination types, then republishes and reopens the original app. It
also checks the corresponding indexed loads, which the pinned HQ build rejects
at the stored property-path key.

## Search choice paths

A Search choice field can store four typed expressions for the selected
nodes, per-node label, value, and sort. Keep the selected HQ editor table by
its Project identity separately from the data the device reads. The reader,
suite, HQ JSON, and Preview resolve the same node paths. Core builds these
bindings before it evaluates their predicates. A parent path in a binding
fails when the screen opens. A parent read inside a predicate is evaluated
at runtime. Search does not run the form itemset's descendant check on its
label, value, or sort.

The Case List editor’s selected table can differ from the choice source.
For example, the worker’s case-sharing groups can supply the choices and
their IDs even though the editor keeps a lookup table. HQ builds the paths
independently of that setting (`remote_requests.py::build_query_prompts`).
The editor reads the selection’s table when opening the page and requires
all five settings for both selections and checkboxes on save
(`case_claim.js::_getAppearance`, `views/modules.py::_get_itemset`).
The first publish can restore an omitted editor table from the lookup
root of the rows path, including when the selected nodes lie below the
items. It records `list-settings-respelled` at the table setting. A read
inside a predicate or projection does not identify the table. An incomplete
binding stays a refusal. In particular, Core preserves the original order
without a sort (`ItemsetBinding.sortChoices`), so adding a label sort could
reorder choices.

HQ’s `UserGroupsFixtureProvider` restores a `groups` element containing only
the worker’s case-sharing groups. Both `groups/group` and `groups/*` select
those rows. Preserve the authored spelling on the typed `worker-groups`
query. If the worker has no such groups, Core cannot find a template for
the child step and `ItemSetUtils.populateDynamicChoices` stops Search. A
valid collection filtered to zero matching rows can still open.

A lookup path names the fixture root. It can then select rows or values
with a wildcard. A predicate on a selected lookup value can climb to the
row that supplied it and read another column or attribute by identity.
Search’s current and legacy answer instance IDs refer to the same nodes.
Preview uses the order in which Core’s Java map returns those answers,
including tied sorts and positional predicates.

HQ’s suite builder discovers table, worker-group, and place dependencies
in the choice rows, starting values, and other entry expressions. It skips
the label, saved value, and sort paths. A choice can read a fixture through
a projection when the entry loads it elsewhere. An unevaluated branch can
mention a fixture the entry does not load. Import checks the declarations
of reachable Search entries. Preview uses the selected form’s entry and
the selected installation profile when evaluating choices. Starting values
and hidden Search answers read the worker’s restored groups and places.

The Core binding `jr:itext(…)` stores a translation key in each choice's
label slot. Formplayer displays the plain label as blank and keeps the
choice's saved value. Pinned Android fails when its single-choice picker
or checkboxes try to display the missing plain label, including for a
field hidden in Web Apps. Nova’s platform declaration checks preserve the
binding for Web Apps. A closing parenthesis inside the translation-key
path truncates the path in Core and prevents Search from opening.
