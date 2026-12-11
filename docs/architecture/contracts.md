# Architecture contracts

Shared product, delivery, architecture, and UX invariants for changes to Nova.
Read alongside the [implemented complex app architecture](complex-apps.md#what-is-built)
and the nearest subtree contract.

Every CommCare citation uses stable names (`file::function`), never line numbers
— upstream lines rot silently.

---

## Delivery discipline

**Ship the end state.** A unit ships what it will finally be and nothing else. No
version floors, capability leases, reader-version gates, staged activation flags,
traffic-split controllers, or compatibility shims between a unit's own PRs. Work
splits across PRs for review — including a stacked-PR train that lands in
order — but no PR carries code that exists only because of the split.

**Instant live.** A merge to `main` builds one image, runs pending migrations as a
blocking Cloud Run Job, and deploys one revision. That is the entire release
mechanism. Cloud Run waits for the startup probe before moving traffic; a deploy
may briefly interrupt the service, and that is accepted rather than engineered
around.

**Instant migration.** A data migration reaches its final shape in one step. It
never lands a transitional column, a dual-write, or a backfill that a later
release finishes. Migrations are additive where they can be and immediate where
they cannot; a migration that has run anywhere is immutable, because it must
still build a fresh database years later.

**Direct maintenance cutover.** A persisted-shape change that the old and new
revisions cannot both read is not forced through a rolling compatibility layer.
Its advisory production scan runs first. An advisory scan writes nothing, also
when it reads an external system with a member's stored credential inside the
migration Job; the migration itself records each credential it uses. The
exceptional operator runbook then
blocks ingress and every independent writer, drains in-flight work, proves the
database quiescent, and reruns the blocking scan under the migration's locks.
Only that frozen proof authorizes the one final-shape migration. The exact new
image then deploys and proves it can read the shape before writers and ingress
resume. A writer that the deploy's own prerequisite check requires enabled, and
whose database authority holds nothing of the changed shape, resumes before the
deploy. A verified restore point, rollback decision, capacity proof, runbook,
and post-migration scan ship with the behavior. Failure after the first write
leaves traffic paused; an old revision never resumes against the new shape.
This is accepted downtime, not a staged rollout: there are no dual readers,
dual writes, temporary schemas, aliases, feature flags, version gates, or
traffic-split controllers.

At an incompatible app fold, each live HQ target keeps the comparison for the
revision it received. In the conversion transaction Nova checks its original
revision, bound baseline digest, mapping and pending changes under lock. The
conversion verifies the resulting conflict, renamed case properties and
identity projection against that target’s original comparison, including the
reason one was already unavailable. An editor’s intervening change stays
unpublished. Recoverable apps in the trash take the same conversion. The
read-only scan on the previous schema and the scan after the candidate DDL
produce the same receipt for unchanged targets. That receipt pins the deployed decoder’s source commit, Git tree, dependency lock, executable bytes and the exact converter and settings. The old release reads old snapshots, certificates and mutations. Serving reads the converted snapshot from its new horizon. The converter verifies targets
one at a time in the app transaction. A released HQ claim keeps its comparison
for a possible reclaim. Only a request made under the current claim can use it.
A review that would associate an HQ change with an existing Nova head checks that
head under lock. Active HQ app imports hold the fold. A publish prepared below
the current horizon asks for a new publish before sending app content. A saved
case-property rename has the same effect on the take decision across every fold,
including when an old property name is reused. The certificate records the old
release’s review at the cut and, separately, the origins of surviving case
properties from its admitted commands and effective storage schema. An
immediate second fold preserves both. The published take honors every displayed
rename and every move of surviving data, including a move the released review
missed. A later edit composes with the surviving
origins so moving data under a newly reused name still holds the take.

**Valid by construction.** An invalid app cannot exist. Every mutation batch is
gated before it commits, identically on the chat SA, the visual builder, and the
MCP API. Private agent work may be incomplete; only valid checkpoints become saved
apps. Builder commits remain immediate, and Preview and export read saved state.
New mutations follow the fold rules in `lib/doc/CLAUDE.md`: mutation-bearing app
changes after the active baseline must always replay. When a stored
shape changes incompatibly, the same release either migrates the replayable
suffix or atomically establishes an explicit fold horizon whose earlier rows
remain opaque audit history. A horizon expected to support later replay owns an
immutable, complete Project-bearing persisted baseline keyed to its exact app
sequence; a reload boundary by itself is never treated as reconstructable
state. App birth comes from the Builder's explicit blank action, a reviewed
architect checkpoint, an ordinary authoring session's first valid checkpoint,
or bringing an app in from CommCare HQ.
All four use one genesis writer with identical admission: the construction batch reduces from the canonical empty Blueprint,
passes the absolute gate and full export readiness, and its complete
immutable result is recorded atomically as the sequence-`1` genesis baseline
beside the app root, entities, exact lookup/media edges, runtime case-schema
rows, and an intentionally empty attributed `fold-baseline` app change. The
runtime catalog includes the built-in worker case even when the app declares
no case types. The
construction batch is not replay history. `explicit-blank` (the builder's
"blank app" action) is born as the canonical starter: a
real nonblank name (`Untitled` when none was supplied), one survey module,
one survey form, and one text question. `design-slice` is a chat build's
materialization: the app is born as its design's first meaningful reviewed
workflow, with the run's holder and credit reservation transferred from the
design session onto the app row in the same transaction. An ordinary session
materializes its complete candidate without fabricating a design plan or build
run; its session-to-app mapping and exact checkpoint receipt commit with the
app. `hq-adoption` is an app brought in from CommCare HQ: it is born
`complete` from the reader's construction batch, with no holder, reservation,
credit or design session. Its lookup tables, places, media edges and the
adopted deployment with its claim on the HQ app commit in that one
transaction; its media files are published before it, as ordinary ready files,
and are all that can outlive a birth that fails. Every birth hands
its surface the one strict activation receipt (identity, Project capability,
the exact sequence-`1` blueprint, its canonical digest, and — on the blank
path only — the starter UUIDs, and on a brought-in app only, where it came
from); a persisted empty app, optional seed path, independently reconstructed
starter, or placeholder `apps` row is forbidden. A design session is a record
of work toward an app and is never an app.

The gate consumes the exact parsed JSON value persistence can replay. Before
reduction, one shared admission boundary safely detaches a proposed live batch
without invoking accessors or serialization hooks, proves that it is a JSON
data tree, round-trips it through JSON and the one current `mutationSchema`, and
requires the schema output to be exactly the same JSON value. Object-key order
is immaterial; own-key presence, dense array order, and primitive values are
not. A dropped, defaulted, coerced, stripped, sparse, non-finite, non-plain, or
otherwise non-JSON value rejects before any reducer, deduplication latch,
sequence check, saga, or side effect runs. An optional-slot clear is explicit
`null`, never `undefined`. Accepting writers consume only the opaque, detached,
deeply immutable admitted batch and persist, stream, and return that same value,
not a caller-owned object or a re-diffed candidate document. Mutation-bearing
durable readers reassert the same final schema contract before replay.
`app_changes` has its own exact envelope admission: the closed kind set is
`autosave | mcp | chat | publish-placement | blueprint-migration | hq-changes | fold-baseline | project-move`.
The first six carry a nonempty admitted mutation batch and null Project-move
columns; `publish-placement` is written only by a publish, at the head it
emitted and before anything reaches CommCare HQ, and holds only placement
holds; `hq-changes` is written only by a bring-in of changes made in CommCare
HQ, at the head it was reviewed at, by the member who chose it, and carries no
run; `fold-baseline` carries exactly `[]`, null Project-move columns, and
one matching immutable baseline; `project-move` carries `[]` or the nonempty
media-remap batch and requires nonblank distinct source/destination Project
identities. This is mutation and app-change admission, not a second historical
parser or a post-write normalizer.

The browser collaboration frame is intentionally narrower: it accepts only
`autosave | mcp | chat | publish-placement`, which open tabs fold without a
reload, keeping their undo history. If a suffix contains `blueprint-migration`,
`hq-changes`, `fold-baseline`, or `project-move`, the server first validates that complete
durable suffix, then the client reauthorizes and reloads the current app
snapshot before it may consume any earlier ordinary frames from that suffix.
Canonical folding starts from the greatest immutable baseline and its stored
Project, applies every subsequent Project move with exact source/destination
continuity, and must finish at `apps.project_id`. Historical intermediate
documents need only reduce strictly; lookup admission validates the single
final folded document against the final Project's current table definitions.

**Runnable topology is closed.** Every module, form, field, and flat authored
entity appears exactly once in the membership sequence that owns it. Every
membership entry resolves to the expected record kind and valid parent. A
parent is required for an owned/nested kind and is exactly null for a
Blueprint-root or flat kind; an unexpected null/non-null parent, missing or
wrong-kind parent, cycle, duplicate membership, stray sequence key, or
record/sequence disagreement rejects the document. No authorable entity may
persist outside the runnable topology. Domain validation, the commit gate,
assembly, decomposition, reads, and writes enforce this same invariant; an
unreachable record is corruption to repair, never a tolerated draft or an
alternate storage dialect.

**Every wire unit names its fixture.** A unit that emits new wire states the
CommCare suite fixture under
`commcare-hq/corehq/apps/app_manager/tests/data/suite/` that its implementer and
its reviewer assert the emitted bytes against. The bar is "would HQ's importer
accept these bytes", never "does the shape look right", and it applies to tiles,
form links, endpoints, and multi-select alike.

Some shapes HQ never filed as a fixture file — it asserts them as inline
`assertXmlPartialEqual` partials inside its own test. Those partials **are** HQ's
canonical bytes; whether they live in a file is HQ's filing convention, not a
difference in authority. So where no fixture file exists, name the inline
assertion by `file::Class` and assert against it exactly as against a file. What
the rule forbids is unchanged either way: "I verified it against the emitter" is
not a byte assertion, and a unit that cannot name a byte oracle has not met the
bar.

**Nova's exports are proven where they are read.** In the proof lane
(`proof/`, `proof/README.md`) CommCare's own code, at the commits
`proof/pins.json` names, reads every document of a reproducible corpus as
Nova's real publish client and compilers export it: CommCare HQ's own import,
build, case processing and editors and CommCare Core's own runtime on every
pull request, and with them Formplayer's own application, HQ's Web Apps
client, CommCare Android's own code and CommCare Connect's own server each
scheduled night over what changed and each week whole. The corpus holds apps
CommCare HQ's own pages made beside Nova's own documents (`proof/matrix`,
`proof/hq-apps/`), and Nova's reader is held there too: what Nova exports
reads back to the document that made it (proof 6), and the reader's claims
agree with the lane's own classifier of the manifest (parity). Every difference a check reports
is either erased by a spelling rule whose own tests show that each reader it
names reads both spellings alike, held by an entry of the known-defect
register (`proof/known-defects.json`), or, on an app made in CommCare HQ,
named for that app by the first-publish register
(`proof/first-publish-changes.json`), which is strict both ways. No
known-defect entry holds a difference of proof 6, parity, the stored-app
comparison or the first-publish judge: such a difference is fixed where it is
found. The register is strict: a new
difference fails, and so does an entry nothing shows any more on its document
or on its retained control, so a fix moves its entries to the fixed-defect
register (`proof/fixed-defects.json`) in the same pull request, where each
still shows on its retained control and is held on no document. A reader's walk that stops short of its end is held the same way, by
name (`proof/walk-stops.json`). A symptom that shows only under a
project-space configuration Nova's publish refuses reaches no one, and is not
a defect.

**Every author-facing vocabulary ships its three editor surfaces.** A unit that
adds something an author can create also ships its SA tools and its MCP
projection — the three editors edit one document, so a vocabulary reachable
from only one of them is an unfinished feature, not a smaller one. Public docs
move when that vocabulary changes a reader-visible task or workflow, and teach
it in friendly authoring language. Exact UUID parameters and typed payloads
belong in the callable MCP reference, not in ordinary user guides; an internal
identity change with no natural reader-facing explanation does not manufacture
one. Where a vocabulary is deliberately builder-only, the unit says so and why.
Project-scoped authored state follows the same completeness rule even when it is
not stored in the Blueprint: Builder, SA, and MCP Project-data writes share one
typed persistence and governance boundary, and a reviewed chat design declares
that state before its Blueprint references are constructed.

**Authored state and emitted state are distinct.** Every saved case-list column
must remain valid even when it is hidden in both layouts and absent from sort.
Hiding a column is a reversible presentation edit, so schema admission, the
commit gate, builder recovery, SA/MCP projections, and migrations retain and
validate its complete definition. Only preview, CommCare compilation, and
emitted-reference walks consult the two predicates that say a column reaches a
runtime: `caseListColumnRuns`, a runtime evaluates its value, and
`caseListColumnTextShows`, its header, labels or images reach a screen. A hidden definition is not deferred invalid data and
revealing it never opens a repair flow.

**Nova is not CommCare HQ.** HQ, CommCare Core, Formplayer, and CommCare Android
establish only what the target wire and runtime accept, reject, or execute. Two
further HQ facts bind Nova: every app Nova emits is one HQ's current editors can
produce and keep, and reading an app changes nothing HQ's servers or existing data
depend on. HQ's authoring models and UI still set nothing about how Nova
authors, and "HQ does it this way" is never a design argument. Each app says
where it runs, in Web Apps, on Android or both, and a new app runs on both. Nova
emits for the platforms an app declares and holds only what each of them runs;
where a feature behaves differently on the two, the difference is a row of one
table held to the surface manifest (`lib/domain/platforms.ts`,
`lib/commcare/surface/__tests__/platformFeatures.test.ts`), and the builder
states it where the author works.

**Some of an app stays CommCare HQ's.** Content outside an app's menus that Nova's publish never writes is kept at CommCare HQ's value only when three things hold: no publish changes it on that project space; nothing the document holds does something different under its value; and every Nova surface that shows or runs what it changes reads the project space's value or says how it differs. `lib/commcare/surface/keptAtHq.ts::KEPT_AT_HQ` holds one row per kept entry with what a `.ccz` does, what Preview does and what a first publish to another project space does, and a test binds it to the manifest both ways.

---

## Approved product contracts

These decisions are closed unless the project owner explicitly reopens them.

### Identity and references

- **Every authorable Nova entity and every cross-object authoring reference is
  addressed by its immutable UUID on every editor surface.** This includes
  modules, forms, fields, select options, case-list columns, Search inputs,
  uploaded media assets, lookup tables, lookup columns and rows,
  worker-information properties, user types, personas, operations, organization
  levels, locations, sections, links, and endpoints. SA and MCP tools accept and
  return the same identity-bearing domain shapes the builder stores; they never
  introduce a parallel slug, path, tag, wire-name, position, or mutable-id
  address layer.
- A Nova UUID is lowercase hyphenated RFC form, version 1–8, with the RFC
  variant. Uppercase, nil, max, malformed, non-versioned, and non-RFC-variant
  strings are rejected rather than normalized. Domain-specific UUID identities
  may further restrict the version, such as UUIDv7 lookup ids.
- Human names, module/form/field ids, operation ids, Search input names, lookup
  tags, column wire names, worker-property slugs, level codes, location site
  codes, and endpoint ids are display projections, semantic values, or external
  contracts. They may be edited and emitted, but never substitute for Nova-owned
  identity.
- Ordering values describe placement only. They never identify the member being
  moved or edited. A durable insertion names a logical neighbor UUID or semantic
  key from the collection, never a snapshot-relative numeric index; replay over
  a peer-edited sequence must preserve that logical relation or reject a missing
  anchor.
- Same-call construction has no second handle vocabulary. A new object that
  another item in the call references predeclares its stable UUID. Topology
  parents are declared earlier; expression references resolve against the
  complete final same-call overlay, but identity visibility never relaxes
  runtime effect order: `id-of` and any value dependent on an operation result
  must target an earlier producer in the canonical operation sequence.
  Unreferenced objects may let Nova mint their UUIDs, and every creation result
  returns those identities structurally.
- App, Project/auth, case, actor/owner, thread, run, batch, capture-attachment,
  form-entry, and submission-intent ids are opaque storage or protocol
  identities, not authorable entity addresses. A schema may require UUID bytes
  for one of those protocols independently, but that does not make it a target
  in the authoring identity vocabulary.
- The sanctioned name-backed references are identities Nova does not own:
  `(caseType, property)` pairs for the CommCare case-data contract and explicit
  CommCare/session field names. They are final domain vocabulary, not
  compatibility aliases for a hidden Nova UUID.
- A field's immutable `uuid` and local question/path `id` are two different
  facts, and what it saves to a case is held outside it. A form writes case
  data only through its case operations, and the form's own case is one of
  them; a field's "Saves to" is the view of the writes that read its answer.
  Changing a field's `id` changes the friendly form path only, and changing
  "Saves to" retargets only those writes. Neither gesture implies an app-wide
  case-property rename.
- An app-wide case-property rename is one explicit semantic operation over
  `(caseType, property)` identities. It rewrites every typed carrier and saved
  row simultaneously under a lossless partial bijection; it never infers intent
  from a field-path edit, merges values, invents a temporary name, parks a
  displaced value, or leaves a second reader/writer representation.
- Two Blueprint snapshots cannot prove that semantic intent: the same endpoint
  documents can result from either a property rename or independent writer/read
  edits with deliberately unchanged saved rows. Generic document diff therefore
  never synthesizes a property rename. Ordinary local writer, operation,
  catalog, and typed-reference edits still diff to their own granular commands
  and deliberately leave saved rows untouched. Undo, replay, and collaboration
  preserve the original explicit command; an endpoint-only diff whose complete
  before/after pair is exactly the same carrier-wide rename-shaped
  transformation refuses that ambiguous interpretation without command
  provenance. A swap or cycle can even be a Blueprint byte no-op when its
  declarations and references are symmetric while saved-row keys still move;
  a nonempty admitted rename is therefore never elided by document equality.
- A batch-exclusive semantic command is also a persistence boundary. Autosave
  may queue ordinary commands before or after it, but it never flattens them
  together: predecessors drain first, the exclusive command is admitted,
  persisted, acknowledged, and retried alone, and successors retain their
  original order behind it.
- Renaming or moving a UUID-owned entity does not rewrite a stored expression
  reference. Printers and emitters resolve its current external spelling from
  immutable identity. A relative read is derived again on every print, and a
  move whose relative read could no longer be printed is refused. An option
  value edit reprints every comparison that names the option, and an option an
  expression names cannot be removed. The explicit name-backed case-property operation above is
  deliberately different: the `(caseType, property)` pair itself is the
  identity being renamed, so that command structurally rewrites those leaves.
- The human XPath editor is a text projection over the stored expression tree.
  A person continues to type and read `#form/first_name` (or `/data/…`, `../…`,
  `current()/…`); the editor resolves it once, stores the target UUID with that
  spelling, and later prints the target's current path in it. The tree keeps no
  source trivia, so the editor and tool reads show the canonical print. It never
  asks a person to author `#form/<uuid>`.
  Reference-bearing prose is a structural editor projection: reference parts are
  inline identity-bearing atoms, while ordinary typed or pasted characters stay
  text until the author explicitly converts or inserts a reference. SA and MCP
  author wording with explicit {{reference}} insertions and expressions as text.
  Their shared authoring boundary resolves names into canonical identities
  before the mutation kernel admits the change. Read tools project identities
  back to the same authoring format. A literal
  hashtag and an object reference therefore remain distinct values through
  edit, storage, and projection.
- External-contract names may require confirmation or elevated permission, but a
  rename never silently retargets or deletes a remote resource.

### Users, personas, and workers

- A **user type** is a reusable role/default-data template in the blueprint.
- A **preview persona** is a named design/test actor with stable identity,
  location assignments, and optional user-data overrides. It references a user
  type but is not the type.
- A **deployed worker** is a target-HQ identity associated with one deployment;
  provisioning is the lifecycle action that creates or adopts it. It is created
  from a type or persona, has separate credentials and lifecycle, and is not a
  blueprint identity.
- Preview exposes explicit **Preview as me**, **Preview as persona**, and
  authoring-only hidden-content inspection. These modes must not blend.
- Preview values must be honest. Target-dependent values such as the HQ domain
  slug are absent until a deployment target supplies them; Nova does not invent
  wire values to make a condition pass.

### HQ deployment safety

- Deployment is a dependency graph, not a fixed "app first, warn later" list.
  Required prerequisites are checked before destructive or externally visible
  mutation. A required dependency failure leaves the deployment `incomplete`,
  never ordinary success with a warning.
- A durable deployment record is keyed by Nova app, Project, HQ server, and HQ
  domain. Remote-resource mappings additionally key the Nova resource UUID and
  store ownership/adoption, remote id, pushed identity, and revision. A lookup
  table's standing in a project space is the Project's: a publish reads it from
  every app of the Project that holds a live mapping for the table CommCare HQ
  has under the tag, so a second app publishes the Project's own table without
  being asked to take it over. One HQ
  app is published to by one Nova app at a time, across Projects. An app in
  recently deleted gives its HQ app up to whoever takes it. A deployment can be
  ended: its app mapping is superseded with no successor, its recorded ids and
  media paths go, and a later publish there makes a new app with derived ids.
- Nova never auto-adopts a same-named HQ resource, overwrites an unowned
  resource, or deletes a remote resource on rename. First adoption is explicit.
  Renames create/repoint or update only resources Nova demonstrably owns, and
  report any old remote resource left behind. A table or a set of places
  managed in CommCare HQ is never written in the project space that manages
  it. Manage in Nova is the one way a person hands such a table to Nova, and it
  is recorded on the table with who and when.
- Nova never writes over a change made in CommCare HQ since its last publish
  there, since it brought the app in or since it last brought changes in from
  there, without a person's word. Every such
  decision a person can answer is made in preflight, before any write, by
  comparing HQ's current read of the app, each mapped lookup table and each
  mapped place with HQ's own read after Nova's last push, the read the app
  was brought in from, or the read its last bring-in of changes recorded, and
  the file at each path the app publishes with the one Nova recorded there. One `hq_changed` refusal lists every change of every kind
  but the app's Web App setting, and a person publishes over a change only by
  naming it back with the digest of the state they were shown, so a state HQ
  has since left is asked about again. The Web App setting has one question of
  its own, `hq_web_apps_change`, asked before any write whether Nova's
  declaration or a save in CommCare HQ moved it, and answered for that publish
  alone. The one later stop is a change that reaches the app in HQ while the
  Project data is pushed: it stops that publish at `upload`, before the app's
  content is sent, and the next publish's preflight asks about it. A change of
  the Web App setting during the push stops that publish the same way.
- A bring-in of changes never rebuilds Nova's document from CommCare HQ's app:
  it applies the difference of two readings of CommCare HQ's own answers.
  Where Nova holds nothing unpublished the change comes in with nothing Nova
  holds lost; otherwise nothing is merged, and the person reads exactly what
  taking CommCare HQ's version removes before choosing one side whole.
- No publish writes a file over one a person replaced in CommCare HQ without
  that person's choice.
- The first publish over an app brought in from CommCare HQ changes only what
  `FIRST_PUBLISH_CHANGES` declares, each entry shown to the person at the
  review and again before that publish. The proof lane holds the declared set
  equal to the observed set on every HQ-authored base.
- A case change's placement (a Case Management action, an advanced menu's case
  action and its tag, or a Save to Case block path), a query repeat's placement
  and a menu's advanced kind are held from the publish that first carries them,
  or from the birth that brought the app in, because they are where CommCare HQ keeps published answers. Only a publish, a
  migration, bringing the app in or bringing in changes made in CommCare HQ
  records a hold, and only a publish, a migration or a bring-in of changes
  replaces one that can still express what it holds;
  an edit the hold cannot express moves it, as an identity edit every editor
  states before it saves, and undoing that edit puts it back where it was last
  recorded. A menu CommCare HQ holds as advanced stays advanced while it can
  be one.
- Phases are idempotent and independently retryable. Retrying a table or location
  push must not require importing a duplicate app.
- `uploaded`, `built`, `released`, and `runnable` are distinct states. Entry-point
  links require a fresh check of the released build's exact profile and suite,
  required dependencies, and unchanged publish generation. This is verification
  at copy time; HQ resolves the recipient's build when the normal public link
  opens. Never execute an endpoint as a probe: it may claim cases.
- Endpoint, search, claim, and known-case hydration URLs all derive from the
  selected HQ server. Compilation receives the authoritative target context;
  portable exports identify unresolved domain/app placeholders explicitly.

### Deliberate target gaps

- **Tile controls HQ cannot express.** Tiles per row and square cells are
  excluded from constructible state. These are not fields HQ round-trips badly —
  HQ has no model field for either, never emits the corresponding attributes, and
  can reach them only through a raw `Detail.custom_xml` escape hatch. They exist
  solely as `<detail>` attributes the client reads (`fit-across` and
  `uniform-units`, both in
  `commcare-core/.../org/commcare/xml/DetailParser.java::DetailParser.parse`),
  defaulting to one tile per row and content-sized rows. Because they are absent,
  Nova's tile renderer pins those two runtime defaults explicitly rather than
  leaving them implied.
- **A captured file reaches a case only as a link.** A write's `capture-link`
  value is the CommCare HQ address of the submitted file, and a `link` column
  makes it openable. Nova writes no case attachment, so no case property is an
  attachment slot. Inline picture presentation is not promised until the Web
  Apps HTTPS-resource path works.
- **Smart links belong to data registries, which are retiring, so they never
  ship.** No unused emission helper lands as speculative machinery.
- **SVG images never ship.** HQ types an SVG as an image and cannot store it
  (Pillow reads none), and one SVG stops a whole bulk upload, so Nova refuses
  SVG at upload for every app (`lib/media/validate.ts::SVG_REFUSAL_MESSAGE`).
- **A tile list's search misses a hidden column with no order rule.** In a list
  with a case tile, a column hidden from Results is no field of the tile's short
  detail. One that carries an order rule rides as a sort row with no stored
  column, for which CommCare appends a zero-width field the search matches; one
  with no order rule reaches the short detail not at all, so the list's search
  cannot match its value. Every surface says so where the column is hidden
  (the builder's line, the `visibleInList` tool description, the docs). A hidden calculated column, or one over
  `case_id`, cannot carry an order rule in a tile list at all
  (`CASE_TILE_HIDDEN_CALCULATED_SORT`): its rule would need a stored column,
  which HQ's Case List save gives a cell.
- **A Details tile lays out in Web Apps alone.** `caseListConfig.detailTile`
  places the Details fields in a tile Web Apps draws; Android ignores it and
  shows the Details as ordinary rows
  (`menus-and-case-lists/long-detail-custom-tile-case-detail-laid-out-as-a-tile`).
- **What the HQ round trip leaves out.** A change made in both CommCare HQ and
  Nova is never merged field by field: the review lists both and the person
  keeps one whole version (`content/docs/publishing.mdx`). A lookup table or an
  organization CommCare HQ manages stays managed there: Nova refreshes its copy
  and never writes it, and taking a table over is its own reviewed action on
  the table's page (`lib/lookup/CLAUDE.md`, `lib/organization/CLAUDE.md`). Nova
  restores no earlier whole app; the app-change log and undo are its history. A
  publish to another project space makes a new HQ app there, so a Nova app
  never takes over an HQ app it was not brought in from.
- **The offline demo sandbox is out of scope.** A `.ccz` can embed a complete
  `<user-restore>`, but Web Apps never boots it — Formplayer installs the
  resource and has no practice-login path, so restores are always live HTTP
  (`OfflineUserRestoreInstaller`). The mechanism is recorded for a future
  mobile-offline story.

---

## Architecture contracts

### Who an answer is for

- A cookie session answers a request that can change something (any method but
  GET, HEAD and OPTIONS) only from Nova's own pages: `Sec-Fetch-Site` is
  `same-origin` or `none`, or, where a browser sends none, `Origin` names the
  request's own host. One place refuses the rest, the session read every route
  handler shares (`lib/auth-utils.ts::getSessionSafe`); Server Actions compare
  Origin and Host themselves, `/api/auth/*` is Better Auth's own check, and the
  MCP route takes a bearer, never a cookie.
- An MCP scope means exactly what its consent row says, for as long as a grant
  of it stands: new authority is a new scope, never a widened sentence, and a
  standing grant or API key holds a new scope only once a person approves it.
  A tool needs the scope that covers everything its answers can carry, a
  refusal and a changed review included (`lib/mcp/scopes.ts::TOOL_SCOPES`, held
  by `lib/mcp/scopedTool.ts::registerScopedTool`).
  Reading Preview destinations and team-confirmed search settings and Web Apps record map availability takes
  `nova.preview.search.read`. Changing them takes that scope and
  `nova.preview.search.write`, including an exact retry through saved work.
  The shared MCP adapter checks the grant before opening an app or work session.
- What Nova holds about another Project (who manages an HQ app there) is
  released only on CommCare HQ's own answer, in the same request, that the
  caller's key reaches that app (`lib/commcare/hq/appsSeen.ts::HqAppsSeen`),
  never on what Nova stored about the key earlier.
- Everything one answer says about an app's deployments was true at one
  moment, for a caller authorized at that moment
  (`lib/deployment/store.ts::withDeploymentReadSnapshot`), and a conflict
  about an app is reported only to a caller re-authorized under its row.

### What the commit gate may read

**Validator findings are document-derived. Case-data-derived facts are surfaced,
never gated.** A gate that reads case rows makes the same unedited document valid
or invalid as workers open and close cases, so an export could fail for a
document that passed the gate minutes earlier. Where case data is
decision-relevant, measure it and state it where the author decides — never as a
finding.

The failure this prevents is specific: a rule keyed on rows would let a worker
closing the last non-conforming case silently *repair* an app, and creating one
silently break it. That inverts *an invalid app cannot exist* into *a valid app
can spontaneously become invalid*, which is the one thing the program's central
promise cannot survive.

A measured fact still has to be honest about what it is. Three states are
distinguishable and stay distinguishable: a measured count, a measured zero, and
**unknown** — no case data yet, or the measurement failed. Rendering unknown as
`0` fakes data, and leaving the zero state silent reintroduces the same ambiguity
from the other side, because the author cannot tell "nothing to worry about"
from "nobody checked". Copy reads as a measurement at a moment, never as a
guarantee that the number will hold.

Grouped case tiles are the shipped instance: the empty group key is a fact about
which cases carry a connection, so the validator says nothing about it and the
tile's grouping surface measures the population instead.

### Reviewed authoring and atomic construction

Chat builds begin as Project-scoped sessions with a revisioned Markdown plan.
One architect carries the request through construction; an independent peer
can improve the same plan while the architect is paused. Plan review precedes
construction, and review of the actual saved app precedes completion. Reviews
bind the source, plan revision, and app revision they examined. They support
judgment, not a claim of formal completeness.

Planning and review are read-only for app and Project data. Construction uses
the shared authoring tools in a private workspace. The first complete,
export-ready workflow creates the app atomically; later valid checkpoints use
the same canonical mutation kernel. Ordinary chat and MCP app edits use the
same private-work lifecycle without plan metadata. Builder edits remain
immediate valid canonical commits. Preview, export, deployment, and
collaboration consume only
canonical Blueprint revisions.

Every holder-owned write proves the exact live run and nonce, actor, Project,
and edit membership in its owning transaction. Before app birth the session is
the authority carrier; afterward authority follows its immutable app mapping.
A peer holding the plan pauses construction. Publication resolves current
resources under lock, requires the exact original canonical sequence, and
refuses any intervening saved change without discarding private work. There is
no implicit rebase. Explicit discard abandons the pending candidate while
preserving its work
identity and earlier saved checkpoints. The next edit creates a candidate from
the latest saved base; reads do not create one.

Project data changes are immediate, separately authorized operations with exact
request and revision receipts. Drafting cannot create tables. Reusing a table
needs no extra consent; changing existing shared data requires the user's direct
request or informed confirmation of its Project-wide effect. Similar names,
columns, or values never authorize adoption or overwrite. Organization and media
operations retain their own service boundaries.

Conversation snapshots persist only changed message envelopes and parts. All
loaders reconstruct the same ordered history in their thread-metadata SQL
snapshot. Run authority, tombstones, attachment identity and terminal marker
retirement share the existing transaction; reducing write volume cannot weaken
those boundaries.

Paused conversation input has its own durable identity. A continuation consumes
one pending input round atomically with holder renewal and transcript admission;
a nonce or a transcript containing old answers is insufficient. Stale/duplicate
answers reconcile without another model turn. Typed-message waits require new
user input. Project library reads retain their selected evidence separately from
user attachments and bind each paged requirements read to its content revision.
Conversation admission retains immutable source content independently of the
Library. Fresh turns and resumed reads reuse those revisions; a new attachment
or explicit current-Library selection adds new evidence. Only changed evidence
invalidates prior review, never reload ordering or provenance notices. MCP
reports missing preparation without starting a model call.

Completed model responses and usage are durable before tool dispatch. Recovery
replays unanswered calls by their original identity and returns exact semantic
receipts, including no-ops. Receipt replay reauthorizes the current holder and
membership. Context changes preserve conversation history without reusing
incompatible provider checkpoints. Durable logical-turn budgets and exact-once
usage accounting survive process replacement.

Completion binds the live holder, exact canonical revision, and current event;
its terminal event and usage settlement commit with the completed app. A later
failure leaves earlier checkpoints available but keeps initial construction
locked until completion. The session's recovery address resolves to the saved
app instead of creating a second copy.

See [agent authoring](agent-authoring.md) for the implemented lifecycle and
[design format cutover](design-format-cutover.md) for the one-time migration.
Old artifacts remain historical records, not executable plans or runtime
compatibility inputs.

### One Postgres system

All persistent state uses the Cloud SQL Postgres pool and the Kysely migration
owner.

Lookup definitions and rows are Project-scoped. A table records where in
CommCare HQ it came from and who manages it; an app's organization state
records the same for its places. Organization and persona data are
app-scoped unless a later approved contract says otherwise. Every table has
explicit tenancy keys, authorization, project-move behavior, indexes, migration
ownership, retention/deletion behavior, and one explicit runtime privilege
capability. PostgreSQL row-lock clauses require `UPDATE` on every locked table:
a serving query may lock only a read-write-capability table. Append-only,
insert-delete, and read-only tables remain non-row-lockable by construction,
and insert-update tables (UPDATE granted, DELETE withheld) by the source guard.
The source guard checks the complete live `app/` and `lib/` query surface for
row locks and for update/delete/insert statements — `ON CONFLICT DO UPDATE`
included, which PostgreSQL charges as UPDATE — against tables whose
capability withholds that privilege, and
the post-migration runtime-role probe executes the shared production reads that
span reduced-capability tables.

Every persisted app has one nonblank Project. `apps.project_id` is `NOT NULL`
and references the exact Better Auth Project row; Project membership is the
only app authorization axis, while `apps.owner` is creation provenance rather
than a fallback ACL. Case rows also carry a nonblank Project, and a deferred
composite foreign key requires `(cases.project_id, cases.app_id)` to name the
same `(apps.project_id, apps.id)` pair so a Project move may update the complete
tenant closure atomically but no mismatched row may commit. A schema-only
`PostgresCaseStore` may use an internal no-Project constructor state solely to
materialize schema; that mode cannot perform a tenant-bound read or write and is
not a persisted app or case shape.

Project identity is the opaque stable Better Auth `organization.id` text. No
runtime path infers its shape, treats its slug as identity, or applies a UUID
regular expression to it. The auth migration installs four exact
`ON UPDATE RESTRICT ON DELETE RESTRICT` foreign keys:
`apps.project_id`, `app_changes.from_project_id`,
`app_changes.to_project_id`, and
`app_change_fold_baselines.project_id`. The two app-change Project columns are
null for every kind except `project-move`; a move requires nonblank distinct
source and destination identities, and canonical folding proves the move chain
against the baseline and final app Project.

`media_asset_refs(project_id, app_id, asset_id)` is the exact whole-app
projection of every authored Blueprint media reference. Every Blueprint writer
replaces that complete set in its own app-locked transaction after sorted asset
`FOR SHARE` validation. Thread source content is retained separately and does
not require its Library origin to survive. Asset
deletion locks the asset `FOR UPDATE`, queries only those exact candidates, and
coherently re-walks the authored Blueprint before
deleting. There is no completion marker, full-Project fallback scan, post-commit
sync, or event-derived edge. Event attachment UUIDs are immutable audit
receipts; Project moves copy/remap live Blueprint references, while retained
conversation evidence follows thread ownership without rewriting source identities
or event receipts.

Realtime updates use committed rows plus LISTEN/NOTIFY pokes and cursor/revision
catch-up. Notifications are never the data plane.

Build, migration, and runtime identities are separate. Migration owns fixed
schema objects; the `cases` schema is isolated and runtime-owned because runtime
creates indexes concurrently, which requires table ownership rather than grants.

### New top-level blueprint collections

A vocabulary that is a genuinely new collection — not a new slot on a module,
form, or field — mints **ordinary new mutation discriminators**. There is no
honest way to ride an existing one: a user type is not a refinement of a form,
and encoding it as one puts a lie in the durable log, breaks
`mutationTargetsInvalid`, and poisons the reference index. The standing rules are:

- Optionality and empty-value omission follow the domain meaning and storage
  shape, never a pre-deploy reader. Compact empty collections may still be
  omitted, but no feature earns a second mutation or document dialect from that
  choice.
- New `blueprint_entities` kinds get an **explicit branch** in the row
  classifier. Its shape is `if module / else if form / else field`, so a kind
  that falls through is read as a field, fails `blueprintDocSchema`, and stops
  the whole app from loading rather than losing one row.
- Every editor, route, event, durable row, and reducer uses one canonical
  `mutationSchema`. There is no carrier-blind/rolling schema, origin projection,
  pre-deploy fallback body, or duplicated semantic-and-wholesale mutation.
  Fine-grained patches remain when they are the final merge unit; they do not
  travel beside a second whole-object payload for an older reducer.
- An incompatible persisted mutation or document change uses the direct
  maintenance cutover and an explicit fold horizon. Older rows remain opaque
  audit history and old clients reload; runtime code does not retain a second
  parser or reducer to make them live.
- Collections that are flat carry a **membership array beside the record**, the
  same shape every hierarchical collection uses: the array is the sequence, and
  record holds the entities. A record and its array cannot silently disagree
  because the assembler throws on exactly that mismatch
  (`lib/db/blueprintRows.ts::assembleBlueprint`), which is the guard
  `moduleOrder` and `formOrder` have always relied on.

  Sequence is **never** a value stored on the entity. Nothing in `lib/doc` mints,
  compares, or repairs an ordering key: a position computed on the client is a
  pure function of the sequence that client can see, so two people inserting at
  the same place from the same starting document compute the *same* position —
  and no position exists between two equal ones, which silently strands every
  later insertion between them. Position belongs to the collection, not to the
  member.

### Exact external-reference governance

Lookup table/column and location references participate in exact, transactional
reference-edge maintenance. A best-effort scan cannot authorize a destructive
schema change, because it races a concurrent app commit.

The authoritative app commit rebuilds the fresh blueprint and validates it with
fresh Project-scoped external context inside the consistency protocol. Optimistic
client validation may use a revisioned snapshot for fast feedback, but the server
result wins. Missing and foreign-Project resources are indistinguishable and fail
closed for newly introduced references — a differing message would confirm that a
resource exists in a Project the caller cannot see.

Two lock prefixes share one global order. App commits, Project moves, and
reference-edge writes take the app row, then lookup tables in canonical UUID
order, then thread rows. Browser Project-data writes and accepted-design
materialization have no app dependency: their prefix is Project state, then
target tables in canonical UUID order, then the exact edges
(`lib/lookup/schemaGovernance.ts::applyLookupSchemaGovernanceInTransaction`).
App-bound SA/MCP lookup writes first take their exact app row `FOR SHARE`, prove
the unchanged app-to-Project relation, current membership, and, for chat, exact
run holder, then enter that same Project-state/table/edge prefix. No lookup path
may hold Project or table state and later request an app lock. Because every
app-dependent path is app-first and every app-independent path remains
Project-first with no reverse edge, a table deletion racing an app commit
serializes rather than deadlocking.

Accepted-design Project-data materialization takes the Project state and every
target table in canonical UUID order, then installs its temporary design
protection edges. Destructive governance consults both canonical app edges and
those temporary edges. Sequence-one app genesis swaps protection for canonical
edges atomically; supersede and pre-app discard release only the temporary edge.
No interval leaves an accepted lookup dependency unprotected.

### Case operations and submissions

- Record-operation expressions for one Preview submission evaluate against one
  pre-effect transaction snapshot. Form-answer bindings retain the submitted
  entry's values; this does not rerun question defaults or form validation against
  current records. Effects then apply atomically in declared order. Native
  expressions can retain the record view initialized with an open form, even
  after another form updates the same local store. This is not the server
  snapshot or compare-and-set against current records at submission.
- Shared operation writes and scoped form/operation reads return non-gating
  semantic feedback derived from the stored expression tree: target identity and scope,
  condition/value property reads, writes and matching read/write identities.
  Same case type is not same record. Unknown runtime addresses remain possible
  aliases; a read inside a record query is a read of any record of its type,
  and the remaining unresolved dependencies are reported explicitly.
- Repeated creates have iteration-correlated outputs. A singular operation
  reference cannot escape its repeat or ambiguously name multiple created cases.
- Runtime-resolved targets are tenant-bound and must match the declared case
  type. Client-submitted descriptors are parsed as data, never trusted authority.
- Retype is a real schema transition. It succeeds only when the current
  conversion/parking/data-review model can complete atomically; otherwise the
  operation rejects without partial writes.
- The preview store exposes one atomic submission envelope holding the form's
  case operations in their array order, its own case's change first. It is not
  a mutually exclusive fifth submission variant.

### Locations and restore scope

Organization structure lives partly in the blueprint and partly in app-scoped
rows, so mutations and row writes share the app-row lock discipline. An app
brought in from CommCare HQ whose logic reads places holds them as a copy that
project space manages: every place write but the refresh is refused, a publish
to that project space sends no place, and a publish to any other creates them
from the copy. Levels and place information stay document entities and stay
editable; level settings no CommCare HQ API returns take Nova's defaults and are
said so in Organization. Removing or
retyping a level, archiving a referenced location, moving an app between
Projects, and adding a reverse-hop expression must account for current rows and
references atomically.

Location custom fields use one app-wide catalog with optional applicable-level
UUIDs. Level codes and site codes are create-once external identities; display
names may change independently.

Restore scope has an authoritative Postgres revision. Client invalidation reuses
the existing case-data invalidation channel; session-local Cloud Run memory is
never the source of truth. Start with the measured CTE inline and materialize
only when measurements justify the storage and invalidation cost.

---

## UX and information architecture

### Design-system authority

Nova generally follows **Google Material 3** for foundations, design tokens,
adaptive layout, interaction states, accessibility, content hierarchy, and
motion. **Apple HIG** supplies platform polish where it improves focus,
keyboard/pointer behavior, touch ergonomics, and motion without contradicting
Material 3, web semantics, or Nova's established visual language.

Precedence for implementation:

1. accessibility, semantic HTML, and valid interaction behavior;
2. the explicit product and UX contract in this document and the active unit;
3. Nova's existing semantic tokens, components, and `components/CLAUDE.md`
   conventions;
4. Material 3 guidance;
5. Apple HIG polish.

This does not mean copying Google's component catalog or Android UI. It means
using the underlying system deliberately: token-driven color/type/shape/spacing;
clear hierarchy and containment; consistent enabled/hover/focus/pressed/dragged
states; adaptive rather than merely scaled layouts; and motion that explains
state or spatial relationship.

### Baseline UI review

- semantic landmarks and sequential headings, logical DOM/focus order, visible
  keyboard focus, focus entry/return for dialogs and route changes, and labels
  that describe purpose rather than icon appearance;
- at least 48 × 48 CSS-pixel touch targets where the mobile layout permits and
  never below a 44 × 44 pointer target, normally separated by at least 8 px;
- text and graphic contrast, text resizing without clipping, RTL-safe ordering,
  and no state conveyed by color alone;
- explicit compact, medium, expanded, large, and extra-large behavior. Material's
  600/840/1200/1600 width boundaries are the review grid; a unit may retain
  Nova's existing breakpoint tokens when it documents equivalent behavior;
- one pane at compact widths, deliberate list-detail or supporting-pane reflow
  where added space improves the task, and more information rather than merely
  larger controls at wide widths;
- complete loading, empty, disabled, stale, conflict, selection, hover, focus,
  pressed, and dragged states using existing semantic tokens; and
- restrained, coherent motion with reduced-motion behavior. Utility transitions
  stay quick; exits are faster than entrances; large expressive transitions are
  exceptional rather than builder-wide decoration.

### Workspace structure

The structure tree represents the runnable app: modules, case-list surfaces,
forms, and eventually their nested structure. Project and app administration does
not masquerade as a child of that tree.

- **Project data** is a URL-owned workspace for Project-shared lookup tables. It
  is reachable from expanded and collapsed desktop navigation and the mobile path
  menu, and it always states that changes affect every referencing app.
  A search covers the complete table. Row pages, retained drafts and conflict
  decisions bind stable IDs to the table revision. Large rows open by individual
  values. Text file uploads and partial replacements verify the original
  UTF-8 bytes and revision before committing. A connected editor can inspect
  protected source inventory. Worker preview uses the worker’s own projection.
- **App setup** is a URL-owned workspace with Users and personas, Organization,
  Languages, Automations, and Publishing sections.
- Configuration workspaces own breadcrumbs, deep links, route recovery, viewer
  mode, focus restoration, mobile layout, and global Preview behavior.
- Destructive or dependency-affecting edits explain consequences before commit.
  Recoverable data edits use inverse-action undo or archive where practical;
  implementation boundaries do not become permanent "No undo" boilerplate.
- Drag/resize/reorder interactions have keyboard and numeric alternatives, stable
  focus, meaningful disabled-drop explanations, and adequate touch targets.
- Empty, loading, stale, conflict, and permission states are acceptance criteria,
  not polish deferred beyond the feature PR.
- Automations do not pretend to execute inside Preview. The UI explains cadence
  and may show a safe read-only "currently matches N cases" evaluation.

An app's required Android apps are ordered installation requirements. App
settings and the shared editing tool use their product names. The simulated
phone's installed apps belong to the device. Android checks before its Start
button opens a menu. Web Apps ignores the setting. Publishing a selection
requires the target's App Dependencies confirmation. An older publish that
never owned these requirements cannot clear a different existing selection
without a fresh, digest-bound review of that destination.
