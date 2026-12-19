# lib/domain — the blueprint vocabulary

The shape every surface speaks. The agent (`lib/agent`), the doc store (`lib/doc`), the builder (`components/builder`), the wire emitter (`lib/commcare`), the case store (`lib/case-store`), and the preview engine (`lib/preview`) all bind against the Zod schemas here and cross to each other only as these domain shapes. This package is a leaf — it imports none of them.

`workerReadiness.ts` projects saved roles, effective persona values and assignment
gaps for both ordinary authoring tools and Preview setup guidance. It accepts only
worker and organization collections. These are configuration facts; persisted
worker answers and actual navigation determine runtime eligibility.

**The schemas ARE the reference.** `blueprint.ts`, `fields/*`, `forms.ts`, `modules.ts`, and `expression/` (its own `CLAUDE.md`) are the authoritative shape; this doc holds only the few truths the schemas can't state.

**Persisted numbers use one injective JavaScript/JSON contract.**
`jsonNumber.ts` is the shared leaf for every Blueprint numeric slot. Values
must be finite and not negative zero; an integral value must be a safe integer.
This matches the exact-text JSONB loader: non-integers persist through
`JSON.stringify`'s unique shortest round-trip decimal, while values that JSON
would silently alias are rejected before mutation construction. New numeric
slots reuse this leaf in addition to their own positive/nonnegative/integer
range, never a bare `z.number()`. Tests execute those schemas and numeric
round trips; a source import or helper name cannot prove slot admission.

**A `.regex()` here is published, not private.** Every pattern on a schema a
tool accepts is delivered to MCP clients and forwarded to model providers,
whose regex engines are not JavaScript's and who refuse the whole tool over one
pattern they cannot read. Write patterns every engine reads the same way:
escape `[` and `]` inside a character class (a bare `[` there opens a nested
class elsewhere, and Biome's useless-escape fix needs a reasoned suppression),
and use no lookarounds or backreferences. `lib/mcp/__tests__/servedSchemas.test.ts`
compiles every delivered pattern with the Rust engine.

## BlueprintDoc — normalized, with derived state stripped at the boundary

An app is UUID-keyed records (`modules` / `forms` / `fields`) plus membership arrays (`moduleOrder` / `formOrder` / `fieldOrder`) — not a nested object tree. A child menu remains an ordinary module record and names its parent by UUID.

Sequence is plain array position. Position belongs to the collection, so entities and nested members carry no parallel `order` key. Every stored ENTITY has a required UUID (modules, forms, fields, user properties, user types, personas, organization levels, location properties, and automations, plus case-list columns, Search inputs, case operations, mapping rows, inline select options, and every addressable automation child); nested members that are not entities, such as case-operation writes and links, and catalog properties and their options, are identified by position and their own keys instead. Hydration restores only derived indexes/prototypes and never invents identity or repairs sequence.

**A membership array IS the sequence.** `formOrder` is keyed by module and `fieldOrder` by form-or-container, so a hierarchical collection's array also says which parent an entity belongs to. A FLAT top-level collection (`userProperties` / `userTypes` / `personas` / `organizationLevels` / `locationProperties` / `automations`) has no parent to express, but it carries an array for the same reason every other collection does: position belongs to the collection, not to the member. A position stored ON the entity has to be computed from the sequence its author could see, so two people adding from one document compute the SAME position, and nothing sorts between two equal positions, which silently strands every later insertion between them. The record and its array cannot drift: `assembleBlueprint` throws when they disagree. All nine top-level entity kinds share one GLOBAL entity-UUID namespace because `blueprint_entities` persists them under one `(app_id, uuid)` primary key. The validator rejects a duplicate before commit and `decomposeBlueprint` repeats the check against each entity's own `uuid` before row assembly, so two identities can never collapse into one durable row. The case list is the one collection with TWO sequences over one set: `caseListConfig.listColumnOrder` and `detailColumnOrder`, both required, both naming every column from birth whatever its visibility. Read either through `orderedColumns(config, surface)`; the `columns` array is the set, and its position means nothing. One slot is derived and NEVER persisted: `fieldParent` (the field→parent reverse index, rebuilt from `fieldOrder` on load). The reference index is no slot at all: it is an answer of the document, built on demand and remembered for its value (see `lib/doc`). The type system enforces the strip: `PersistableDoc` is the on-disk shape, `BlueprintDoc` adds the derived slot for in-memory use, and `PersistedBlueprint` (a `never`-typed wall) is what every writer takes so an unstripped doc can't serialize its derived state.

`appSettings` is a required root object: `showSavedForms` and `showIncompleteForms`, both off in a new app, and the optional platform declaration `runsOnlyOn`, `"web-apps"` or `"android"`, absent when the app runs in Web Apps and on Android, which a new app declares. Both is the absent key, never a third value. The author chooses the declaration and nothing infers it from a feature; `platforms.ts::declaredPlatforms` is the one reader of its meaning. `setAppSettings` patches the object, and `runsOnlyOn: null` clears the declaration. The fifteen other profile settings Nova states are constants of the emitter (`lib/commcare/appProfileSettings.ts`) and not yet slots of the document.

`platforms.ts` is the table of where each feature runs: `PLATFORM_FEATURES` reads each feature an author can use as running, ignored, unavailable or different in Web Apps and on Android, with the clause a person reads about it, and holds the sentence builders every voice of a platform refusal or difference is built from (`platformSentence`, `platformPickerLine`, `platformRefusalMessage`; a platform inside a sentence is always `inPlatform`'s "in Web Apps" or "on Android"). `platformUses.ts` finds every use of a feature in a document with its owner and site. The two features whose notes describe form logic that Web Apps works out again on each answer (`random()` and `uuid()`, `sleep()`) are not uses in a case list's filter or calculated sort, which both platforms evaluate once per case as the list loads; the notes beside that filter and sort say what differs there. A use a declared platform cannot run is refused at the commit gate on two channels from this one source: a structural use by the platform rule (`lib/commcare/validator/rules/platforms.ts`, `PLATFORM_FEATURE_UNAVAILABLE`), an expression leaf by the checker's `arm-unavailable` reason `platform-unavailable`. `contentRunsOn` reduces the uses to the platforms the content allows, which test fixtures (`buildDoc`) and the declaration planner (`lib/doc/platformDeclaration.ts`) read. The table stands for the surface manifest's per-platform readings and is held to them by `lib/commcare/surface/__tests__/platformFeatures.test.ts`; both files stay in `lib/domain` because the builder offers from them and `components/**` may not import `lib/commcare`.

A row can carry a **target condition** (`PlatformTargetCondition`): one platform's reading holds only on a project space that has a publish capability (`capability`, checked by the project-space probe) and a plan feature (`planFeature`, confirmed by a person), and `unavailable` says what the worker meets elsewhere. Address search is the one today: Web Apps runs it only with `CASE_SEARCH_ADVANCED` and the `geocoder` privilege (`cloudcare/views.py::has_geocoder_privs`) and otherwise saves "Not Supported by Web Entry". The commit gate never reads a condition, since a document is valid whatever project space it goes to. `targetConditionUses` lists the uses of each condition's platform the app declares (Android alone meets none), and publishing, the export listings, Preview and both bring-in reviews read that one list. The domain names the ids as literals; `lib/commcare/__tests__/targetConditions.test.ts` holds them to the publish registries.

`questionId.ts` is the one question-id grammar: `QUESTION_ID_PATTERN` (a letter first, then letters, digits, underscores and hyphens, never starting `XML`: HQ's form builder's grammar), `RESERVED_QUESTION_IDS`, `RESERVED_CONNECT_BLOCK_IDS`, and `editorSafeQuestionId`, the one normalizer every minter and every refusal's offered replacement use.

A record type is named in reference text as `#<type>/<property>`, or `#record/<type>/<property>` where the type is one of `HASHTAG_FIXED_NAMESPACES`; `hashtagSegments.ts::caseReferenceText` and `readCaseReference` are the one printer and reader.

`modules.ts::CASE_SEARCH_BUTTON_LABEL` is the search button's one text, a display constant like the search screen's default title. A search with no title holds `searchScreenTitle` `{ kind: "none" }`; `searchScreenTitleText` is the one reader. A lookup-backed search input may name a `sortColumnId`.

## Localization is an overlay over canonical source content

`localization.ts` owns app-language identity. The ordinary Blueprint slots
remain the canonical source-language values; `AppLocalization` stores only
target-language entries plus provenance and review state. An absent root means
the canonical English-only state (`eng` source, default, and sole order
entry) and is never materialized. The source language has no duplicate target
map, the default language is first in `languageOrder`, and every other app
language has exactly one map. A language is `AppLanguageIdentity`
`{language, script?, region?}` for a registered language. ISO/CLDR provide
its names, script choices, English descriptor and writing direction. An app
may also hold `{kind:"project",language:"qaa"}`, identified by its exact code.
`languageTag` and `parseLanguageTag` carry both kinds through map keys,
mutation references and `?lang=`. The registered key keeps its spelling.
The project key is `project:<code>`. The code cannot be changed while the
identity exists. The optional `rtlProjectLanguages` record holds the project
languages whose Builder and Preview text reads right to left. The schema
closes those keys and each wire code over the app's actual catalog.
`localization.wireCodes` retains the spelling chosen when each language
joined, including older registered-language bindings.

`translationUnits.ts::collectTranslationUnits` is the ONE inventory of static
worker-facing strings. A unit id is an injective, versioned projection of stable
owner identity plus semantic slot, never visible text. Case-property option
values are their semantic key, and two options of one list never share one:
`SELECT_OPTION_VALUE_DUPLICATE` refuses it among a select's written choices and
`CASE_PROPERTY_OPTION_VALUE_DUPLICATE` in a case property's catalog, compared
as exact strings, as HQ's form builder and Core compare them. The unit id's
same-value ordinal stays as the projection's own guard for a value that
repeats, which no admitted document holds.
Builder, tools, Preview, translation orchestration, and wire emission resolve
language values through `resolveTranslationUnit(s)` rather than independently
walking labels. Each target entry fingerprints the current source.
Source fingerprints serialize schema-canonical values. Semantic comparisons
accept equivalent legacy `source-v1` JSON key orders after strict kind/value
validation; malformed fingerprints never match. Text, reference identity and
prose order remain significant. This leaves stored translations and review state
intact without relaxing request, revision or receipt digests.
Missing and out-of-date entries fall back to the canonical source; an out-of-date explicit
value remains stored for review but is never emitted as current. Prose
translations preserve reference identity and multiplicity by default. A question or choice translation can deliberately change its referenced values with `valueMode: "independent-values"`. The target expressions resolve at the original field or option. A source edit
therefore makes overlays stale rather than rewriting them, while removal of the
owning slot prunes its now-orphaned entries.

`translationFill.ts::filledProse` is the fill a worker reads, which is the one
HQ's form builder applies on a save: a blank itext value takes the default
language's text, then the first non-blank value in language order, and stays
blank only where every language is blank. Preview and the emitter read it;
every editor keeps showing the stored value.

`collectTranslationCoverageDiagnostics` is the adjacent honesty boundary for
worker-facing carriers that the static overlay cannot represent. Lookup-backed
labels on form fields and Search prompts, Connect text, shared media, and recipient-owned automation messages are
reported to Builder and agents but never counted as untranslated inventory or
silently promised per-locale behavior.

## Automations describe HQ behavior; they never execute here

`automations.ts` owns one closed union: automatic case updates and conditional
alerts. An automation, and every criterion, setup-only instruction, update,
recipient, event, and user-data filter inside it, has canonical UUID identity.
Names, case properties, HQ ids, and registered custom ids are editable values,
never addresses. Criteria follow the two different HQ forms rather than one
shared superset. Case updates accept the four value comparisons plus four date
comparisons against case, parent, or host properties, and the one standard
closed-parent condition. Conditional alerts accept the four value comparisons
plus portable regex against the matched case only. Both automation families
also accept at most one UUID-backed location condition with an explicit
descendant flag. HQ executes it and accepts it through the form payload even
though its current visible rule and alert editors hide the picker. A setup-only
criterion structurally distinguishes `ucr-filter` from `registered-custom`
while its exact configuration remains trimmed prose; case-update server-modified age is a separate structured
field that Nova names as omitted from local matching. Case updates, recipients, content,
schedule starts, and user filters are similarly closed to shapes current HQ can
represent. There is no generic payload arm and no draft or disabled-invalid
state. HQ's deprecated `RUN_AUTO_CASE_UPDATES_ON_SAVE` flag is deliberately not
modeled: it is one domain-wide switch that evaluates every active update rule
for the saved case type, not a property of an individual rule.

The portable regex subset rejects newline-bearing patterns, lookarounds and
other `(?...)` extensions, shorthand escapes, PostgreSQL collating/equivalence
classes, malformed or lower-less bounds, and repetition bounds above 255. This
is the complete Python/PostgreSQL intersection Nova admits; the case-store
lowering then preserves Python `re.match` newline behavior for `.` and `$`
instead of relying on PostgreSQL's materially different newline modes.

Standard case metadata remains Nova vocabulary in storage. The derived HQ
automation projection maps `case_type`/`case_name`/`date_opened`/`last_modified`
to `type`/`name`/`opened_on`/`modified_on` for model-field readers and templates,
while `case_id`, `owner_id`, and `external_id` already match. `case_id` is also a
read-only standard property in the effective catalog, so record expressions can
read a selected or related record's identity without a custom copy. `case_type`
is an implicit text read only in automation criteria, message templates, update
value sources, and property-backed recipients; it remains outside the general
case-list catalog. Neither identity nor type is a generic update target. `status` is
never admitted because Nova text and HQ's boolean field differ. Standard
datetime values admit date or blankness matches, not text equality/regex.
Reset-on-change and case-property event-time slots accept custom properties only
because HQ reads those two from `dynamic_case_properties()` rather than any
standard scalar field. After trimming, an event-time value must begin with
`H:MM` or `HH:MM`, and the whole value must parse as a time. Suffixes such as
AM/PM or seconds are accepted. Blank, nonmatching, or unparseable values fall
back to 12:00 PM in HQ.

Message subjects, bodies, and HTML source are `AutomationMessageTemplate`
values: ordered literal-text parts plus explicit structural case-property
parts carrying scope and the full `(caseType, property)` identity, plus closed
case-owner and message-recipient context-property parts. Text that merely looks
like `{case.foo}` remains literal forever: the setup projection doubles literal
braces before HQ's Python Formatter sees them. The Builder inserts a reference
part explicitly, machine editors send the canonical part shape directly,
case-property renames rewrite only structural case parts, and the setup guide
alone projects those identities to HQ's `{case...}` spelling.
No reader reparses rendered message text to recover a reference. HQ's Formatter
context shadows custom properties named `owner`, `host`, or `last_modified_by`
in every case/parent/host template scope, so those structural parts are refused
at the app gate. Host-scoped criteria, update targets, update sources, and
message case-property parts are also refused when an advanced case
operation can add a non-`parent` extension index to that automation case type:
HQ leaves extension-host ordering undefined, while parent-scoped references
and the extra link itself remain valid. At runtime, every host-scoped reference
still requires exactly one live extension. Historical cases may retain extra
extension indices; Nova cannot count current matches for those cases, and HQ
does not define which extension it chooses as the host.

The HTML form owns several less-obvious boundaries. Only a case-update rule has
the standard parent-closed criterion, at most once, with no authored index or
relationship. Equality and fixed-update literals are exact nonblank HQ values
without whitespace normalization or outer quote syntax, automation names are
already trimmed and nonblank, and alert regex patterns are nonempty. The recipient union has no web
user, and Connect content refuses self, parent-case, all-child-cases,
case-property-email, and case-group recipients. SMS Survey setup requires
Inbound SMS access; Connect setup requires the `COMMCARE_CONNECT` toggle and
runtime recipients that resolve to CommCare mobile workers with active
PersonalID links. A timed reset property requires
a rule-trigger start. Concrete HQ worker/group recipient IDs are already trimmed
and nonblank. Registered custom recipient/content IDs and setup-only
instructions are likewise concrete, trimmed, and nonblank; instructional copy
is editor placeholder text and never canonical data. Each checkbox-style or case-property/custom recipient
kind appears at most once; multi-target HQ lists may carry distinct workers,
groups, or locations but never the same concrete target twice. Descendant
settings require a location recipient, location-level filtering additionally
requires descendants, and the user-data filter carries one structural value
list per worker-property UUID. Its values are exact literals, including empty
and whitespace, or explicit `(caseType, property)` lookups into custom case data.
A brace-wrapped literal is invalid because HQ would reinterpret it as a lookup;
property renames rewrite only the structural lookup. Every triggering case must
contain a referenced property because HQ indexes `case_json[property]`
directly and raises when it is missing. HQ applies these filters only to
`CouchUser` contacts. The shared recipient-capability map therefore refuses a
filter alongside case, parent/child-case, case-email, case-group, or registered
custom recipients: the known non-user results bypass filtering, and Nova cannot
prove a custom handler's runtime result. Setup guidance emits exact JSON
whenever HQ's single-value fields would trim or lose the model.

Every schedule uses the HQ form's one content type. Timed schedules use the
runtime's day/repeat encoding but must project into one actual HQ setup form.
Positive schedules without a start weekday are Custom
Daily; a start weekday selects Weekly; a negative repeat selects Monthly.
Schedule refinements enforce each form's shared timing/content, ordering,
five-minute separation, window, day, offset, and repetition laws before commit.
Custom Daily days are stored zero-based and projected as one-based HQ event-row
values. A Weekly event day is an offset from the schedule's start weekday, so
the editor labels the projected absolute weekday and remaps offsets when the
start changes to preserve the chosen weekdays. Weekly and Monthly days are unique closed choices, and Monthly days are
already the UI's 1–28 / -3–-1 values in positive-then-month-end order. Survey reminder
totals stay strictly below expiration, and partial case updates imply partial
submission.

Email content is a discriminated body, never parallel plaintext/HTML fields.
`plain-text { message }` targets a domain without Rich text emails;
`rich-text { html }` requires it. All email events share that target form. HQ
sanitizes and rewraps rich HTML and derives plaintext, so rich content stores
the source only and makes no byte-exact-output promise.

The derived local matcher keeps HQ's value distinctions that the ordinary
record expression rules do not express: equality compares exact stored text without
typed SQL coercion; a related comparison requires the related case to exist;
whitespace-only strings are blank; and regexes run only against actual string
values. It fixes closed-parent matching to HQ's standard `parent` child index.
A location condition matches location-owned rows in the selected subtree plus
rows owned by personas whose primary location is in that subtree, matching
HQ's direct-location-or-mobile-worker-primary-location runtime.

The domain records intent only. `lib/automations` derives the current-match
projection and manual HQ setup guide; neither belongs in the document.
Publishing does not install a rule, Preview does not mutate cases or advance a
schedule, and a generated guide is never persisted beside its source object.

A plain column presents a choice property's localized labels by default. Its optional
`showChoice: "saved-value"` presents the case's stored tokens, in stored order, including retired values.
Its filter text and order key use the same presentation. The two columns can stand next to one another
and have separate identities in the HQ reader.

Every saved case-list column is valid, including one hidden from both
layouts and absent from sort, but for one pairing the gate refuses: a column
that is not on the list holds `visibleInList: false` and no order rule
(`CASE_LIST_COLUMN_NOT_ON_LIST_INVALID`). A column has three list states:
shown (`visibleInList` absent), hidden (`visibleInList: false`, still a field
of the list, which the list's filter matches), and not on the list
(`notOnList: true` beside `visibleInList: false`, no field of the list in
either layout; the case's detail alone holds it). `columnOnList` reads the
third state, and both of the config's sequences still name such a column.
A saved link needs its origin even when neither screen displays it. An
item left off the list walks from the row its position will regain on
Details. Otherwise it walks from the menu. This is separate from deciding
which rows Preview reads and which fields a publish writes.
Two predicates in `modules.ts` are
the authored-to-runtime projection. `caseListColumnRuns(column, config)` says
a runtime evaluates the column's value: every column on the list of a list
with no tile layout; in a tile list a column shown on Results or Details; and
a column that is not on the list where Details shows it. CommCare
emission's instance walks and Preview's case data binding consult it.
`caseListColumnTextShows(column)` says its header, labels or images reach a
screen: a column shown on Results or Details. The translation inventory
consults it, as does the authored persistence walk
`mediaRefs.ts::walkAuthoredAssetRefs` that backs reverse-index admission,
deletion, and Project moves. Schemas, admission, and editor
projections retain and validate the complete definition; no validator,
`lib/doc`, or component reads either.

A property column may hold `via`, the ordered names of the case indices it
follows. The native detail follows each ID without applying a case-type
predicate. `appCaseRelationCatalog` collects stored case links, form writers,
typed reads and parent menus. A parent menu's relation names the index its
selection follows: for a menu emitted advanced, the one its loads follow
(`advancedMenuChainIndex`), and otherwise its held link or `parent`. That
index derives from the whole app, and so does the reference index of a
document (`lib/doc/referenceIndex.ts`), which is built from the document
whole and so follows every change of case order or link evidence.
**A `BlueprintDoc` is settled; a `BlueprintDocShape` may not be.**
`blueprint.ts` holds two types. `BlueprintDocShape` is the structure: what a
reducer's draft is (`Draft<BlueprintDocShape>`), what a working copy still
being written is (`lib/doc/fieldParent.ts::hydrateWritableBlueprint`, every
`structuredClone` of a document and every `Object.assign` of one onto a new
object, whose overloads `structuredClone.ts` declares), and what a function
that reads structure only takes.
`BlueprintDoc` is the shape plus a mark only a type carries, so a literal, a
spread, `Omit`, `Readonly`, a draft and a clone are all refused where one is
wanted (`__tests__/settledDocument.types.ts` holds each refusal and each
door). A `BlueprintDoc` comes only through a door: `settled.ts::settledCopyOf`
(the one place the mark is given), `settled.ts::settledEditOf` (a settled
document edited by a recipe), and what is built on them
(`hydratePersistedBlueprint`, `emptyBlueprintDoc`, the doc store, the test
helpers `buildDoc`, `editDoc` and `withUserSequences`). Immer freezes what a
`produce` writes only where no other recipe is running: inside one, the
result is open. So `settledEditOf` settles what Immer left open, copying
only the open parts and freezing only the copy, and production code imports
`produce` from `produce.ts`, Immer's own function typed so that its result
over a `BlueprintDoc` is a `BlueprintDocShape` (`lib/lint/immerProduce.grit`
refuses Immer's `produce`, `produceWithPatches`, `createDraft` and
`finishDraft` everywhere but that module and test code). A document that
crosses a thread boundary arrives as a structured clone and is typed as a
`BlueprintDocShape` on both sides (`lib/preview/engine/evaluationJob.ts`).
A function that remembers an answer for a document, or calls one that does,
takes `BlueprintDoc`; that includes every function here that derives a
whole-app answer, whatever it reads, so a `PersistableDoc` is hydrated before
one is asked of it. A what-if document is a `settledEditOf` of the document
it varies, never a spread. No code casts to `BlueprintDoc` but `settled.ts`,
and none turns Immer's freezing off:
`lib/lint/settledDocumentCast.grit` and `lib/lint/immerAutoFreeze.grit`
refuse both everywhere, tests included.

Every answer derived from a document is kept in one table, `answers.ts`
(§ The table of answers below). The table keeps an answer only for a subject
settled all the way down; a draft, or a document with a part still open, is
derived for at each ask and keeps nothing. A caller that asks many questions
of a draft or an open working copy settles it once with `settledCopyOf` and
asks them of the copy: a draft nothing has written reads as the document it
was drawn from, and so reads that document's kept answers; any other open
document is copied at each `settledCopyOf`, sharing every settled part, and
its answers live as long as the copy. Every stored app is hydrated frozen, so
the batch can reuse its starting answers and compute closing changes from
its settled result. Reads of intermediate wording and implicit selections
are described in `lib/doc/CLAUDE.md`.
`lib/doc/__tests__/wholeAppDerivationCost.test.ts` holds the count at two app
sizes for each way a document is held. `docs/architecture/whole-app-answers.md`
records the dependencies and measurements.

Direct property columns need no link index. For linked columns, the
reader and the projection use `columnRelations` for the same settled
catalog. `columnPropertyScope` returns every known
destination and whether a hop can reach an unknown case. A unique destination
supplies its property labels and options. An open link can read an existing
property by its stored name. A missing row or property reads blank.
`columnPropertyBindings` supplies dependencies for simultaneous renames,
including declared owners of the same name in an open scope. A rename needs
one spelling over all destinations, including the original spelling for
unknown rows. The first link cannot be `user`, which HQ gives a different
meaning. The Search result detail and the device case detail each follow
links in their own instance.

The relation catalog (`caseRelations.ts::CaseRelationCatalog`) is keyed by
origin case type and index name, and one index can reach several types, child
or extension. `parent_type`/`relationship` stay the compact spelling of a lone
default `parent` edge; `CaseType.relations` holds only what that slot cannot
say (`relationMetadata` is the canonical split, `declaredCaseRelations` the
union). A read or catalog declaration takes one namespace-free XML name
that both pinned Core lexers can read (`isAdvancedCaseIndexIdentifier`).
The HQ editor, case transaction and authenticated restore preserve the
exact spelling and case of these names. An Advanced open action and a Basic
child-case action can write these names on Android. A non-ASCII connection
name in either of those actions requires an Android-only declaration because
Formplayer decodes the instance as ASCII. Save to Case changes use the ASCII
link grammar.
A native property column reads through `PropertyRef.readReached`: the walk
prints and compiles with no case-type predicate, and its value is text unless
every known destination agrees on a type and no hop is open. A catalog or
formula can name a restored case property a supported worker reads as a
single path step. Preview encodes the exact key `__proto__` across React
Flight and restores it on receipt. The slot and platform checks apply at the
read, including a direct reference in wording or a current translation.
A name only Formplayer's JVM accepts needs Web Apps. A query across restored
case types can also name a child directly (`restored-property`). Bring-in,
platform planning and the expression checker apply the worker's name rules
to that child, even in a row predicate or when an ID or position selects
one case. A key read only by the server keeps the server's own rules.
HQ interpolates a Children tab's filter and a
column's mapping condition. A calculation can display `first.name` on the
tab, but neither condition can read that typed case property.
`casePropertyPathIssue` keeps these checks local to case properties so
existing lookup column references remain loadable. The native property pickers,
Case Management preloads and writes keep the ASCII initial required by HQ.
The HQ Data Dictionary has a 255-character limit on the names it can catalog.
The form editor and case transaction can keep longer keys. Save to Case
uses its ASCII editor grammar. Advanced Case Management can keep
Android-readable Unicode write keys. For Basic Case Management, Vellum
validates the first property mapped to each question and displays later
mappings in Case Management. Basic updates can keep Android-readable Unicode
names, including a write through an index. Vellum can mark a primary mapping's
name with an error and still save the mapping unchanged. The platform gate requires
Android for Unicode write keys because Formplayer decodes the generated
submission instance as ASCII. Android's API 23 name table is a subset of
Formplayer's, so a write key or Advanced connection name holding a letter
outside it (a Georgian letter, say) runs neither in Web Apps nor on the oldest
supported Android, whatever the open condition: the reader refuses it for a
change in CommCare HQ. Later Android versions read a wider table and may run
such a name; the probe records their table sizes, not their letters
(`proof/android/lookup_names/runtimes.json`). A name a preload or expression
only reads needs a lexer, not the ASCII instance, so one only Formplayer's
table holds is a Web Apps read.

Default order can use a column's own value or an independent calculation in
`caseListConfig.calculatedSorts`. Each calculation has its own UUID, checked
case expression, direction, priority, blank placement and optional localized
worker name. `priority` orders the rules together. The calculation array
retains the physical order of the worker's named choices. Column rules
can select text, integer, decimal or distance where the field supports that
comparison. A missing comparator takes the field's effective comparison. A
stored comparator is the author's and stays while a later edit makes the
field's own comparison agree with it, or gives the field a format that orders
by its own labels (the format's order then rules, as on HQ's build); the
builder and the reader store none equal to the field's own. Distance needs a value
that can hold a location (`caseListOrder.ts::distanceComparisonAdmits`: a
location, text, or no known type), since Core's `distance()` throws on
anything else. For calculated columns this applies to every reachable output,
including the calculation after Search. Display text cannot make a number or
a Boolean into coordinates. `CASE_LIST_DISTANCE_NEEDS_LOCATION` refuses these
order rules.
Distance uses the Android worker's position. A sort-only property's optional `sort.menuPosition` gives workers an earlier choice among extra tile fields. After those choices the remaining properties follow their rule priority. Each independent calculation's place in `calculatedSorts` determines its menu position even when its rule supplies a later tie-breaker.

A sort rule may hold `label`, its name in the list's Sort by menu, on a
column hidden from Results (`modules.ts::columnSortLabelShows`); a shown column
is listed there under its header. Its text is the `case-list-sort-label`
translation unit. The order plan carries it on the rule where the rule lands on
a hidden field or a carrier (`CaseListOrderRule.label`, rule 10), which is
where CommCare HQ's build gives the field a header, so both emitters and
Preview read one plan; the gate refuses a name no worker reads
(`CASE_LIST_SORT_LABEL_NOT_SHOWN`: one HQ reads as blank, one on a shown column,
one whose rule lands on a shown field).

**A list's order is one derived statement.** `caseListOrder.ts::caseListOrderPlan`
states a case list's short-detail fields and its order as HQ's build writes
them for the app Nova sends: each field's wire class and join text, the sort
key it keeps with no rule, each authored rule and where it lands, the implicit
rule of an unsorted list, and the carriers appended for a rule no field takes.
It stores nothing and imports nothing from `lib/commcare`: the three options it
cannot compute (`mediaOn`, a calculated column's resolved type, an expression
column's printed text) come from
`lib/commcare/suite/case-list/orderPlanOptions.ts::caseListOrderOptions`. The
HQ JSON, the local suite, Preview's case store read and the validator's order
rules all read this one plan, so none decides an order on its own.
`caseListPickedOrders` resolves a worker's Sort by choices against one index
of that plan. Each choice orders by one physical field (rule 11). Web Apps
keeps just the latest choice. Android keeps earlier choices and then the
list's own rules to break ties.
A date column's `pattern` is any pattern Core formats; the schema keeps
its pattern check, and the validator alone refuses a straight apostrophe
(`CASE_LIST_DATE_PATTERN_APOSTROPHE`), which HQ's build writes unescaped.
`modules.ts::imageMapShowsImages` says whether an image map is written as
images: in an export with a media manifest, and in every export where it has no
entries.

Messages keep their question identity when their Android confirmation box changes. A passive message and a checked confirmation both submit the text `OK`. A worker can reference that answer and save it with a case change. Attachments, location answers, and messages can carry the expressions and translated help their field schema declares. A validation message belongs to an authored condition.

**A choice's stored value has one grammar, and the slug is what Nova teaches, not all it admits.** `selectOptionValue.ts` is the shared leaf for the VALUE of an inline select option and of a catalog property's option: non-empty and no whitespace (`SELECT_OPTION_VALUE_PATTERN`), and never text CommCare HQ's build reads as an instance (`hqInstanceRead.ts::instanceScanRead`, problem `instance-read`). The bound is the wire's and the text's: CommCare Android throws on any select value holding a space, a multi-select answer is a space-joined token list, values holding both quote marks appear in rules as a concatenation of quoted pieces, and a value is the text of its `<item>`'s `<value>` in the form's source, where HQ's build reads `instance('abc')` as a data source and no writer may spell data another way. `hqInstanceRead.ts` holds HQ's pattern in the domain so the builder's editor reads it; `lib/commcare/hqInstanceScan.ts` builds the emitter's cuts from it. The stored schemas (`selectOptionSchema`, the catalog `options`) stay permissive so a document written before the rule still hydrates; the validator (`SELECT_OPTION_VALUE_INVALID` / `CASE_PROPERTY_OPTION_VALUE_INVALID`), the SA/MCP schemas, and the builder's editor all apply the leaf, and every one of them suggests the underscore-joined slug rather than only refusing: `suggestSelectOptionValue` mints it from a label and `repairSelectOptionValue` from a refused value (its own words first, then the label's), both NFC-normalized and lowercased over Unicode letters, combining marks, and digits (so "Sí" becomes `sí`, not `s`, and "नमस्ते" keeps its vowel signs and virama rather than splitting at each one; the grammar admits those characters, so the suggester must too) and both suffixed `_2`, `_3` past any sibling's value, because the validator has no inline duplicate-value rule to catch a collision the suggestion itself created. `sanitizeSelectOptionValue` is the keystroke repair (whitespace to `_`) and deliberately never trims an edge: it runs on every keystroke of a controlled input, where trimming would erase the `_` just typed before the next character lands. It keeps case and every other character, because `ICD10` and `a-b` are safe data. Model-facing schemas compose `selectOptionValueSchema`, the one Zod leaf carrying the pattern, the rejection, and the teaching description together, so no slot can police the shape without stating it first; the `_2`, `_3` collision policy is `idSlug.ts::suffixUntilFree`, shared with module and form ids. A choice nobody has named yet is `fields/base.ts::mintSelectOptionPlaceholder(n)` (`option_n` / "Option n"), and `isMintedSelectOptionPlaceholder` is its recognizer (a label with any structural reference is authored content, never an untouched placeholder): the builder's editor lets the first real label of such a row name its value, and the refusals use the same minter for the fallback value, so the convention lives once.

`caseTypes` is a **generation-time catalog**, not a runtime authority: a case type's property defaults bake onto a field when the field is added, so **fields are self-contained**. The catalog is not consulted for a field's own defaults again, though `lib/doc/fieldCaseWriteMutations.ts::planFieldCaseWrite` still reads `caseTypes` to resolve whether a field's destination type is a child of the form's case (`parent_type`).

A case list column supplies translation units for choice labels only
where the catalog declares options under that property name. The inventory
checks for those names before resolving relations and writer types. If the
column could show choices, its effective type still decides whether it does.
A menu listing another menu's forms uses the source case type for Results.
For a column shown only on a Details tab, use the type of the tab's rows.
Resolve tab membership against the stored menu configuration so the
translation inventory, export and reader can reuse the same index.

## The table of answers

An answer is what a derivation works out from a document or a part of one:
which menu lists a form, a form's structure, the types inference gives every
expression, a form's case placement plan. `answers.ts` is the one place an
answer is remembered. No derivation keeps a memo of its own: a module turns
its derivation into a remembered function with one of the table's
constructors and holds no `WeakMap` and no settled check for it.

- `documentAnswer(name, derive)` and `documentAnswerBy(name, keyOf, derive)`:
  one answer per document, or per document and key. `keyOf` spells every
  argument the answer depends on, as one key part or a short tuple.
- `partAnswer` and `partAnswerBy`: one answer per part of a document (a
  form, the `modules` record, a case list config, an expression tree), kept
  for the part, so every document that holds the same part shares it and an
  unchanged part carries its answer to the next version of the document.
- `partsAnswer` and `partsAnswerBy`: one answer per several parts, read off
  whatever holds them (the document, or a `Pick` view made fresh per call).
  Each named part is a subject, so the holder's own identity never matters.
- `partSequenceAnswer`: one answer per sequence of parts, of any length,
  each part an object taken by identity, `ABSENT_PART` where one is absent.
  It is kept only where every part is settled all the way down, and every
  document whose parts are the same objects in the same order shares it. A
  form's slice is one (below). No part is a primitive, so every level below
  the root hangs from a part: the level for parts `0..k` is held only by the
  `WeakMap` of the level above it, keyed by part `k`, so it is reachable
  only while every part up to `k` lives, and goes once any of them does. A
  sequence that is empty or starts with `ABSENT_PART` would hang from the
  root, so it is derived for at each ask.
- `ownedSnapshot` freezes and registers an independently built value, such
  as a reader's lookup column types. It takes ownership of its entire value.
  Later answers can hold it without walking every column again.
- `answerOver` and `answerOverBy`: one answer per answer the table gave out
  (a form's structure, a slice, a plan). Only the root value of a kept answer
  counts; an object nested inside one, or any other object, is derived for
  each time.

**A form's slice.** `doc.fields` and `doc.fieldOrder` are records of the
whole app, so any field edit replaces them, and an answer keyed by them is
derived again for every form. `formSlice.ts::formSliceOf(doc, form)` gives a
form's own content as one frozen object: the form record, the record of
each field its tree holds, the order array of the form and of each uuid of
its tree that has one, and the tree in walk order. A uuid an order names
with no field record stands in the order and the tree and has no record. The
tree is walked by the presence of an order entry
(`fieldWalk.ts::walkFormTree`), the widest of the walks over a form, so
every walk of a form finds in the slice what it reads of the form. Nothing of
another form, of a menu or of the document is in it. The slice is a
`partSequenceAnswer` keyed by the form record, then each field record and
order array of the tree in walk order, so it is the same object in every
document where those are the same objects, in the same order: an edit of one
form gives that form a new slice and leaves every other form's as it was. A
`partsAnswer` keyed by the form record, `fields` and `fieldOrder` stands in
front of it, so a second ask of the same document walks nothing. A form the
document does not hold has no slice (`undefined`).

The walk indexes each uuid with its parent and the first position beyond
its branch. Structure and the doc tree skip non-container branches. Layout
and Preview descend through any held field with an order entry. A repeated
uuid can occur first beneath a skipped branch. Only then do readers follow
edges individually to preserve their own first reachable occurrence or
duplicate children. The same order index serves translated Preview fields.

For a small edit with the same field and order keys, `settledEditOf`
compares entry identities during the deep settlement check only if the
slice table asked for the previous record. The comparison allocates temporary
key arrays proportional to the record size. A changed record keeps up to
eight changed keys and the previous record's empty lookup key. This key
holds no record or predecessor, so synchronous replay retains no lineage. `partsAnswerWithLookup` lets a slice consult just a previously kept
answer with the same form record. If no changed key occurred in the slice,
its complete sequence is identical and no per-form scan runs. This still
checks the replaced records at settlement. On a miss, an addition or a
deletion, the full sequence remains authoritative.

An answer over a slice takes the slice, and named primitives or document
parts beside it, never the document: what its derivation cannot reach it
cannot read. The submission layout and the authored case change paths are
answers over the slice alone; a form's structure takes the slice, the menu
that lists the form and whether the app asks every form for a location; a
form's case slot facts take the slice and, as values, the menu, its case
type, whether it selects several cases and the shared set of case types
derived from the modules record,
and its basic case slots are an answer over the facts; the write views and
the case scalar text take the slice, the own arm's case type and `caseTypes`.
A placement predicate is sampled on the operations that write questions.
The resulting ordered operation IDs key the three sets of case text checks.
Ordinary basic action placements follow the slot choices. A mixed plan still
resolves its generated paths in the document, and the check of held
placements always reads the current document.

`caseTypes.ts` indexes each catalog and each type's properties by name,
keeping the first match even while a candidate has duplicates. Each
inference pass builds its own provisional catalog and leaves it unchanged
while it works. Its indexes last for the derivation. Settled arrays share
their indexes across documents.

The typed fields of a form take its structure and, in field order, the type
and held value of each Hidden Value. The operation reader takes its field
inventory from the slice and fills in the Hidden Value types of each pass.
The context that resolves a calculation still belongs to the document.
A form entry takes the selections, root alignment, parent supplies and the
worker and new case IDs its actions supply. A prepared form of the saved
type asks for the same entry as the saved form.

The facts hold no document: an analysis that reads beyond the form takes a
`FormCaseScope` (`basicCaseSlots.ts::formCaseScope`), the facts with the
document beside them, which no answer keeps. A structure's `expressionAt`
reads the slice. `lib/doc/__tests__/formSliceCarry.test.ts` holds every such
answer, carried to an edited document, equal to the answer of a copy that
shares no object with it.

A key part is a primitive or an object taken by identity that its caller
vouches never changes while it keys an answer (a lookup naming, a lookup
context); each such key part says so in a comment. A function is never a key
part, and no document part is spelled into a key as JSON text.

**When an answer is kept.** Only when every subject is settled all the way
down (`settled.ts::isDeeplySettled`: frozen, no Immer draft, no `Map` or
`Set`). A draft, an open document, or a document frozen at its root around a
part still open is derived for at each ask and keeps nothing; it still gets
the right answer. The type system keeps open documents out (`BlueprintDoc`);
this check is what stays at runtime, and a test reaches it only through
`lib/__tests__/mistypedAsSettled.ts`. A hit reads no settled check: settled
is for ever. A pass that asks many answers of one document and is no
derivation itself (a validation run, an emission) settles its document once
at its door (`settledCopyOf`, which hands a settled document back as it is),
so a document open all the same costs one copy and not a derivation at every
ask.

**An open subject that is a value.** An expression tree the parser has just
made and a form structure made for one inference pass are never frozen and
never written. A derivation over such a subject says so
(`heldWhileDeriving`), and an answer for one, asked for inside another
derivation, is held until the outermost derivation ends, so a walk works each
node out once and keeps nothing past its own end. The claim is the
derivation's author's. Nothing is ever held for an Immer draft: a derivation
may run a recipe that writes one between two asks.

**A kept answer cannot be written.** It is shared by every asker, so the
table freezes it all the way down with Immer's `freeze` before keeping it: a
`Map` or `Set` refuses `set`, `add`, `delete` and `clear`. A class instance
or a function is left as it is, so an answer that is one keeps its own
discipline (`CaseRelationCatalog.seal`, which the relation catalog answer
returns as a `ReadonlyCaseRelationCatalog`). A derivation's return type is
read-only as far as a caller reaches (`ReadonlyMap`, `ReadonlySet`, `readonly
T[]`), and a cache that used to fill lazily after it was stored is an answer
of its own (`...By`) or is derived whole.

**Ownership.** Because the table freezes what a derivation returns, a
derivation returns only objects it made or objects already settled (document
parts, other kept answers), never an open object someone else owns (a lookup
catalog, a context a caller passed in): that object would be frozen under its
owner. An object an answer must refer to but does not own is a key part.

**Re-entry.** A derivation that asks for its own answer (same constructor,
subjects and key) while it runs throws an error naming the answer, unless the
constructor is given an `onReentry` stand-in (expression inference, the type
checker's cycle placeholder). Nothing derived while a stand-in stood is kept,
except the answer it stood for, and a derivation that throws leaves nothing
behind.

**The link scope.** The case link analysis passes through itself: what the
app's case operations link (`advancedModule.ts::linkFactsUnder`) depends on
the routes between forms (`caseLinkOwners.ts`, `retainedCaseChoices.ts`), the
routes on a target menu's kind and a shared entry's loads, and those on the
index names the links use (`advancedChainIndex`). The one fact that goes all
the way round is the chain indexes: for each pair of case types, the
identifiers of the child links the app writes between them
(`linkScope.ts::ChainIndexes`). So every derivation between the link facts
and the index names takes a `LinkScope` in place of the document and reads
the indexes only through `linkScope.ts::chainIndexesIn`; a menu's kind under
a scope is its own kind, held or triggered, where no blocker holds, its
`chain-index` blocker read through it
(`advancedEntryDatums.ts::menuEmittedAdvancedUnder`). The analysis reads an
index name only for a menu that chooses its case under a parent and holds no
saved parent link, in its blockers and its forms' loads
(`advancedModule.ts::readsChainIndexes`, an answer of the `modules` part).

A scope is one of three, each one kept object per document (and indexes).
An assumed scope takes given indexes; the solve's rounds run under it. The
document scope takes the indexes the solve settles on, and every public form
answers in it (`f(doc) = fUnder(documentScope(doc))`); making it solves
nothing, and the solve (`advancedModule.ts::linkSolution`) runs the first
time a derivation under it reads the indexes. The unassumed scope takes
none: a read under it throws one private signal, caught only by
`linkScope.ts::scopeAnswerBy`.

An answer derived without reading the indexes is the same under every scope
of its document, so each kept answer of the analysis (`scopeAnswer`,
`scopeAnswerBy`) is first derived under the unassumed scope and kept for the
document. Where that derivation reads the indexes, the answer is derived
again under the assumed scope of the asking scope's indexes and kept for the
document and those indexes. So an ask that reads no index runs no solve, on a
settled document or an open one, and the solve's rounds share every answer
that reads none; the document scope's indexes are the very object the last
round assumed, so every answer of that round that reads them is the
document's. A document with no such menu settles on no indexes
(`linkScope.ts::NO_CHAIN`) in no round. Any other starts from the indexes of
every operation typed with nothing carried into its form
(`caseLinkOwners.ts::uncarriedLinkTypes`), which reads no route; each round
derives the link facts under its assumption, and the solve stops at the
round whose facts give back the indexes it assumed, by value
(`linkScope.ts::settleChainIndexes`). A second round comes only where a type
carried along a form link adds an index name. Where rounds alternate, or pass
the number of linked pairs plus two, the solve joins the readings until a
round adds no name, so a pair the readings disagree on holds every name any
gave it, its menu keeps the `chain-index` blocker, and the validator says the
cases link to their parent under more than one name; the solve never throws.
The public `advancedChainIndex(doc)` gives the document scope's indexes where
the analysis reads them, so it and every read under the scope agree, and the
link facts' where it reads none; the other public readers of the link facts
(`ancestorWalk`, `stableTargetsOf`) read the facts in the document scope.
Inside a scope a derivation calls only the scope forms (`...Under`, or a
helper that takes the scope), so no derivation of the analysis can ask for
its own answer: `lib/domain/__tests__/linkScopeFixedPoint.test.ts` holds the
three app shapes whose data closes the loop, and counts what each kind of ask
derives.

**Case routes.** A form's destinations and layout-independent operation
types are answers of the form itself. Shared entries are an index of the
forms record. The Android route graph takes shallow snapshots of menu
and form records, their orders, app settings, case types and the identities
of the forms whose Otherwise is unreachable. Resolve that last decision
under the current link scope and mark the corresponding snapshot rows
before building the graph. The graph holds IDs, never presentation data.
On small `settledEditOf` edits with unchanged keys in the same order,
reuse each record's previous snapshot if the changed rows differ only in
name, purpose or badge. Check all other properties by identity. An added,
missing or reordered key, a large edit or an absent predecessor requires
a fresh snapshot. As with field records, the table holds no predecessor
dictionary. A snapshot costs one shallow copy on a miss. A field edit
can change whether Otherwise runs. Where it does not, the graph and its
strongly connected components survive the edit. A source binds its choices
once under the scope. Carry types
through all entries of a component in one worklist, taking settled types
from the components upstream of it. Include every member even when one of
the routes binds no choice. For a reader with unresolved conditions the
single-entry walk stays separate, since those conditions are inputs too.

**The lint rule.** `lib/lint/documentKeyedWeakMap.grit` refuses a `WeakMap`
whose key type names `BlueprintDoc`, `BlueprintDocShape` or `PersistableDoc`
(an indexed access such as `BlueprintDoc["forms"]` included) outside
`answers.ts`. Two registers of facts recorded from outside, not derived, are
exempt by name in `biome.json`: `lib/doc/mutationPrevalidation.ts` and a
test generator's record of where it landed each expression
(`lib/commcare/__tests__/expressionDocArbitrary.ts`). The rule reads types
only, so it cannot see a map keyed by a part under that part's own type
(`WeakMap<Form, T>`, `WeakMap<Expression, T>`), an untyped `new WeakMap()`,
or a `Map` keyed by a document's uuid; those stay a review's to catch.

## Details on a selected case

`caseListConfig.detailTabs` partitions the visible Details sequence at stable
column identities. A tab's identifier owns its title, condition and row source.
Its selected-case condition runs before its record collection. Child rows carry
the child's case type. An explicit record collection carries its case, table or
place row scope. A calculated field can preserve a directly displayed table or
place field with `rowField` when its typed expression is still a single field.
`detailTile.cells` holds the independent Web Apps Details layout. A named Results
tile assigns one distinct field to each fixed position in `NAMED_TILE_SLOTS`.

`resolveCaseFormContext` chooses the effective display and optional inline detail
for one selected case. Existing documents with `tile.persistOnForms` retain
their own Results tile. A new `contextAboveForm` can select another menu or a
typed line. A fallback line belongs to the selecting menu. Another menu's tile
expanded above the forms keeps the selecting menu's own tile persisting with no
stored switch (the wire switches it on there, and HQ's build falls back to that
tile and its Details), so `formContextPatch` stores none beside it and the
reader returns none (`own-tile-persistence-beside-an-expanded-menu-tile-is-absent`).

## Property types are derived facts — the effective case-type view

A property's `data_type` in the catalog is a plan-time SEED, usually absent. The truth is derived from the WRITERS: `effectiveCaseTypes.ts::effectiveCaseTypes(doc)` materializes the catalog with each untyped declared entry filled from its writing fields' kinds (`caseDataTypeForFieldKind`; Hidden Values through the one inference fixpoint, `expression/inference.ts::inferExpressionTypes`, which `expression/context.ts::expressionFacts` reads once per document; a cycle or a read of an untyped property stays unknown) and typed case-operation writes, plus the CommCare standard properties (`standardCaseProperties.ts`), plus writer-derived entries. The validator's admission set and the workspace's verdicts + pickers (`useEffectiveCaseTypes`) consume THIS view; the SQL compiler's schema map (`buildCaseTypeMap`) and the running-preview/sample surfaces (`useMaterializableCaseTypes`) consume the `materializableCaseTypes` flavor — same derived types, minus implicit standard entries. An explicitly declared standard entry remains for catalog metadata/order, while the JSON-schema and JSONB-index projections filter every scalar-backed name and runtime SQL/display resolves it through `RESERVED_SCALAR_COLUMN_BY_PROPERTY` onto the `cases` column. One derivation, so gate/UI/SQL can't disagree about what a property is. The validator's writer-agreement rules are the proof obligations that make "declared ?? writer-derived" well-defined; `concreteCasePropertyWriterTypes` exposes the same proof input so field, operation and Hidden Value writers cannot silently disagree: a Hidden Value that saves to a property is a typed writer, and one with a branch that does not fit a property a loading question casts (`casePropertyTypes.ts::CASTING_PROPERTY_TYPES`) or a list of choices, or whose whole value does not fit a text or single choice property, is `HIDDEN_VALUE_WRITER_TYPE_MISMATCH` alone: its type joins the writer opinions only where no fact types the property, so a fitting case operation beside it stays admitted. Writers agree on one type (`expression/ruleSets.ts::agreedStorageType`): the one of theirs every other is storage-assignable to, with `int` and `decimal` agreeing on `decimal`, `text` and `single_select` on `text` (the same stored text), and `single_select` and `multi_select` on `multi_select` (one choice is a list holding it alone; a device stores both as their values' text, and the reader merges the writers' choices by value in writer order, the first label kept). Writers that agree on no one type, a Hidden Value whose own results do not among them and Hidden Values that do not fit what visible and operation writers agree on, are saved as `text` (origin `joined`) where each is text, a single choice or list of choices, a number, a date, a date and time, a time or a location (`ruleSets.ts::joinsAsText`, `casePropertyTypes.ts::TEXT_JOINED_DATA_TYPES`). A question whose starting value reads that property (`casePreload.ts::fieldPreload`) casts the particular saved text through its answer class when it opens. The agreement records a casting reader (`PropertyAgreement.castBy`). When the cast fails on a particular record, Preview identifies that opening assignment. `TimeData.uncast()` gives a bare wall clock. A property written by choices alone keeps list storage when any writer supplies several choices. In a text property those values keep their submitted order, separated by spaces. HQ normalizes a full datetime instant to UTC. Visible and operation writers agree first, then Hidden Values that alone type a property, and a visible question's kind fits a declared type that is its own, or `decimal` for an `int` question, `text` for a `single_select` one and `date` for a `datetime` one (`FIELD_KIND_PROPERTY_TYPE_MISMATCH`; `ruleSets.ts::isAnswerWriteAssignable`: a date-and-time question's answer saved straight to a day, which Core keeps as `DateData`, the day where the device is, and which Nova's export prints with no `nova_datetime_` sibling, `fieldValueType.ts::writesMoment`). "Fits" is `expression/ruleSets.ts::isWriteAssignable`: storage assignability, plus a `format-date` fixed to `%Y-%m-%d` (`expression/datePattern.ts::isIsoDateText`, read from the tree) into a `date` property, which Core reads back through `DateData.cast` → `DateUtils.parseDate`, and a number, date, time or location into a `text` property, which holds the text a device submits for it (`profiles.ts` `identifierText` accepts text and single choices for an identifier. A Basic update can also take the question kinds listed in `caseTypes.ts::basicScalarAnswer`). Only writer verdicts (Hidden Value and case-operation writes) read that allowance; the value's own type stays `text`, so record ordering still refuses it against a date, and a `datetime` property stays strict. **Unknown is honest**: a property nothing pins keeps `data_type` ABSENT — value semantics still read it as text (`effectiveDataType`), but COMPATIBILITY verdicts (`columnApplicability.ts`, the one predicate the pickers, workspace dots, and the gate's `CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH` rule share) treat unknown as no-opinion — missing metadata never manufactures an error. Derived, memoized per doc reference, never persisted.

**One case type is storable but not authorable.** `commcare-user` (`usercase.ts`) is DERIVED from the worker-property catalog rather than declared beside the others, so it is absent from `effectiveCaseTypes` and `materializableCaseTypes` — nothing can create it, close it, model it, or offer it in a picker — and present in `buildCaseTypeMap`, because the case store materializes one row per worker and the wire reads it through `casedb`. The same module owns its CONTENTS, and that derivation has two consumers on purpose: Preview's `#user/<prop>` answers and the materialized row. `#user/` resolves against `casedb` on the wire, so two derivations would make Preview disagree with a device for any worker saved once. `usercaseChangedFields` is the diff, and its never-remove half is a contract rather than an optimization: a value a form wrote survives until a persona edit names that same property. A case claim is the other platform-owned type. Search can claim a case on entry, and a form can create a claim for the worker on submission using a host extension link. `caseClaim.ts` gives both paths the same case type and host link, and `caseClaimCaseType()` materializes its schema without adding a catalog entry.

A Hidden Value has a bind type and an inferred data type. The bind follows
`fieldValueType`. An explicit `answerType` takes precedence. Otherwise the
first typed destination supplies it, skipping writes from a linked record
and saved metadata. In the absence of such a destination a clock-keeping
date (`expression/datePattern.ts::isClockKeepingDate`) binds `xsd:dateTime`,
and other Hidden Values bind `xsd:string`. Visible questions keep their field
kind. Emission and Preview's form engine read this projection. A bare
`untypedAnswer` write to a case keeps the class of the calculated answer,
so a clock supplies the local day and text keeps its spelling even under a
date and time bind. Inference's `hiddenTypes` records the type inferred for its
calculation, or the property's agreed type where that inference is unknown or
storage-assignable to it. The checker reads the data type, together with
inference's `hiddenHeld` (what Core holds under that bind) and `clockLost`
(a date and time held under `xsd:string`, which keeps only its day).

**Temporal answers preserve the worker’s clock.** JavaRosa `TimeData.uncast` emits a wall clock such as `14:30:00.000`. A fresh Time answer stores that spelling. The `iso-time` declaration also accepts historical clocks with a zone. Search compares the stored spelling for equality. Case schema migration leaves existing values intact. A typed Time question loading a value with an offset casts it in the device zone. A datetime form answer carries the offset of the viewer’s zone. A submitted case stores its instant in UTC with six fractional digits. Moments outside the four-digit UTC year range keep a representable offset. Existing dated rows preserve their offsets, and chronological comparisons use the instant. `temporalValues.ts` supplies the clock and datetime conversions used by Preview, case storage, data review and migrations.

Naive datetime answers use compatible instant disambiguation: a repeated local clock chooses the earlier occurrence, while a skipped local clock advances by the transition gap. Explicit stored offsets remain authoritative. Test the resulting UTC instant against an independent native resolver; a normalized wall clock's offset alone is not the offset to stamp onto unchanged input text.

The canonicalizers are TOTAL, and that is the reason a shape check is a separate export. Text the grammar cannot read comes back untouched — so `canonicalizer(v) === v` is true of `"sometime tuesday"` and is NOT a validity test. `isReadableTemporalValue(kind, value)` checks shape readability; `storedWallClock` separately recognizes a stored clock for display formatting. Neither proves calendar conformance, which remains the storage schema's responsibility. The grammar is range-bound for the same reason: an hour like `99:00` is text it cannot read, never a clock it pads into the canonical-LOOKING `99:00:00.000Z` that no schema accepts. Offsets normalize to RFC 3339's `±HH:MM`; imported ISO spellings such as `-05` and `-0530` are normalized before storage.

Standard metadata has ONE Nova authoring name. `case_name`, `external_id`, and `date_opened` are the only accepted spellings; CCHQ's alternate detail names are rejected at every live schema and writer boundary, and only the frozen one-off migration recognizes historical bytes. `status` is the built-in open/closed case lifecycle value; the record expression checker rejects any direct literal comparison or membership value outside `open` / `closed`, while app-specific lifecycle words belong in a separate property. `current_status` is not its alias — CommCare Core treats that as an old fallback for the separate `state` data property, so Nova only shows it when an app explicitly declares it.

HQ reserves `date_opened` in Basic and Advanced case actions
(`helpers/validators.py::IndexedFormBaseValidator.check_case_properties`).
Place the entire operation in Save to Case. A recorded action placement
or a write that requires a managed action still needs an explicit correction.
A case change's write of `date_opened` gives a day. Its value slot is a date
assignment, and a question saved there must be one whose kind gives a date
(`fieldKindMatchesPropertyType`). A Save to Case block from HQ's form designer
holds its `date_opened` write as written, whatever the question's kind or the
value's type, because HQ keeps such a form: HQ's server refuses a submission
whose value it can't parse as a date, Core keeps only a calendar day, and the
case store applies both (`case-store/postgres/caseOpenedDate.ts`). The held
write is the one the reading marks (`CaseOperationWrite.reservedName`), set
exactly where the write would be refused unmarked
(`caseWriteMark.ts::openingDayWriteNeedsMark`), so a day Nova's own change
saves reads back unmarked; where a publish recorded the change is kept is no
part of either verdict. An existing unmarked Hidden Value can also supply a full timestamp.
Preserve its formatted update when that answer saves to a second property,
in either order. Check each returned value for clock loss. A bare clock
that saves only a day comes back as a calendar projection. A write keeps
the mark only while it needs it, by one
rule (`caseWriteMark.ts::caseWriteMarkFlips`): the reader settles a reading
by it, and the reducer settles every batch by it
(`doc/mutations/index.ts::caseWriteMarkClosing`), so an edit that lets
the write be admitted unmarked (its value, or the question it saves, now
gives a day) drops the mark in the same batch, whichever editor made it.
Undo puts it back when the restored value needs it. Other edits keep a
mark the write still needs. When a data table's column type decides, the
commit gate finishes the judgment against the Project's definitions
(`doc/commitVerdicts.ts::settleLookupCaseWrites`). Changing the value from a
text column to a date column removes the mark in that edit. A text column
still needs the mark even when every row happens to spell a date. The
reader uses the same rule with the table definitions of the reading. This
includes a column reached through a Hidden Value, even if only its
calculation or starting answer changed.

The internal `reservedName: "lookup"` records a held opening day supplied
through a Hidden Value, generated repeat count, Connect calculation or
case property that reads a table. Follow links and other forms' writers
to the underlying column, including when the value starts in a case load.
Check a declared property’s writers at their own assignments in the same
Project snapshot. A mark on the opening day covers only that update.
Editors see the same read-only mark as for other held writes. Earlier
commands settled a true mark implicitly without knowing a Hidden Value's
column type or checking its second destination. The reducer reproduces
those commands. Today's gate checks the actual destination even without
a table. It records any correction as an explicit write patch. An older
unmarked answer can still be read. Editing it to supply Text now fails
the assignment check.

Marked Save to Case writes of `date_opened`, `last_modified`, `case_id` and
`status` cannot set the types of those standard properties
(`standardCaseProperties.ts::isSavedCaseMetadataWrite`). Different forms can
write them from different kinds of answers. To settle an opening day from a
Hidden Value, check that field's own writer verdict on the unmarked candidate
as well as the operation's expression. The current mark reuses the settled
document. Independent writes share a comparison document. Changing a
Hidden Value's first destination can change the type of a property read
in another form, so `caseWriteMarkPlan` checks dependent decisions together
before applying them. `openingDayLookupFacts` shares the submitted answers
for one settled document and one immutable snapshot of column types. An
unrecognized map gets a fresh answer. The document's own inferred types
remain independent of the Project.

A Basic update can use an answer directly for the selected case's name,
owner, external ID or location ID. Numbers, dates and times need no trimmed
copy. Multiple choices and locations still take the text checks where the
column requires them. A registration can update an ID this way while its
create keeps the usual name and owner rules. The form slice identifies
candidate answers. Before the first publish, `usesBasicOwnSlot` checks
whether the update can actually use the Basic action.

When a block's own choice of case type lets it keep text beside a declared
number (`caseTypeFormula.ts::declaredTextBesideNumber`), that text adds no
conflicting writer type for the number. The saved text stays intact. The
numeric declaration still governs reads, including when another form saves
a number. Without the declaration, the usual writer agreement applies.

`date_opened` and `last_modified` retain datetime storage and server-search
semantics. Native casedb exposes them as calendar-only DateData, so form and
Results/Details reads use the worker's calendar date. So in a slot a device
evaluates, ordering either against a date and time is refused unless that
operand is day-aligned (a date turned into a date and time, or the other system
date), and comparing either by `=` or `!=` with any date and time is refused,
day-aligned included, since a day never equals a moment (`day-only-on-device`).
Against a date, either is a date and time compared with a date, refused as
`date-datetime` like any other; `date(…)` on either side compares days.
In search results (a `results:inline` row) `date_opened` is the UTC day as
text, under the same rule: the checker marks it `dayText` and
`expression/instantOperand.ts` classifies it day-only. Unindexed XML
holds `last_modified` as HQ's timestamp. For an indexed result Formplayer
builds a case instance whose two standard dates both hold UTC days.
Carry the response storage through value inference and projection.
`isCalendarCaseProperty`
identifies this narrower read contract without changing the stored catalog.
`resolveCaseListTemporalType` preserves authored type admission and infers the
portable result through value branches; mixed date/datetime results retain their
authored datetime type. Custom event datetime properties retain clock values.

## Field identity, form paths, and case storage

Every field carries a mutable **form `id`** (the XForm node name; unique among siblings) and an immutable **stable `uuid`** (assigned at creation, never changes on rename). Use the UUID for UI identity, every mutation/tool address, and every cross-entity reference that must survive a rename. Use the `id` only for the field's authored question path and project UUID-backed expression references to the current friendly path when text or CommCare wire needs one.

**Question identity and case storage are separate.** `Field.id` is only the friendly form question/node name. What a field saves is a write in its form's case operations whose value is its answer; `caseWriteViews.ts::fieldCaseWriteViews` is that field's view, and `lib/doc/fieldCaseWriteMutations.ts::planFieldCaseWrite` the one planner of it. Editing `id` changes the question path only. Retargeting a field's write changes that write only. App-wide property renames use their dedicated semantic mutation and never hide behind a field edit. Naming the module's own type is a write of the form's own case; a write to another type is a create or update operation of its own.

A write belongs to a field's view only when its value is the field's answer alone (`term field` with no filters and no role, or `capture-link` of a capture); a value that computes from the answer saves something else and is not in the view. A form's case operations save only that form's answers, so a field's views are read from the field's own form (`caseWriteViews.ts::fieldCaseWriteViews`), and every field's views in one form are derived once per document object (`formCaseWriteViews`). `lib/domain` reads no reference index. `lib/commcare/placement.ts::planPlacements` decides where each operation is kept on the wire; `placements.ts` holds the placement shapes, which a publish records as holds. Which of the own arm and the creates take a slot of Case Management is decided here, in `basicCaseSlots.ts::basicCaseSlots` (the eligibility conditions, the held slots and the subcase index choice), because what a form's entry supplies reads it: `entryDatumSupplies` gives a registration's `new-case` only where its own arm takes the basic slot (`registrationMintsOwnCaseId`) and a `new-child-case` only for a basic subcase at the root (`rootBasicSubcaseCreates`), exactly the datums HQ's entry carries, and `placement.ts` builds every placement on the same answer.

**A name CommCare keeps for a case's own information is saved only where CommCare HQ already saves it.** `standardCaseProperties.ts::isHeldOnlyCaseWriteName` names them: every reserved name a Save to Case block keeps as a leaf (`isSavedFormReservedCaseUpdateProperty`) and the `name` leaf. A write of one is admitted only when the reading of an app from CommCare HQ marked it (`CaseOperationWrite.reservedName`), and the planner keeps its change in a Save to Case block, the only place either runtime keeps such a leaf as written: no slot of Case Management and no advanced action can save it, since HQ's validator refuses a reserved word among a form's case properties, an advanced action's included (`basicCaseSlots.ts::writesHeldOnlyCaseWriteName`, `advancedEntryDatums.ts::loadClause` and `openActionClause`, reason `reserved-property-name`; `helpers/validators.py::IndexedFormBaseValidator.check_case_properties`), and a recorded place that would is one the change can no longer be kept at. Such a write always needs its mark, so no edit makes it unneeded. No editor states the mark, and a write's name never changes under it: a write sent back under another name is a new write, a case property rename that renames the leaf drops the mark (`mutations/referenceRewrites.ts::rewriteFormReferenceSlots`), the inverse the rename's undo records gives it back (`lib/doc/casePropertyRenames.ts::invertCasePropertyRenameMutation`, `reservedNameWrites`), and an edit of its value or condition keeps it. The verdict reads the document alone, never where a publish recorded the change is kept, so the same edit gets the same answer before and after a publish. `heldOnlyCaseWriteNameSentence` is the one sentence per cause (the device and HQ's server keeping different values, the device taking `userid` as the owner, HQ's Case Management refusing the name), which the gate, the builder's picker and the case change tools all speak.

## Fields are a registry, not a switch

Each field kind is one file under `fields/`, and the union (`fieldSchema`) discriminates on `kind`. Each kind's schema declares ONLY the slots it actually has — which is the structural reason a wrong-property-for-kind state is unexpressible (it's also why the SA's per-kind tool arms can't carry a slot the kind lacks). `kinds.ts` holds the per-kind metadata table (`FieldKindMetadata` — XForm control + data type, icon, label, `convertTargets`, the three-section editor schema) that the compiler, validator, editor panel, and SA tool-schema generator all read from ONE place: **adding a kind is one `fields/` file + a registry entry; adding a property is one schema field + one editor entry.** `captureFieldKinds` is the one sub-grouping the registry can't express: the five kinds whose answer is an attachment rather than a value (image / audio / video / signature / file). The reference-slot applicability group, the emitter's `mediatype` table, and the `capture-link` checker all read that tuple, so a kind cannot be a capture on one surface and an ordinary field on another. A capture reaches a case only as the `capture-link` term, its file's address, never as an attachment; neither `case_name` nor `external_id` takes one. Capture saDocs name what is captured; how the worker captures it is the platform table's note, appended by the guide. A `hidden` field independently stores its optional starting answer (`default_value`) and calculation (`calculate`). Starting answers run in order as the form opens or a repeat row is inserted. Each write can trigger dependent calculations. A later starting answer can read the hidden field before its calculation reaches the final value. A hidden field with nothing authored holds neither slot. One that writes a case property with no value writes it blank on each submission unless its default reads the case, and every authoring surface says so where the author sets it, in the one sentence `casePreload.ts::hiddenWriterBlankNote` gives. The three containers (`group`, `repeat`, `section`) are kinds, not a parallel tree — their children are the fields whose `fieldOrder` entry names them. A `section` is one page of a form: its own kind rather than a flag on group because it has no slots beyond its title (`structuralFieldBase` + an optional title and its `plainLabel`, strict: no `relevant`, no media), lives only at a form's root, and is always `appearance="field-list"` on the wire. A group shows on one screen on Android only when it holds `fieldList`; a new group takes it when its label has text and it holds no repeat workers add entries to. A question's, container's or choice's `plainLabel`, a help text's `plainHelp` and a form's `plainText` turn markdown off; `plainText.ts` is the one reader. A question's display is typed: each setting is an optional key of the kinds that can show it, named in `fieldDisplay.ts::FIELD_DISPLAY_SETTINGS`, and `lib/commcare/xform/appearance.ts` is the one writer of a control's appearance. A Text question with `keypad` `numbers` is CommCare's Phone Number question. A query repeat’s optional `rowTiming` chooses a fixed opening list or a list that follows answers. Its `placement` records the published row address. Changes to that address go through identity-move review and `holdPlacements`. With neither choice nor hold, `queryRepeatPlacement.ts` derives the timing from the form. `isContainer` / `isContainerKindName` are the predicates every container site reads; engine section/group/repeat traversal tests exercise the actual runtime consumers. New container kinds still require reviewing dispatch sites.

**A field's media rides two message slots.** `label_media` is on every visible non-container kind and `help_media` on the input kinds (`fields/base.ts`); `mediaRefs.ts` walks exactly those and a select's option media. A hint, a validation message, and a group's or repeat's label carry text alone, because no CommCare runtime draws their media: Android, Formplayer and the Web Apps client each show it nowhere, which the lane holds (`proof/android/predicates.py`, `proof/formplayer/test_media_slots.py`, `proof/webapps/test_media_slots.py`).

**A question's label alone carries an inline video.** `MEDIA_ROLES` is the bundle's role list: `image`, `audio` and `video`, and `videoInline`, a video asset (`MEDIA_ROLE_KIND`) Android plays inside the question in place of its QR code and image and Web Apps ignores (`label-inline-video`). Only `label_media` holds it: `help_media` and a choice's `media` take `helpOrChoiceMediaSchema`, `setFieldMedia` refuses it off a question's label, and a tool's choice bundle has no such key, since Android asks a question's label alone for its `video-inline` form. Every walker and per-language function loops over `MEDIA_ROLES`, never `MEDIA_KINDS`, which names the kinds an asset is.

**Extended wording is a separate translated prose slot** (`labelForms.ts`). Question, group, repeat and section labels use `extended_text`. Hints, help and validation messages use `extended_hint`, `extended_help` and `extended_validate_msg`. An inline choice holds its own `extended_text` by stable choice identity. Each writes the same itext entry's `long` form and has its owner's reference contract. `FIELD_PROSE_SLOTS` enumerates scalar field prose. QR codes and spoken text remain question-label slots read by Android. On Android a formatted help, heading or ordinary choice reads its Markdown before extended wording, while Core's fallback prose and Formplayer read the long form.

**Accepted asset formats are one registry.** `multimedia.ts::ACCEPTED_FORMATS` holds one entry per canonical MIME, documents included: its kind, canonical extension, declared extensions (`.jpeg`, `.opus`), the MIME aliases a browser or a sniff may use, and its label. `MEDIA_FORMATS` names each media variant beneath a MIME (`mp4-hevc`, `wav-pcm`) with its `lib/commcare/surface/media-formats.json` item and the platforms that play it; a stored asset row holds one variant key, or `unplayable`. `IMAGE_MIME_TYPES`, `AUDIO_MIME_TYPES`, `VIDEO_MIME_TYPES`, `ALL_MIME_TYPES`, `AssetMimeType`, `EXTENSION_FOR_MIME_TYPE`, `ACCEPTED_EXTENSIONS`, `mimeTypeForExtension` and the private alias map all derive from it, so adding a format is one entry plus its body check in `lib/media/validate.ts`. `MODEL_READABLE_IMAGE_MIME_TYPES` (PNG, JPEG, GIF, WebP) is the subset a model provider reads: an accepted image outside it (BMP, ICO, AVIF) is an app asset the chat and document extraction never send as pixels.

`captureFormats.ts::CAPTURE_LIMITS` holds each platform's limit on a worker's capture: 4 MB and the extension lists in Web Apps, 15 MB less 1 KB by MIME family on Android.

## Forms and modules

A menu’s `caseListRegistrationForm` names one launch from its list. An
ordinary action can identify the form’s own registration (the default), a
specific created case by operation UUID, or a follow-up on the parent chosen
by a specific menu. Its visibility can depend on the completed search or
an expression evaluated before choosing from that list. An after-empty-search
action keeps its form off the menu and stores its own optional return to the
newly registered record. `caseListRegistrationReturnOf` resolves each
host’s choice against the form’s own After submit. Other menus can offer
that same form and keep their own settings.

A source read and the first publish hold every physical advanced opening
record’s tag in `Form.heldSelectionTags`, keyed by its selection UUID. The
`form-selection` placement target uses the common recording, move, undo and
conflict protocol. Labels remain ordinary editable content. Legacy implicit
selections continue to use their stable form/menu or form/worker UUID and
their recorded allocation. Manual link destinations use a target selection
UUID whenever the form has configured choices.

A form’s `openingAssignments` hold the destination question UUID, the existing record supply and the named connection steps and case property to read. The reader records `heldBasicOpening` when an adopted basic form already carries its opening assignments in a saved case settings slot. The ordinary editing tools choose the sources and destination questions. The order within one supply is the worker’s assignment order. The native load determines the order between supplies. Each supply can fill a question once. Two different supplies can fill the same question. The question’s own starting value and calculation keep their independent identities.

A form's opening records are ordered supplies. `Form.caseSelections` gives each
one a stable UUID, display name, expected record type, source and published
tag. Two records chosen from the same list have different UUIDs. A missing
array derives the original menu sequence and worker load with repeatable UUIDs.
An empty array opens without those loads. A first edit materializes the derived
sequence with its identities and held tags. `computedDatums` carries each
opening calculation by UUID and key. Expressions refer to the supplier UUID.
Changes to order must keep every input ahead of its consumer. One record's
starting values (`openingAssignments`) run, export and read back in the order
CommCare HQ's form builder lists the questions they fill, every question with
a control and then every Hidden Value, each in the form's order
(`formOpeningAssignments.ts::openingAssignmentsInRunOrder`), the order its
Case Management save writes, whatever order they were added in. A list choice
narrowed by an earlier record (`source.under`) names the record right before
it, the only one CommCare HQ's form builder can narrow by
(`formEntryValidation.ts`).

A form may supply its own submit button in Web Apps. `submitLabel.text` is the source wording and the form's `submit-label` unit holds each configured translation. A language without a value gets the native default “Submit”. The wire and source-language changes preserve each configured label, including an explicit blank or text shared by several languages. A configured blank falls back to the first nonblank generated value in build order. Android uses its own finish control.

A form's `submissionConfirmation` holds the Markdown receipt CommCare HQ
returns for a successful Web Apps submission. Its sparse translation unit keeps
configured text, including blanks and values identical to other languages. HQ
reads the released form by the submitted namespace, using the last form that
shares it, then tries the worker's account language and the build's default.
The stored field, including saved labels for languages removed from the app,
survives publish. A generated string override is a separate carrier and does
not supply the receipt. Preview uses its chosen worker language.

A basic own case update brought in from CommCare HQ can hold the question identity that supplies its external ID as a calendar day. The write keeps a typed date expression, and the held placement identifies the one direct question path that emits that day. Save only when changed compares the worker’s calendar day with the external ID from the form opening. An ordinary date expression without that recorded source keeps its usual calculated placement. The placement authority applies to the source identity as it does to the rest of the hold. A held basic registration or child case can name the case it creates `format-date(date(<question>), '%Y-%m-%d')`: the held placement names the question itself, whose untyped create leaf keeps its day, and that question is a create-name question that must be answered (`basicCaseSlots.ts::basicCreatedNameCalendarDay`, `caseScalarTextGuard.ts`). Without a held basic placement the same name stays a Save to Case block's calculation.

**Four form types** (`forms.ts`), each its own case's lifecycle: `registration` creates it, under an open condition, and may close the case it creates, under a close condition; `followup` updates one; `close` loads, updates and closes one, under a close condition; `survey` has no own case. The own case's writes are the form's `own` case operation, first in `caseOperations`; every other case's create, update and close is a case operation, and the worker's record is an update's target. Both conditions are `Expression`s (`Form.openCondition`, `Form.closeCondition`). Use the centralized sets, `CASE_FORM_TYPES` and `CASE_LOADING_FORM_TYPES` (`{followup, close}`), never ad-hoc string comparisons. A preload is a default value: a field opens with a case's value when its `default_value` is exactly a read of that case's property (`casePreload.ts::fieldPreload`), which the planners write when a writer of the form's own case is born on a one-case loading form (`saveOffersPreload`, the one rule, which the planner reads through `writerOffersPreload`), and which an author edits or removes like any default; the "Saves to" planner avoids automatically opening a whole-number question on a decimal property or a choice question on a property that can hold values outside its choices (`startingValueFit.ts`). Saved and explicitly entered whole-number starting values use the receiving question's Core cast. An XPath number narrows to a whole number. A case-property read supplies text, so a text value such as `7.5` fails the cast when the form opens. The choice guarantee is value-level: `selectPreloadWriterOptions` follows returned branches, Hidden Values, inline choices, case operations, automations, and retypes across the app. Every authored producer must return a choice the receiving inline question offers or blank; an unbounded producer needs an explicit choice-valued mapping or no starting value. Text storage alone is not a refusal, and a catalog option list does not override known writers. Historical and external case values are not an enum guarantee; Preview diagnoses an unavailable saved answer separately. It runs at the question's place in the form's load, like every default. `isCaseFirstModule` mirrors `commcare-core`'s `getDataNeededByAllEntries` exactly (a module lands on its case list only when every form is case-loading) for a module alone. Core asks the question of every entry a screen lists, so `menuScreens.ts::screenChoosesCaseFirst` is the answer wherever a case must be chosen before a form is listed, and `menuScreens.ts` is the one statement of which screen lists what; `POST_SUBMIT_DESTINATIONS` is `app_home`, `firstMenu` (the app's first menu, which lists its modules), `module`, `parentMenu` (the parent module, its selection kept) and `previous`. `postSubmit.ts::postSubmitDestinationsOffered(doc, formUuid)` is the ONE statement of what a form may go to, read from its module's shape (forms that read the search, several-case selection, its parent's selection, a bare case list, `hiddenFromMenu` on the module or its parent, and whether the module or its parent shows its forms in the menu above, whether its forms list on the app's first menu, and whether it keeps its screen under a top-level menu above while every form of every menu above opens one chosen case, `menuScreens.ts::firstMenuOpensOneCase`); a form with destinations holds no `postSubmit`; its `otherwise` (`forms.ts::formOtherwiseSchema`) is where it goes when no destination that may not run runs (`afterSubmit.ts::formLinkMayNotRun`), offered from the same set less `app_home` (`otherwiseDestinationsOffered`); `postSubmitNotOfferedReason` names the first reason that withholds a destination. `defaultPostSubmit(formType, shape)` is the form-type-aware default and is always offered: registration/survey go home, followup/close take the first offered of `previous`, `module`, `firstMenu`. `postSubmit.ts::effectivePostSubmit(doc, formUuid)` / `defaultPostSubmitOf` are the doc-level readers; every consumer that needs a form's destination (the expander, the link planners, Preview) goes through them rather than calling `defaultPostSubmit` with the type alone. A module's `caseListRegistrationForm` has two arms. `{ kind: "after-empty-search", formUuid, label? }` names a registration form of the module offered on Results only after a search found nothing, on no menu at all (`afterEmptySearchRegistrationFormOf`). `{ kind: "always", formUuid, label?, icon?, audioLabel?, afterSubmit }` names a registration form of the module's case type in another menu, which stays on its menu and which the case list always offers (`alwaysOfferedRegistrationOf`, `caseListsOffering`); `caseListRegistrationReturnOf` says where a worker goes after registering from the list. A module's `caseListMenuItem` lists its case list as a menu entry after its forms; `moduleHasCaseListMenuItem` reads the entry, `moduleIsBareCaseList` a menu that is only its list. `menuForms.ts` holds the readers every menu projection uses (`menuFormUuidsOf`, `afterEmptySearchRegistrationFormOf`, `moduleIsBareCaseList`, `owningModuleOfForm`, `moduleIsCaseFirst` over MENU forms only, so a case list registration form never turns a menu whose forms read the search forms-first) and `searchInputNameResolver`, the name resolver for the expression leaf `input { searchInputUuid }` (`#search/<name>`), which resolves inside a case list registration form and the forms of a menu whose forms read the search. `translationUnits.ts` carries the module-owned `case-list-registration-label` role (source the slot's `label`, inventoried only when set; the wire falls back to the form's name) and `case-list-menu-item-label` (source `caseListMenuItem.label`, inventoried only when set; the wire falls back to the module's name). Where the own case's close is written is the own close's placement (`lib/commcare/placement.ts::planPlacements`), and `Form.ownClosePlacement` holds the block a published app keeps it in where it cannot share the own arm's place (no mutation payload carries a held placement). Case Management states a condition only as one question compared with one value (`placement.ts::statedCondition`); any other condition takes a Save to Case block.

**Menus are one tier deep.** `Module.parentModuleUuid` is absent for a root
menu or names another root module; a child cannot itself be a parent. The
relationship is UUID-backed identity, not a copied name or a second ownership
tree. `moduleOrder` stores the Builder tree in preorder. Each root is immediately
followed by its complete ordered child block. A saved HQ layout can carry a
separate sequence of authored menus and hidden Register placements. Register
placements use their form UUID. `workerModuleOrder` projects the visible menus
and `physicalMenuOrder` includes hidden placements. `workerMenuParent` applies
the shortcut placement used by the HQ worker suite. The Builder tree and case
bindings use the shortcut’s stored parent. `moduleHierarchy.ts` is the shared
projection for parent, siblings,
children, root blocks, and preorder. The blueprint validator rejects a missing
or non-root parent and any order that is not that projection, so every consumer
can read the same flat sequence without repairing it. A module holding
`formsInMenuAbove` has no entry and no screen of its own: its forms and case
list entry list in the menu above, and its name and media are kept and not
shown.

Whether a menu is emitted advanced is
`lib/commcare/moduleKind.ts::emittedModuleKind(doc, moduleUuid)`, which reads
the domain's answer, `advancedEntryDatums.ts::menuEmittedAdvanced` (with the
carried creates, the load chain and the advanced entry's supplies beside it,
because `entryDatumSupplies` reads them too, and each load's tag,
`advancedLoadTags` over `advancedTags.ts::allocateAdvancedTags`, because
`menuScreens.ts` reads the datum `case_id_<tag>` an advanced entry asks for
first), and
`Module.heldKind` holds the kind a publish carried; `advancedKindBlockers`
names what keeps a menu basic, `heldKindExpresses` whether a held kind can
still express its menu, `advancedChainIndex` the index name of each load
in the menu's parent chain, and `ancestorWalk` the index a form's read of
an ancestor (`#<type>/<property>`) walks from each type to its catalog
parent: a name on every case the app links between the two, a child
link's or an extension link's alike (a read walks an index by its name). A
name can serve as a common name among several only when no link clears
it or redirects it to a different case type. Each operation linking the
two types must write it. An update can rely on a link every create of the
child type writes. Where the app names one, it is that name; where it names
several and its child links use one, it is that one, the name a parent
selection lists a child under (an advanced chain's `index/<reference_id>`,
a basic one's only child index), so a form reads the case a worker chose.
When a form has its own choices, its own case's parent chain takes the
place of the menu's default. A shared entry can replace the type as well
as the choice. Its link must still work for the original form's read
because both entries run one XForm. Otherwise the saved Advanced load can name that link. Conflicting
selections cannot share one ancestor read (`different-choices`). With no
name fixed by a selection, Nova uses
`parent` first among the names on every case, then the first in
document order. A saved choice still names the connection when the last
writer moves to a different type. With neither a choice nor a writer the
name is `parent`. It is `several` where no
one name is on every such case (`no-name`) or the child links' one name is
not (`child-name`), which the checker refuses at every read across that hop
(`relation-ambiguous` reason `ancestor-link-names`, the gate's
`FORM_CASE_READ_ACROSS_SEVERAL_LINKS`). `ancestorIndex` is its one name and
`ancestorLink` that name with the relationship the app's links under it
state, which Nova's own rows (sample data, `evaluate_form`'s records) carry.
The form's wire paths and the comparison of a shared entry's selections
use the same effective parent chain as the checker, including a default
parent established by a case writer. Resolve menu and writer links before
comparing those selections, since establishing the parent can need both.
The four live in `advancedModule.ts`, because the
builder and the commit gate read them: a blocker is a menu that lets a worker
choose several cases, one whose forms read its search, one whose case list
menu item is narrowed, or a parent chain whose pair of case types the app
links under more than one index name. `heldKind` is a hold like a placement:
only `holdPlacements` writes it, and a batch that leaves a held kind unable to
express its menu is refused unless it also clears the hold.

Modules and forms each carry an optional typed `displayCondition: Expression`.
Each also carries an optional `hiddenFromMenu: true`, the one way to say an item
is not on the menu; `displayCondition` then holds the rest, the condition that
applies once it is back. A module that is off the menu takes its forms with it;
a child module of one is not itself off the menu. A condition that is
`match-none`, or an `and` whose first clause is, is refused by a shape rule,
because it would print the hidden spelling. A form off the menu still opens from
an after-submit link and from an entry point (in Web Apps only from one that
ignores display conditions). Keeping the flag beside the condition, not as an
arm of it, keeps `displayCondition` an `Expression` for every walker.
The schema records the expression; the CommCare validator owns the narrower
runtime-context contract. A module is evaluated before case selection and may
not read case rows or Search answers. A form may read a direct self property of
the module's case type only when `isCaseFirstModule` proves a selected case;
forms-first modules may not. Related reads, relation presence/counts, and Search
answers are invalid on both carriers. The running preview executes both
(`lib/preview/engine/displayConditionEvaluation.ts`).

`Form.formLinks` is the form's ordered list of after-submit destinations, each an ENTITY: `{uuid, condition?, target, datums?}` (`forms.ts::formLinkObjectSchema`), where `target` is a form, a menu (`formLinkTargets.ts::menuTargetOffered`) or `this-form`; every destination that holds runs, in array order. The array IS the sequence — the `caseOperations` precedent — so moves address a link uuid and the uuid it now follows, and no link carries an order key. The slot is optional with `min(1)`: an empty list is unrepresentable, and reducers delete the slot when the last link goes. `datums` is absent (the wire auto-matches the destination's datums from the source entry) or a non-empty list of `{name: {kind: "selected-case", module}, xpath: Expression}` values with unique selected-module identities; both ends of that rule are the wire's (`lib/commcare/CLAUDE.md` § After-submit links). A condition uses the closed-form expression profile — it may read `#user/` and `#<type>/` references, never `#form/`; the validator owns that. A condition and each datum value may also read the source entry's session values, data tables (printed `item-list:<tag>`) and places, and, where the source form's entry carries the query of a menu whose forms read the search, what the search found. `formLinkTargets.ts` resolves a target (`resolveFormLinkTarget`: `this-form` is the source form in its own menu), names it (`formLinkDestination`) and says which menus HQ offers (`menuTargetOffered`, `nearestOfferedMenu`); link cycles are admitted. `afterSubmit.ts` states "may not run" once (`formLinkMayNotRun`: a condition, or a carried value on a single-case selection, `guardedLinkDatums`, which the held-case guard covers), with `formOtherwiseReachable` and `afterSubmitCanGoHome` beside it; `forms.ts::formLinkEntries` walks the destinations then the otherwise link, each with its `role`, and the otherwise link's slots are the destinations' slot ids at its own paths (`otherwise.target`, `otherwise.datums[]`); `authoredIdentities.ts` and `referenceSlots.ts` register link uuids as identities, so a rename or move never rewrites a link.

`Form.caseOperations` is the typed submission-effects program a form executes on submit. Every operation has immutable reference identity (`uuid`), an authored id (`id`), an action, a declared case type, and one typed target: a new case (optionally taking a stable key from a scalar text/single-select/hidden-string form field), an earlier create by operation UUID, the loaded session case, a runtime expression, or the submitting worker's record (`worker-record`, the target of a property update of `commcare-user` only, with disjoint direct property updates allowed in separate single-occurrence blocks). The own arm (`action: "own"`) is the exception: its case type is the module's and its target follows the form's type (`operationCaseType`, `operationTarget`), so it stores neither, and it holds no condition, repeat, rename or retype of its own. A write saves to its property on the operation's case, or on the case its `via` indices reach (`parent` and `host` steps, a declared `user` step between ordinary case types on a basic loading form, or the measured `parent/user` path of a basic single-case follow-up, in the own arm, `CASE_WRITE_VIA_INVALID`); `onlyIfChanged` saves only an answer the worker changed. The name and owner facets have flags of their own (`CaseFacetOnlyIfChanged`): `nameOnlyIfChanged` (the own arm's rename on a loading form), `renameOnlyIfChanged` (an update's) and `ownerOnlyIfChanged` (own, create, update). HQ compares a rename with the casedb `case_name`, and an owner with a leaf a case holds as an attribute, so "": an owner is saved only when the answer is not blank, and a new case whose flagged owner is blank is left with HQ's create-block owner `-`. A flag needs its facet, never sits on a registration's own name, an owner of `acting-user` or `unowned`, or a change in Save to Case (`CASE_WRITE_ONLY_IF_CHANGED_INVALID`), and the reducer drops one whose facet an edit clears. A single `parent` or `user` answer write on a Basic follow-up or first manual Advanced load can carry `fromLinkedRecord` when the app leaves its target open. The selected record supplies the reached identity and type at submission. Its literal property key belongs to the reached record. A write's key is its property and its `via` (`caseWriteKeyOf`). Every arm may hold a `placement` (`placements.ts`), where a published app keeps it, which no mutation payload carries. The stored schema is a strict action-discriminated union: `create` requires a `new` target and `name` and admits owner, writes, links, and a type update. `update` requires a non-new target and can change its name, owner, type, properties, or links. A separate `close` requires a non-new target and admits final writes. `typeExpression` calculates a create’s initial type. `retypeExpression` calculates its type after the update. `retypeCondition` only controls that type update. A sibling property can still be written when the existing or newly created case keeps its initial type. `caseOperationIdentifiers.ts` is the import-light grammar shared by the validator, builder verdicts, and SA/MCP schemas: operation IDs match `[A-Za-z_][A-Za-z0-9_]*`. Link identifiers can also include hyphens. A link placed in an Advanced open action can have complete identifier segments separated by periods. Write properties use the catalog's grammar, `[A-Za-z][A-Za-z0-9_-]*`. All preserve the supplied spelling. Optional `forEach.repeat` makes multiplicity explicit; references to a repeated create must stay iteration-correlated with that exact repeat. `idFrom` is a key, never a raw CommCare case id: `caseOperationIdentity.ts` derives `nova-case-v1:<UUIDv5(app,form,operation,type)>:<exact-key>`, rejects the zero-length key, preserves whitespace/case/Unicode without normalization, and caps the key at 205 Java/JS UTF-16 code units so the final id fits HQ's 255-character column. Multi-select fields are deliberately excluded: Nova carries them as arrays while CommCare carries space-token strings, and no collision-free cross-runtime key serialization exists. The namespace makes retries or duplicate values for the same create definition deliberate same-type merges, while different apps/forms/operations/types cannot accidentally share an identity; two operations may use the same key field and remain distinct. An explicit `shareKeyAcrossRows` uses one Text or Whole number answer outside the repeat as the key for every row. A Whole number key uses the signed decimal spelling of the answer, as Core prints a typed integer. A repeated authored-key create cannot feed or potentially alias a later non-create under the same repeated execution ancestor: Core's iteration-major `C1,U1,C2,U2` and HQ's per-case create sort `C1,C2,U1,U2` would disagree when two keys merge. The basic managed worker update can run beside a namespaced repeated create because HQ allocates a separate worker UUID. A namespaced keyed identity is type-stable: direct retype is rejected, including by a runtime prefix guard when a session/expression target's provenance is data-dependent. Retype ordering also treats distinct AST targets as possible aliases unless their concrete ids are provably distinct; repeated retype is legal only over the exact correlated generated-UUID create, because repeated session/expression/authored keys may resolve to one case. Writes, links, rename, owner, close, and retype are facets over the operation rather than CommCare action-model vocabulary. Link identifiers and every operation-carried case type obey their respective 255-character HQ/Core storage caps as well as Nova's identifier grammar. `caseScalarText.ts` owns the shared evaluated-value contract for fixed text columns: remove boundary UTF-16 code units U+0000 through U+0020 exactly like Java `String.trim()`, then cap the normalized value at 255 UTF-16 code units. Names, renames, and explicit owners require a nonblank result (explicit unowned remains `-`); generic `external_id` writes admit blank as the real scalar `""`. The wire emitter, Preview, and submission executor use that helper rather than letting Core, HQ, and Postgres normalize independently. On the wire the trim of a name or an external id a basic action reads lives in a Hidden Value beside the question, `nova_trimmed_<question>`, which the action names, so HQ's build and the local archive bind the same trimmed value; the nonblank and 255 checks live on the visible question's own constraint. `caseScalarTextGuard.ts::caseScalarTextGuards` is the set of guarded questions, read by the emitter and by Preview's form engine. The `caseOperations` array IS the execution order; `orderedCaseOperations` reads it. The validator owns only contextual legality after structural parsing; the server-side supplier builds the program from the committed doc and the atomic executor runs it as one transaction on every submission.

An imported Save to Case connection can hold `nativeIndex`. The value `empty`
preserves an explicit empty calculation on a removal. The value `lookup`
filters on `targetType` at form opening. Where the lookup filters on a
different type, `{ lookupType }` keeps that case type reference separately
from the label submitted on the connection. A miss removes the connection.
A new expression link requires a successful match. A direct ID with
`keepTargetId` has no type filter. A saved direct ID, a lookup with its
own filter or a removal can carry an empty `targetType`. The empty label
adds no case type or relationship to the catalog.
A removal, a lookup miss or a direct ID that trims to blank clears the
identifier on the child, regardless of the parent type or relationship.
When several connections could lead to a parent, an ancestor read needs
one name that every relevant case keeps. An optional answer can clear
its connection even if the form always writes the index.
When another connection in the same change requires that very lookup
to succeed, the change cannot save a missing result. The ID calculation
must be stable and both connections must look in the same case type.
To use that name as a common route to a parent, the checked connection
must also assert the type the name declares. A household ID can carry a
clinic label without a change that turns that household into a clinic.
Use the type at the time of a write to check its properties. For a
connection, follow the same case ID through the rest of the submission.
Later changes to its type, including a saved guard, preserve its indexes.
Count creates without a connection under their final types too when
checking whether one name reaches a parent for every child. A conditional
type change keeps both outcomes unless the condition on the connection
proves which one applies. When an answer
can supply the type, `caseOperationLinkTypes` keeps the declared type and
each known formula outcome for link reads. Checks that require a complete
set of result types still treat that formula as open.
`caseSelectionIdentity.ts` identifies a chosen case before the app's links
are known. `caseTargetOrder.ts` identifies the changes that can address that
same ID, including a calculation that could name the case the worker chose.
`caseLinkOwners.ts` follows each selected or newly created ID through the
submitted groups and repeat rows in `caseEffectLayout.ts`. An optional
group can leave the original type available to a later link. A generated
change can require a condition that narrows those possibilities. Two groups
can also require the same Text or Single choice answer. Correlate them
only when the accepted answer sets agree and both tests see the same
answer. Independent conditions keep both possible outcomes. The case
catalog, the check for a reliable path to a parent and signed Preview
use that same ordering.
The same physical operation can run through several entries. Resolve
each choice by the original selection ID across those entries. A shared
entry can replace the input type. Its own update and a later change to
the same selected ID follow one sequence. Count the types left by that
sequence when assigning links. An automatic choice checks that the ID
exists. Only the worker record lookup also checks its type. Follow each
reachable branch to the earlier choice that supplies its ID, including
an ID passed in by another form. A saved calculation that uses the
selected case’s ID directly follows that same case across type changes.
Use the planned placement before the first publish and the recorded
placement afterwards. An Advanced load can use the ID directly even
when a calculation names a different case type. Apply the worker
record restrictions in ordinary forms too. A change cannot close the
worker's record or turn it into an ordinary case through that ID.
Empty text leaves the ID intact. So does removing exactly the fixed
prefix and suffix around an ID with `substr`. The offsets count UTF-16
units, as they do in Core. A formula that can return part of an ID
can still supply it to another expression that reconstructs the ID.
Two independent choices can name the same case when their opening types
overlap. Keep both outcomes. A typed lookup tests the type at opening,
even after a change on that same ID. An arbitrary unfiltered ID can reach
any type in the app’s catalog or menus. A create with a supplied ID
or a retry with the same authored key can overwrite a selected case.
Later changes through that create keep its ID. A change that inherits
only the create’s condition runs whenever the create runs. A guard
against changing the type of a keyed case admits only the skipped
branch of that change. Follow each row’s blocks in submitted order.
The type left on a selected case can reach later rows even when their
keys differ. Keep the same key within the row supplying its answer,
including nested rows that share it. A root answer supplies the same
key throughout the form. A generated ID stays local to its own row.
Another create can reuse that ID exactly or choose it on one branch
of a calculation. A blank answer appended to it can leave the ID
unchanged. A fixed nonempty prefix or suffix always changes it.
Keep the original ID among the sources of the longer text. A later
calculation can strip the prefix and address the original case again.
An unfiltered ID read from a literal or the same answer stays the same
through consecutive changes. A typed lookup of that ID still checks
the opening type. Keep an ID captured when the form opens separate
from a later read of an answer the worker can change.
An update with no property can assign
the original type, as can a saved guard. A lookup with a populated
update can leave the replacement type unchanged. A Basic list can offer
all its configured case types. An Advanced manual choice browses just its
declared type. Android can also keep a different type selected through a
standalone Search. The list must offer the Search action and the results
must allow that type. Web Apps rebuilds the selection against the list.

An automatic after-submit link matches by the choice's declared type.
A calculated choice has no type for this match. A choice from a list
can still supply the next form's selected case after a calculation.
Matching removes the source with the destination's key. Repeated choices
of one type therefore compare the allocated tags, including implicit
Advanced tags. A choice may have the tag of a new case in another
form. The registration occupies the first position when it opens a
case, and a repeated child still occupies its position even though
it supplies no single ID. Tag allocation needs the menu chain before any index
name can be inferred from the very links under consideration.
Android carries the actual selected ID even when the destination's own
list would omit that case. Follow each matched choice’s types through
the source’s submitted changes, including shared entries and otherwise
links. In a cycle, revisit a form only when one of its choices gains a
new opening type. An incoming link to one choice leaves the other choices’
lists intact. A manual assignment has a separate type check on the case
it carries. `automaticCarriedTypes` gives those types for one form,
including a source with no case writes.

An explicit link checks the case when Android queues its destination.
If an earlier destination changes that case before the waiting form
opens, check the later writes against the new type too. A form can
write the waiting case by ID even if it has no case picker or
selects an unrelated record. Follow every intervening form, including
its own destinations. A waiting form proves an earlier link's identical
case checks passed at dispatch. An extra check can still skip that link.
Keep the waiting ID separate from the form's
selections and allocations unless they can identify that same record.
This analysis never supplies the form a new selection.

A form can address the ID of a newly allocated child through a Hidden Value. A
create that captures a starting answer can use a different ID from an
update that reads the calculation at submission.

`retainedCaseChoices.ts` follows the selections Android keeps on
Previous. A return to the form menu can supply a sibling with the same
selection key. A return to a picker keeps only the earlier choices.
The selections before the first command can also survive Back to Home
and reach a different menu. Include these types and those selected in
standalone Search when checking a saved answer even without a link.
Every saved property write must fit the types the receiving choice can
supply, even when the write changes no connections.
For a Basic or Advanced load, check a linked save at the destination
each possible case reaches. Check direct saves in the same change
separately. A file link can still go to a plain Text property.
Match selections first, then IDs allocated for a registration or a
child outside a repeat. Each ID keeps its place even if its own
creation is disabled. A saved block can write under that ID before
Case Management runs. Match the declared type and follow the submitted
changes to find the case type Android passes on.
Check a saved property's type against the case the form receives,
even when the guard after the write restores the declared type.
An incoming choice can change the write without changing the final
connections (`automaticCarriedTypes`).
Before a first publish, a rename of the selected case can use a Save to
Case guard that writes its declared type again. An Advanced load that
reads the answer directly omits that guard. A later connection belongs
to the types the planned change can actually leave on the case.
Only a connection with a target can supply an Advanced menu's index name.
The own change on a form that opens several cases also uses a lookup
for a calculated connection without a direct ID. `caseLinkUsesLookup`
recognizes it even in saved apps that predate `nativeIndex`.
`saveToCaseActions.ts::generatedCaseTypes` supplies the link catalog,
the commit gate and Preview with the type assignments the form submits.
A shared row that saves only connections assigns the form’s declared type.
An Advanced close on a load leaves the type alone, as does a saved
close-only block with no update.

A survey's standalone fresh root create may carry `ownerAfterCreate`, and so may any create
that carries its `nativeUpdate` place, which only reading an HQ app sets
(`forms.ts::canSetOwnerAfterCreate`). It is one complete pair of value and condition,
separate from the initial owner on the same change. The ordinary owner
and predicate expression profiles apply. The two effects stay in the same authored case block and
the same submission transaction.

Case-operation expressions add submission-local leaves to the shared Expression AST: `field { uuid }` for a form answer, `id-of { opUuid }` for an earlier create, `acting-user` for the server-resolved submitting identity, and `unowned` for CommCare's explicit no-owner sentinel. Owner slots also admit two identity-backed location terms: `fixed-location { locationUuid }` names one app row, while `owner-location-at-level { levelUuid, ownerCaseType }` derives the destination level's current code and its nearest case-owning ancestor's `{code}_id` lineage join. Both must be the complete owner expression and are invalid in every other slot. The shared editor and checker use the actual slot context: form-field terms require its form and `formAnswers` profile, `id-of` requires an earlier create in `operationIds`, owner-only values require `ownerValues`, and `acting-user` requires `actingUser`, which a change's owner and the worker it records (`case_operation_modified_by`) hold; absence means the node is invalid and unauthorable, never preserved as a hidden compatibility state. An `id-of` is an effect dependency, not merely a generated string: every consumer of a conditional create inherits the producer's effective condition transitively, so a skipped create cannot leak its allocated UUID into a later effect. Runtime target/link expressions reject `id-of` anywhere in their tree; the first-class `{ kind: "op" }` target is the only safe way to address a fresh create because `casedb` is an immutable pre-submission snapshot. Persisted operation values use directional storage assignment, not predicate comparison compatibility: exact types, `int` to `decimal`, text/single-select string interchange, and a number or a date into a text property (saved as the text a device submits) are admitted; decimal-to-int, scalar-to-multi-select, null-as-clear, and every mismatched branch are rejected. Multi-select may write directly to multi-select storage, but cannot hide beneath concat/coercion because CommCare's token string and Nova's JSON array diverge; `concat` is the explicit portable boolean-to-text boundary. A case write can directly add a whole-number answer to a Text answer and store Core’s untyped text, with a nonnumeric result blank. A conditional retype establishes its destination type only on the same true branch, so later operations/links that rely on that transition inherit its condition transitively too; `lib/domain/caseTargetOrder.ts` is the one analysis used by wire and runtime alike. `caseRetype.ts::planCaseRetype` is the pure cross-schema plan: retained JSON properties, conversions that may park, source-only values to park, review need, the storage-atomic `safe` verdict, and the stricter `wirePortable` verdict. Scalar row metadata such as `case_name` and `external_id` is excluded because it always survives a type change outside JSONB. A form's case type change keeps the stored values and validates the leaves it writes against the destination. Case catalog edits use the separate migration and recovery path.

A `Module` (`modules.ts`) carries an optional `caseType`, the `caseListConfig` (a `Column[]` of eight kinds + an optional `filter` predicate + `searchInputs` + optional bounded `selection`), and the `caseSearchConfig` (search-screen display + niche filters). `selection` stores only `{kind: "multiple", maximum: 1..2_147_483_647, autoSelect?: true}`. Limits above 100 require the single-list Web Apps topology in `boundedFlatSelectionForm`. Its unconditional closing form allows 101. Its no-write follow-up can preserve the full authored range. Preview enforces its own 500-record opening budget. Automatic selection reads the whole matching case datum before any list sort or page and refuses an over-limit set; absence is the canonical one-case flow. `caseSelectionCardinality` and `caseSelectionMaximum` are the shared effective projection and stay separate from `isCaseFirstModule`, which answers navigation order rather than datum multiplicity. These structured configs are the single source of truth every case-list surface reads — validator, wire emitters, SA tools, and the case-list workspace UI. Their expression slots (the filter, calculated-column expressions, search-input conditions and defaults) hold `Expression` trees from `lib/domain/expression`. Search inputs are an exact stored union: text, date, date-range, barcode, a lookup-backed choice (`select` / `multi-select`), an advanced predicate over any of those widgets, or a hidden system value. The union is seven arms over two independent axes — kind (simple | advanced | hidden) and widget (scalar | date-range | select) — which is what makes a range default, a scalar range mode, and a choice list without a table unrepresentable. Simple inputs require a nonblank case property. A SIMPLE date-range input requires range mode; the ADVANCED date-range arm declares no `mode` slot at all and is `.strict()`, so it carries none. Neither date-range arm has a scalar default. A choice input stores `options: lookupOptionsSourceSchema` verbatim (the same table / value-column / label-column identity a lookup-backed question uses, plus an optional row filter over the table's columns and globals) and admits only `exact` mode; Nova never authors an inline choice list on the Search screen because CommCare's prompt reads choices from a fixture only. Every VISIBLE arm may carry `hint`, `required` (`{}` always, or `{when: Expression}` with an optional `message`; `searchInputRequiredMessage` supplies Nova's default sentence so no runtime falls back to its own words), and one `validation` (`{rule: Expression, message}`; Core keeps one per prompt). The `hidden` arm is `{kind: "hidden", uuid, name, label, value: Expression}` on the bare base: it has no property, no widget, no hint, no required, no validation, and never filters. It exists to be read by name (`input(uuid)` in a sibling's condition, `#search/<name>` in the module's case list registration form). `searchInputRuntimeValueType(input)` is the ONE reader of an input's runtime value type; a hidden input is text. Three slots resolve GLOBALLY — once, before any case is selected — so property and relationship reads are invalid in them: `caseSearchConfig.excludedOwnerIds`, `caseSearchConfig.searchButtonDisplayCondition`, and each scalar `searchInputs[].default`. Literals, session/current-user values, and pure calculations over them are valid (Search answers additionally so for `excludedOwnerIds` only). Two more slots resolve on the SEARCH SCREEN — after the worker types, before any case is selected: `required.when` and `validation.rule` may read the input itself and its siblings by bare `input(uuid)` (blank while unanswered, so `is-blank(input(sibling))` asks whether it was answered), session/current-user values, and literals, never case data. A hidden `value` resolves when the screen opens, so it may read neither case data nor another input. The actual slot profile and `checkExpression` own these scope refusals. `expressionReadsCaseData` in `expression/walk.ts` remains structural discovery; it does not replace the slot verdict. Owner-only availability is the exact `{ searchActionEnabled: false, excludedOwnerIds }` arm; it cannot carry Search-screen presentation, inputs, or an inferred Never condition. `caseSearchConfig.workflow` is what a worker sees first: absent is search first, `skipToResults` shows the search's matches as the menu opens, `listFirst` the case list, admitted only where Web Apps is not declared (`list-first`); `searchWorkflow` is its one reader. `formsReadSearch: true` runs the search as each case form opens, so the module's forms read what was searched for and found (`moduleFormsReadSearch`, CommCare's inline search); the validator admits it only on a case-first module or a bare case list, never beside list first, and it is the one module fact `defaultPostSubmit` reads. Sort lives per-column (direction, priority, blanks where it differs from the direction's own, and an optional authored `comparator`); the comparator a rule without one uses is derived from the property's `data_type` or the calculation's type (`caseListOrder.ts`). A case list and its online search may keep separate conditions.

A single choice imported from HQ can hold `restored-case-names`. It preserves
the editor's lookup table identity, while the screen offers names from the
worker's restored records of the menu's type. The saved optional
`status: "closed"` selects closed records the worker still holds. An absent
status selects open records.

A Search address picker (`kind: "address"`) has a field identity and an optional starting expression. Earlier documents can hold `savedDefault` as fixed text, a pair of text pieces, or a prefix and worker value. Both representations supply the manager's opening value and preserve the field across an ordinary edit. The browser sends the receiving fields after interaction. On Android the manager skips the address. A text or choice receiver links to its source by identity and tries the named address parts in order. Fields sharing an entire selector receive one update together. A brought-in subscription with ordinary topic and component syntax
keeps its spelling when the topic has no picker. An edit may activate the
subscription by linking the field to a picker by identity. A text or choice field can also keep an unmatched name or pipe-separated
topic, such as `home||city||region`. A later edit checks the publisher names again. A bare subscription
to a picker on the same screen requires repair in HQ because Web Apps raises
an error when it receives an address. Android leaves linked fields as ordinary
inputs. The search compiler resolves linked identities to current names at the
wire boundary.


A multiple selection is meaningful only where a follow-up or close form
consumes it. A bare case list root (a case list menu entry and no forms) may hand the complete set to its
one-tier structural child only when `caseSelectionCanFlowBetweenModules`
proves the same case type and cardinality plus a child maximum at least as
large, and that child owns the consumer. The validator rejects every other
terminal informational case list and any batch-consuming form that reads one
selected case in shared form logic. The own arm's writes are
different: no preload is offered on such a form (`casePreload.ts::saveOffersPreload`),
and each shared nonblank answer applies to every selected case. A blank answer preserves every existing
value; an authored default or calculation is a real shared answer and therefore
applies to the complete set. Case operations that run per selected case
(`forms.ts::caseOperationRunsPerSelectedCase`: a session-targeted update or
close, and a create linked to the loaded case, which makes one case under
each) also carry the multiplicity: the selected case is the current operation
iteration, and `session` inside it names that case.
`selected-case-row-id()` reads the generated row’s ID in that case change,
including its owner, name and field conditions. The same expression in an
operation that runs once per form has no selected row. Authored repeats remain the outer axis, and the selected-case order is the
inner axis. App-level effects still run once. A read of one selected case
(`#case/`) is operation-local and invalid in shared form logic or after-submit
conditions. A batch form's field logic may read the whole selection as a set
(`selected-cases`, through `count`, `join` or a predicate), never as one value
(`XPATH_MANY_VALUES`), and a link condition or a Connect expression may not
read it (`datum-not-supplied`, reason `selected-cases-carrier`).
The same shared authored-shape proof governs direct links and structural menu
inheritance; runtime selected count never weakens it. The document never stores
a selected case id or selected set; those are running-session facts.

A record slot evaluated after a menu's case is chosen (a form's display
condition, a case list's filter, an advanced Search input's predicate) may read
that case: `session-datum { selected-case }` for its id and a `project` over
`casedb` keyed on it for a property, spelled `chosen-case('<menu name>')` and
`chosen-case-property('<menu name>', '<property>')` in the record dialect, where
the entry passes through that menu as one case (`entryDatumSupplies.ts`;
`expression/chosenCase.ts` builds and recognizes the read, and
`expression/typeChecker.ts::chosenCaseAdmission` refuses it everywhere else).

Case-list choice labels follow the property reached on each screen.
`columnOptionOwners` resolves Results from the menu and Details from its
tab's row before following the link. Wording and translation units use
the same owners, including stored labels on a hidden screen. A worker
property does not inherit the selected case's options.

## Organization shape

`organization.ts` owns two flat Blueprint collections: levels and the catalog
of information places carry. Actual place rows are deliberately absent and
live in `lib/organization`. A level has a create-once code, mutable display
name, forest parentage, and two independent closed settings: case flow (holds
workers, owns cases, descendant reach) and address-book reach (which places a
worker can see and name). A location property has immutable UUID identity,
mutable slug/label/constraints, and optional level UUID membership; row values
key by the property UUID, never the slug. A closed accepted-values catalog is
nonempty at the schema boundary; an empty catalog would make a required field
impossible to satisfy and dead-end every future place write. Every collection
reader follows its membership array. Semantic level UUID lists are nonempty
and duplicate-free, so an address-book allowlist or property applicability set
has one canonical spelling. Persona locations store one nonempty
primary-first identity list, and absence means unassigned rather than an empty
second spelling.

## Who runs the app — properties, roles, personas

`users.ts` holds three flat collections that answer three different questions, and blurring them is the failure mode: a **user property** is a slot workers carry data in (the app's half of CommCare's custom user-data schema), a **user type** is a reusable role that fills those slots with defaults, and a **persona** is a named actor with stable identity that *references* a role and may override values. A **deployed worker** is none of the three — it belongs to a deployment, is created *from* a type or persona, and is deliberately absent from the blueprint. Authored references compile to their current saved slug. App export and upload never provision HQ's project-level `UserFields` definition or templates, and a publish creates no worker accounts: accounts come only from the separate worker-provisioning lifecycle in `lib/deployment`. Public docs must not imply that publishing does either.

Values are keyed by property **UUID**, never slug, so a slug rename rewrites nothing. Custom worker-information reads use the same identity law: expressions store `session-user-property { userPropertyUuid, source? }`, and prose stores `user-property-ref { userPropertyUuid }`; every target resolves the current slug only at projection. Expressions distinguish ordinary session user data from `source: "worker-record"`. The distinct name-backed expression `session-user { field, source? }` and prose `user-ref { property }` arms name fields with no Nova entity. Read from the session, the checker admits only a key CommCare writes itself (`BUILT_IN_USER_PROPERTY_SLUGS`; `undeclared-worker-field` refuses any other, since the session holds a custom key only where the project space defines it and Core refuses a read of a key the device lacks), and a read by name of a declared slug, from either source, is `worker-property-read-by-name`, so every read of declared information is its identity and a rename or removal finds it; declaring worker information under a name a read already uses, or renaming worker information to it, rebinds those reads to its identity in the same batch (`lib/doc/userMutations.ts`). The worker's record (`source: "worker-record"`) holds every property, so its name-backed reads of other names stand. The place keys of a worker assigned nowhere are the absent keys an admitted read can still meet: Preview refuses them as Core does (`lib/preview/CLAUDE.md`). Worker-property slugs begin with a letter or underscore and then admit letters, digits, underscores, or hyphens: HQ's Django slug validator alone admits leading digits/hyphens, but Nova also emits the slug as an XML element in both worker projections, so the intersection is the valid-by-construction boundary. `personaUserData` is the one place a role's defaults and a persona's overrides combine. UUIDs and authored slugs are untrusted record keys: membership and lookup always mean an **own** property, and record construction never uses assignment that can invoke the `__proto__` setter. `ownRecordSchema` exists because Zod's native record parser intentionally drops `__proto__`; it validates enumerable own entries and rebuilds through the shared null-prototype record helper, preserving that valid key as ordinary data. Mutation and hydration boundaries normalize every structural/derived identity map plus nested user value bag to that same representation before use, including ordinary objects produced by JSON and `structuredClone`. That keeps valid identities such as `__proto__` and `constructor` representable without letting inherited prototype members masquerade as authored entities. Each collection is a record plus a membership array (`userPropertyOrder` / `userTypeOrder` / `personaOrder`); both slots are `.optional()` and omitted when empty, so an app declaring none serializes byte-identically to one without them. The array is the sequence and is walked, never sorted — read them through `orderedUserProperties` / `orderedUserTypes` / `orderedPersonas` so no surface can order them differently from another. Their `blueprint_entities` rows carry a real ordinal. A user property's accepted choices are unique by exact value at the schema boundary; duplicate user-property slugs, user-type names, and persona names produce one deterministic finding for every member of the duplicate group in collection-sequence order rather than depending on record iteration order.

`BUILT_IN_USER_PROPERTIES` is the set CommCare injects into every worker's session AFTER the authored data, so it doubles as the reserved-name list — `__tests__/users.test.ts` asserts that every built-in slug is already unreachable through the slug rule rather than maintaining a second list. Each entry carries an `availability` saying whether Nova can honestly supply it before a deployment target exists, and a `readByRuntime` flag: exactly three keys change how the runtime behaves and the rest are inert. Slug legality itself is a CommCare rule and lives with the validator (`lib/commcare/validator/userPropertySlug.ts`), re-exported through `lib/doc/identifierVerdicts.ts` so authoring surfaces keep one import home. Two HQ `Field` columns are excluded on purpose: `regex` (paid privilege — an authored pattern would silently not validate) and `required_for` (the mobile/web split Nova does not model, because it provisions mobile workers only).

A case list is laid out either as a row of columns or as a **tile**: `caseListConfig.tile` (presence IS the switch) plus a per-column `tile` cell carrying `{x, y, width, height}`, its required `horizontalAlign`, `verticalAlign` and `fontSize` (`tileCell()` fills `left`, `top` and `medium`), and optional border / shading. Placement is NOT sequence — a cell is where a field sits on the grid, the config's two ordering arrays are where it sits in a sequence, and the two never derive from each other. The five presentation slots live INSIDE the cell because CommCare's `<style>` cannot exist without a complete `<grid>`, so styling an unplaced column has no wire spelling; keeping them nested is what makes that state unrepresentable rather than merely rejected. The schema keeps only the per-cell bounds with no repair ambiguity (non-negative origin, positive span) so an imported out-of-grid or overlapping layout still LOADS; the grid contract itself — twelve columns, a row for each field the screen shows and at least six (`tileRowLimit`, the rows CommCare HQ's own Case List and Case Detail pages keep, a Details tile's tabs counted), no overlap, full coverage — is the validator's (`lib/commcare/validator/rules/case-list/caseTileLayout.ts`). `tileGridExtent` is the derived fact every renderer must share: the drawn grid is the OCCUPIED extent, never the 12-column authoring canvas.

## Expressions, Connect, media live where their boundary is

`arith` `div` is real division in every slot, record and form logic alike; integer division truncated toward zero is its own operator, `quotient`. The calls `int`, `round`, `floor`, `ceiling`, `string-length`, `count-selected` and `position`, like `count`, return `int`, because Core stores an integral number as an integer; `number`, `sum`, `min` and `max` return `int` when every argument is `int` or yes/no, for the same reason. In form logic `coalesce`, `if` and `switch` branches agree on the scalar type they give, a node-set read and a literal alike, with `int` and `decimal` agreeing on `decimal`. A decimal operand produces decimal arithmetic. Runtime compilers project the admitted type through `expression/numericType.ts`, using declared field, property and lookup-column types rather than inferring from the current value. Runtime form bindings and folded lookup values preserve those declarations. Zero division, floating-point precision and evaluator range limits are not generalized into a cross-runtime parity promise.

Every persisted expression slot stores the recursive `Expression` union in `expression/`. **References are identity; text is a projection.** Form logic, filters, calculated columns, Search, links, and operation values share this representation. `slotContext` derives the actual owner, profile, form graph, row scopes, and entry supplies; `checkExpression` checks that context, while `typeOf` reads the same inferred result without applying the slot's root expectation. Form text binds through the parser and prints through `printFormExpression`, retaining friendly paths such as `#form/first_name`. Field and worker-property renames do not rewrite their identity references. The expression package's contract describes the distinct form and record rules, generated form-node identities, finite reads, and closed-form slots. Connect is a per-form opt-in (`form.connect`) gated by the app-level `connectType` (`learn` | `deliver` | null). Every stored Connect sub-config has a required nonblank id, matches the app's Connect mode, and participates in app-wide id uniqueness across Learn and Deliver sub-kinds. Local editor/tool drafts are separate types; they receive their final id before entering the document, and emitters only assert the already-complete invariant. The media primitives (`MediaAssetId`, `Media`, the format registry `ACCEPTED_FORMATS` from which the MIME partitions, the extension lookups and `ACCEPTED_EXTENSIONS` derive, `MODEL_READABLE_IMAGE_MIME_TYPES`, size caps, the in-memory export mode's budget, GCS key derivations) live in `multimedia.ts`; MIME alias and extension lookups accept only their own declared keys, so inherited JavaScript names cannot become MIME values. The verdicts, manifest, and wire emission live in `lib/media`.

Every reference-capable label, hint, help text, validation message,
select-option label, and case-property label stores a `ProseTemplate`
(`prose.ts`), never a string: an array of typed parts: text, the four references, and value, a calculated value holding a form-rule Expression, on a field's prose slots and never in the case type catalog. A value that only reads one reference is stored as that reference. The same identity rule as expressions
applies — a reference holds identity, so a rename rewrites
nothing. A literal `#` is text; only a part is a reference, which is why typing
`#form/name` into a label leaves it literal. Adjacent text parts are
noncanonical and reject, so one authored value has exactly one representation.
Text parts preserve their authored characters, including entity-looking spellings
such as `&amp;` or `&#x1;`. XML emission never decodes prose; Markdown rendering
belongs to the surface that displays it.

Read a template through the right projector. `projectProseTemplate(template,
doc)` is the human one: it takes the owning document and returns
`{ ok, text, unresolved }`, rendering `[reference needs repair]` rather than
leaking a stored UUID. `printProseTemplate` is its strict twin for wire and
runtime callers and throws on the same input rather than emitting a guess.
A value part prints through the caller's printer; with none, the human projection reads [calculated value] and the strict one throws.
`proseTemplateText` returns only the literal typed characters and is NOT a
projection — it exists for search and comparison, where matching what someone
typed is the point. Interpolating a template into a string produces
`[object Object]`; every consumer walks the parts.

Lookup table, column, and row identity is domain vocabulary even though lookup
persistence lives elsewhere. `lookupIds.ts` is the import-light leaf containing
the three distinct UUIDv7 brands and their runtime schemas. Never collapse them
to one generic lookup id, and never import `lib/lookup` into this package.

**Built-in icons** (`builtinIcons.ts` — the closed reference schemas + the `MODULE_ICON_SLUGS` / `FORM_ICON_SLUGS` tool enums — plus the generated `builtinIcons.catalog.ts`) are a curated set of menu-tile PNGs Nova ships. Uploaded assets use the strict UUID-branded `MediaAssetId`; built-ins use the separate closed `BuiltinIconRef` (`nova-icon:<catalog-slug>`). Only module, form, and case-list icon slots union those families, and each slot accepts only its matching module/form catalog. App logos, audio labels, field/option media, image-map cells, chat attachments, routes, and persistence accept uploaded UUIDs only. A prefixed string is not identity unless it is in the closed catalog. The catalog (slug → kind/label/contentHash/sizeBytes) is regenerated by `scripts/build-builtin-icons.ts` from the masters in the sibling `nova-claude-design-icons` repo; the shipped 512² PNGs live in `public/nova-icons/`. Built-ins resolve to shared bytes at the manifest seam (`lib/media/builtinIconAssets.ts`) and never impersonate uploaded rows.

## Deep-link entry points

`entryPoints.ts` owns the optional destination-owned singleton identities:
`Module.entryPoint`, `Module.caseListEntryPoint`, and `Form.entryPoint`.
Every entry point has an immutable global authored UUID and an app-unique
external `id`; the form variant alone permits `ignoreDisplayConditions: true`.
Absence preserves historical documents without backfill. `entryPointInventory`
walks destination order and derives ownership; labels and suggested IDs come
from this same domain seam. A destination rename does not rename its external
ID. Runtime selection requirements and wire eligibility are projections, never
stored beside the destination.

`Module.parentCaseModuleUuid` names an explicit parent-record selector. Absence means a flat list, even for a child record type. It is independent of structural `parentModuleUuid`; changing catalog ancestry never chooses a navigation route. The selector must use a different record type and form an acyclic route. A basic case list follows any direct non-extension index to the selected ID. An advanced case list follows its named index to the selected ID regardless of the stored relationship. Historic cases may carry links outside the catalog ancestry.

Operation writer inference preserves a known destination type when the value is
storage-assignable to it, using `isValueStorageAssignable`: text and single-choice
values share string storage, and integers fit decimal storage. This does not relax
field-kind agreement or per-branch operation validation. Unknown destinations
still derive from writer evidence; incompatible opinions remain a rejection.

Form-readable references use `toReachableIndex`: declared properties plus the
canonical standard case properties at every reachable depth. Registration
forms still read only their new record ID before submission, and surveys read
no selected record. Do not require custom definitions to read built-in metadata.

## Choices from available cases

`SelectOptionsSource` has inline, lookup, cases and available-cases arms. A cases source
names a declared `caseType`, a `labelProperty`, an optional condition Expression,
and an optional `sortProperty`.
Its values are always exact case IDs; no value-property setting exists. Omitted
filter means every available case of that type, including locally retained closed
cases. Builder creation adds an explicit status=open predicate; tool preparation
defaults only the label to case_name. Labels are case data, not translation units.

Within a case-choice filter, `prop` is the candidate record (or related record in
a nested relationship), while `form-case` is the scalar selected form record or
one of its ancestors. `formRecordScope` supplies the exact admitted types;
registration, survey and multiple-selection forms have no scalar selected record.
Case labels, filters and selected-record leaves participate in reference indexing,
property renames, retirement checks and source replacement like other carriers.
Form case and table filters also admit the zero-argument `position()` call for
the candidate's one-based source position, evaluated before sorting. A case
candidate's position is counted within the declared type.

An `{ kind: "available-cases" }` source on a single select offers the entire
already authorized restored case database in device order, including retained
types outside the active catalog. Optional `status: open` or `status: closed`
keeps only cases with that status in the same authorized snapshot. An optional
`propertyMatch` offers a row when its stored text equals the configured value.
A second value can match either the same property or a different property in
that row. Requiring both values uses two distinct properties of the same row.
The source saves the opaque `case_id`. Its optional label and sort properties read each matching case independently of its type. Absent those settings, labels use `case_name` and order follows the device. Operations using that ID check the target against their own type.


## Forms listed in another menu

A menu may list forms owned by another menu. Its `formsFromMenu.menuUuid` names the source, its exclusions and deep links name source form UUIDs, and its own `formOrder` stays empty. `menuFormUuidsOf` enumerates the visible forms of a particular route. `moduleUuidOfForm` still returns the unique owner. Worker commands address the route menu and source form together. A form read, history entry, case write and translation have one source identity across every route. The route derives the source menu's case type and selection cardinality and owns its list, search, display and media. A source submenu has one child under each route to its parent.

The listing menu holds its own deep links to single forms only where its source has a case type (`basicCaseSlots.ts::listedFormLinksSavable`): CommCare HQ's menu settings page sends those links with every save but renders the field its save reads only where `is_surveys` is false, which reads the stored `case_type` of the menu listed, so a listing of an untyped menu's forms with them is refused at the gate (`MENU_FORM_SOURCE_INVALID`, `survey-form-links`) and on reading. A typed menu whose forms are all surveys uploads its case type (`expander.ts`), so its listing keeps them; the test is the stored type, never `moduleCaseTypeForActions`.

### Selections before the first menu command

A form listed on the first menu may explicitly return to the previous screen. A form returning to a submenu can carry its existing selection when the submitting entry supplies the first menu’s record. Both use the selection’s identity and cardinality. The default destination on existing forms stays stable when the author gains an additional explicit choice.

On Android, Back to the first menu can leave a case in front of the next command, which takes it by its datum ID whatever type it lists: the route is held on both platforms. Web Apps starts a fresh first menu and checks the destination it actually opens. A destination whose selection maximum differs places a finding with a route back to a fresh choice; only a list that chooses several cases sets a maximum, and no Android runs one, so the gate judges every route at its destination wherever the app runs. A nested entry can use distinct arguments to ask for a patient and a visit, even though it passes through that same first menu.

### Menu layout

The first menu uses `appSettings.firstMenuLayout`. Other menus follow
`appSettings.formMenuLayout` (absent for lists, grid, or individual).
A basic menu’s optional `menuLayout` carries its individual grid choice,
including while an app-wide choice makes it inactive. The choice keeps its
basic placement because an advanced menu cannot hold it. In individual
mode one grid contribution makes the whole shared screen a grid, including
forms shown above in a parent. A contribution omitted for lack of commands
has no effect. The first menu uses its own setting even if no menu puts
forms there. `menuScreens.ts` owns both projections.

A date-count column measures whole periods since or until its saved date. Its
seven period choices have fixed, signed day counts, and its sort key is the
original date. Existing interval columns keep their custom threshold wording.

A case map uses the UUIDs of the location and layer columns on the list. Boundaries and points require a location, and a color requires the geometry it colors. Android reads the first usable location per case, while a Web Apps target with case list maps enabled reads its first location column. A worker-distance column is Android-only. The Case Store computes its displayed kilometers and its independent whole-meter order using the fix bound to each query.

The custom tile rule that hides a location on Web Apps applies only to
custom cells. A named text slot displays its heading and value together on
both platforms. Map inputs follow the physical fields the list emits.


An ordered label or image rule owns its localized wording by row UUID. A saved
value is held verbatim, including blank and whitespace. A condition is a
typed record expression over the case under `case_list_mapping_condition`,
addressed by column and row UUID. Ordinary choice labels collect matching
sequences in rule order. A first-match label rule stops at the first match and
sorts by its localized display text. Images stop at the first match and sort by
its position. All three leave an unmatched display blank. Immutable snapshots
before row identities keep their old scoped translation keys. The Step 7
conversion gives current rows a reproducible UUID under their own column and
moves the translation overlays that belong to those rows.

A calculated case field owns the pieces of wording used in its expression.
Each piece has a UUID and one translation unit. A `case-text` expression
refers to that UUID within its own field. Unused pieces remain editable and
translatable. The worker’s selected language supplies the same values for
the displayed result and its sort key.
### Several entries opening one form

The shared entry uses the parent's XForm (`forms.py::ShadowForm.source`).
An Advanced action or a block that takes a selection's ID directly follows
its replacement. A lookup that requires the original type still checks
that type. `entryOperationCaseType` shares the decision across the writes
of a change. Its key includes the operation itself because a proposed
placement can differ under the same UUID.

A shared entry has its own `Form` UUID. Its `shadowOf.form` identifies the ordinary advanced form that owns all questions, case writes and created cases. Both forms must already be in advanced menus. The entry owns its name, visibility, navigation, computed opening values and an ordered selection list. Each replacement keeps the parent choice UUID while choosing its own source and case type. Each additional choice owns a new UUID and supplies a read-only record. A parent choice can be left out when the shared questions and writes can execute without its value. `formContentUuid` resolves the question tree and `formEntryRecord` resolves the record that a particular entry selects. Entry routing, session state and submission receipts use the entry UUID.
A hidden value’s optional `answerType` keeps the kind of answer its opening assignments cast to. An absent type uses the ordinary inferred type, including the date and time of a clock-keeping calculation. Reading an app holds its existing type explicitly, so a change to its calculation keeps its answer class.

### Independently placed submitted values

`fieldOrder` holds worker controls and each bodyless field's Builder position. A question can name a different group in the same repeat entry to hold its answer with `submissionPlacement: {parent}`. Groups and bodyless values keep their screen parent. `formSubmissionLayout(doc, form)` resolves the control and submitted parent maps and derives the stored data order the HQ form builder preserves, over the form's slice; `submissionLayout(form, fields, fieldOrder)` does the same for field records held outside a document (a preview's translated fields). Form expressions, generated case paths and read-back use the submitted tree. Workers traverse the control tree and read and write by those submitted identities.
A form’s submitted answer envelope is `Form.dataRootName`. Its effective value is `formRootName(form)`, defaulting to `data`. It is independent of the form’s visible name, UUID and submission namespace. The accepted name must be both an XML name and one the mobile XPath lexer can address. Attachments resolve against the committed form's effective root and repeat indices.

Repeating groups can carry localized prose for their first and subsequent add buttons (`addFirstLabel` and `addLabel`). The repeat owns each text by its field UUID. An empty repeat falls back to the subsequent caption when the first is absent. A later invitation uses only the subsequent caption. Existing language resolution, answer references, rich-text editing and read-back all use the ordinary field translation units.

A Hidden Value’s `answerNamespace` identifies it to its receiving service. Omission means inheritance. A question’s `lockedInHq` applies to the HQ form designer; Nova editing continues to use the Project role. The worker declaration accounts for answer IDs that Web Apps reserves for submission instructions.

A form’s submitted answer root uses the intersection of XML element names and the worker’s XPath names. The form designer scans for `instance`, `bind` and `parsererror` at any depth. Those exact names belong to the reader, including at the answer root. The question-ID restrictions on names such as `case` do not apply to that root. A root containing non-ASCII characters requires an Android-only app. Formplayer decodes the XML instance as ASCII before Web Apps can open it.

### Automatic form location

`appSettings.captureLocation` and `form.captureLocation` store independent optional true switches. Their effective result also includes Connect (`locationCapture.ts`). A form’s own choice survives an app-wide request. On the wire Connect makes the app-wide choice indistinguishable from its requirement.

### Question display

`questionDisplaySchemas.ts` and `choicePresentation.ts` define the per-kind slots. `fieldDisplay.ts` lists the choices, labels and platform advice exposed by Builder and the shared tools. A split presentation stores the actual widgets seen by Web Apps and Android. Row counts are normalized decimal digits, including zero and values beyond exact machine integers. Android grid columns are positive Java integers. The native grid draws choice pictures only. The alternate Gregorian calendar’s extra action clears the selected day directly from the question. An address or attachment has ordered channel names. A receiver holds its channel and returned field independently.

### Form behaviors held by a text

`Form.automaticSubmissionText`, `skipAutomaticSyncText` and `validateChangedAnswersText` (`forms.ts::formBehaviorRoles`) each name the question or choice text that carries a Web Apps behavior: one `carrier` and optional `alsoUsedBy` aliases, each an `ItextUnit` by field (and option) UUID and role. The text stays the slot's own translation unit; the behavior never copies it. Renaming or moving the question keeps the behavior, and its reference slots (`referenceSlots.ts`, one per role, member and part) carry the identities. The gate (`lib/commcare/xform/behaviorTexts.ts`) holds that the carrier is still written, that aliases agree in every language, format and media, and that HQ's merge of equal texts does not absorb the pragma id. The activity notice key, title and window use these same text identities. A title or window requires the key. `Form.savedFormDescriptorText` uses the same carrier and translation contract for the text Android evaluates on every save.

A Details-only calculated column in a Web Apps menu that opens a standalone
Search can carry a second, text-only branch (`searchResultDetail.ts`).
The branch names one supported Search field by UUID and may wrap its submitted
value in literal text. A hidden Text field that Search matches by name supplies
its starting value. The ordinary expression retains the alternative text
to restore when the author removes the Search branch. The Details branch cannot participate in result cells, filters, or
sorting. The result receipt preserves the submitted value, including empty
text when the request had none, for the selected result and Search that supplied it.

Results calculations can read the returned records on both platforms.
Web Apps can also supply the submitted answers when the app runs on both
platforms. Android leaves those answers unloaded. A calculation that
always reads an answer requires Web Apps alone. Follow fixed guards and
short-circuiting tests in evaluation order. Track which true and false
outcomes the worker can reach without an answer. For comparisons and
switches, retain up to 16 alternative values or combinations per operation
and 4,096 UTF-16 units across distinct strings. Beyond that, keep the
outcome unknown. These limits bound static analysis only. A displayed case proves
its own Search returned at least one row. That fact can survive a test
the case itself passes without establishing which other cases pass.
Even an unused fallback in `coalesce` is evaluated. Core opens the
instance of a path immediately but can leave its predicates unread
until a function or a displayed result uses the nodes. A conditional
answer read can stop a plain list
or appear as an error in an optimized cell. Android opens local cases
before standalone Search even when Web Apps opens Search automatically.
For a separate Search, `searchOnly` or any reachable read of its
returned cases or answers requires Web Apps. The saved roster test
counts either root. Keeping its other arm does not protect an unavailable
Search read. A fixed guard within the Results formula can still exclude
an unreachable read. Use `searchResultCalculationNeedsWebApps` for an
edit, a platform change and an app brought in from HQ.
An imported inline property keeps its qualified lookup when only the
label or sort changes. A text property uses the row's own value. Other
properties keep the typed Results projection so the worker sees the
returned node's spelling. Adding a Results calculation replaces the text lookup, even
when the saved alternative still names the same property. The builder
and the shared tool remove `inlineResultProperty` on that edit. The
validator rejects a column carrying both instructions.
Check which menu actually supplied the query before showing a layout
above a form. An identically named query on a different menu has its
own answers and results.
An inline calculation that reads the answers alone may use the ordinary
slot when the builder gives it a sort or a tile. Its platform check and
Android evaluation follow the same formula in either slot.
Sorting a calculation over returned cases or one with a saved
alternative keeps its Results slot. Both display and sort take the
value selected on that route.
If adding a guard would combine different sort fields, a calculated
column can keep its separate order with `separateSortGroup`. The Case List
editor matches fields by exact spelling. The printed grouping changes
no calculation. The setting belongs to the imported column identity.

A project-supplied search has a catalog UUID and display name in app settings.
Each participating menu holds the UUID and ordered named values. The values
are expressions, and a visible search field can send its answer, or supply an
expression that sends it under another name. An established field keeps its
UUID when changing search source. The country server, project space, service
ID and credentials are outside the document. The result contract derives
from the fields read by the menu and its supplied expressions.

### Android app questions

A text question can open an Android app to get its answer. It owns an action name, named input expressions and named result destinations identified by question UUID. A second supported question can use that question's action by UUID. The invoking question supplies the current repeat row for every result. Each sent expression has its own slot keyed by its parameter name and occurrence. Duplicate inputs survive a read and save. Android sends the last value for that name. Copying a group rebinds its internal question references and gives copied action questions form-wide unique IDs.
