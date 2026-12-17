# Testing Nova

A test earns its cost by catching a plausible defect. Name the behavior and the
failure it prevents before writing it. Existing tests are examples to evaluate,
not templates to copy blindly.

## Design the evidence before the test

Start from the production contract and a plausible failure, not from an existing
test file. Decide which observation would distinguish correct behavior from that
failure, then choose the smallest boundary that can provide it. A passing mock,
a title that matches its assertions, and a coverage percentage do not establish
that the chosen boundary proves anything useful.

Apply that reasoning to every testing method. Database isolation needs competing
transactions and committed rows in Postgres; emitted wire needs independent
consumers or format oracles; service integration needs the real adapter reading
a controlled external response; state transitions need actual production state
logic; browser interaction needs the application running in a browser. A test
must not supply the implementation's answer through its own fixture or mock.

Reconsider the surrounding test design as well: repeated scenarios, shared
fixtures, setup cost, dependency substitution, missing failure paths, and cleanup.
Remove an entire suite when it has no independent purpose. Replace a helper or
library when it forces misleading tests. Extract production state logic when
rendering a component is currently the only way to exercise a domain rule; do not
build a separate test-only imitation of that logic. Retaining fewer, decisive
tests is preferable to preserving the shape or count of the previous suite.

## Choose the boundary

- Pure domain rules, reducers, parsers, and state transitions: call the real
  function with representative valid, invalid, and boundary inputs.
- SQL semantics, tenancy, transactions, locks, constraints, migrations: use real
  Postgres. Mocking the query builder cannot prove these contracts.
- User interactions, focus, layout, browser APIs, and hydration: use Playwright
  against the production build. Test component logic through its production state model.
- Build and deployment configuration: parse its format and inspect the execution
  graph or artifact declarations. Execute authored scripts with controlled
  external executables to prove arguments, failure stops, and cleanup; source
  substring checks cannot establish those behaviors.
- External services: replace the network boundary with a controlled response;
  retain the real code that interprets it. Never spend on model calls by default.
- What CommCare HQ and CommCare Core do with Nova's exports: the proof lane
  (`npm run proof`, `proof/README.md`), where HQ's and Core's own code, at the
  commits `proof/pins.json` names, read a reproducible corpus of admitted
  documents. Each check reports every difference it finds and holds it to the
  known-defect register, so a new failure and a fixed defect left listed both
  fail; a native proof under `proof/native/` stays only for what those checks
  cannot say.

Keep a React test only when React owns the behavior under examination: effect
cleanup, a context registration, a committed subscription or an error boundary.
Mount the smallest real adapter and observe that lifetime directly. Clicking a
fake button, inspecting text or asserting a callback does not prove browser
behavior. Domain commands obtained from a hook belong in a production function
that both the hook and its direct tests call. Native browser tests cover the
remaining input, focus, layout and component wiring.

Vitest and the esbuild-built Playwright component peers run the `react` and
`react-dom` installed from `package.json`. The served app does not: Next's App
Router aliases both to the React build it vendors under
`node_modules/next/dist/compiled`, so the browser's React changes with `next`,
not with the `react` dependency. Scheduling behavior can differ between the two,
so a test must not assert how concurrent transitions interleave; a claim about
what production React does is settled by reading the vendored build.

Deployment store tests use real auth migrations and concurrent Postgres sessions.
A database lock observer establishes that writes are waiting before releasing
or committing the competing transaction. Concurrent-call tests using a
single-connection pool only establish application queueing. Push identity tests
freeze only `Date`, keeping I/O native, and publish twice with identical time,
source revision, and remote id. Migration tests start from the actual previous
migration prefix; runtime privilege tests execute the trigger after convergence.

Browser error assertions include document teardown. `attachErrorGuard` is
awaited before navigation, and its final assertion runs after page close but
before context close. Chromium can deliver a teardown beacon without emitting
Playwright page/context requests, console events, or CDP network events. A
forwarding observer of the native beacon/fetch transports records report
attempts synchronously under a private per-page localStorage key. It preserves
native request delivery; the guard reads that evidence from the context after
the document is gone. `error-guard.spec.ts` uses a real local HTTP receiver for
both transports, reload and close, and proves same-origin scope and page
isolation. An active-document routed beacon alone cannot prove this boundary.

A browser test waits for the condition the product itself gates on, never for
what happens to be drawn. A control can be visible, enabled and focused while
the product still refuses the gesture (the builder refuses every edit until the
Project's data-table catalog has loaded), and a test that acts on the drawn
state passes on a quick machine and fails on a loaded runner. Name the gate,
wait on its own signal, and prove the wait by slowing that dependency: a test
that still acts too early then fails every run. The smoke suite's page loads
follow this through `e2e/lib/pageLoads.ts` (see `e2e/CLAUDE.md`).

Reconciler protocol tests run in Node with schema-admitted inputs and explicit
browser effects. Their controlled EventSource owns only protocol callbacks;
it does not claim to exercise a browser connection. Cancellation tests keep
native Node fetch and a real loopback HTTP peer, interrupt headers and partial
bodies, preserve actual queued edits, restart before/after rejection, and verify
fresh authorization precedes the replacement stream. Browser acceptance covers
the React/document lifecycle binding.

Place draft tests use `createPlaceDraft` with the real organization client
queue. Deferred action receipts preserve feasible write order; they never make
a second write finish before the first queued write. Browser acceptance holds
an actual committed response and continues typing, then verifies the new draft
survives. Next's Server Action queue also serializes organization reads behind
a pending action, so an invented read-before-receipt sequence is not evidence
for that browser flow. Page projection tests inspect the selected identities;
they do not claim to mount React rows.

The organization client tests call the production state owner directly and
control only typed Server Action replies and the Blueprint save barrier. They
prove its queue, revision handoff, stale-read handling, and view lifetime. They
do not claim those replies would pass server validation. The production-build
organization journey exercises the React/action/database wiring; transaction
admission and races belong in the Postgres suites.

For native Node `fetch`, the controlled peer must cover the dispatch path that
Node actually uses. `__tests__/helpers/httpPeer.ts` supplies an Undici Agent factory
that resolves every connection key to a mock transport. Its regression test
proves both interception and refusal of unmatched destinations without DNS.
Assert consumed replies and request history, since a production client may
catch an unexpected request failure and turn it into a normal refusal result.

For XML wire structure, validate syntax before reading a parsed tree, then
assert the relationships the consumer follows: control to answer bind, label to
translation, and archive entry to emitted form. Expected wire types come from
upstream consumer contracts, not Nova's emitter tables. `questionWire.test.ts`
checks HQ source and unpacked CCZ; `xformDefinitionScope.test.ts` distinguishes
form markup from answer data and pairs each refusal with an accepted form.
These structural checks do not claim to execute CommCare itself.

For transformations performed by an external compiler, exercise that compiler
against actual exported artifacts when its behavior matters. The read-only proof
in `proof/native/` caught HQ accepting an extension relationship and then
silently compiling it as a child. It checks the corrected import/build and
navigation paths using native HQ classes with all socket connections refused.
The accompanying export tests run in ordinary CI; the native proof runs in the
proof lane (`npm run proof -- proof/native`). It also reads
accepted worker-write exports through native HQ case, datum and assertion
builders. Fixture hashes and optional source searches in developer checkouts
are not substitutes for running a consumer against Nova output. Every
producer document Nova's publish admits is also a corpus document (the two
nested-menu scenarios HQ refuses are not, `proof/corpus/producers.ts`),
which the lane's checks (`proof/checks`) publish, build whole in HQ and
admit in Core, so a native
proof stays only for what those checks cannot say (`proof/README.md`,
"Native proofs"): authored values read back with chosen inputs, whole
elements compared across the two export paths, HQ code no check runs, and
inputs that are not documents.

Runtime claims need runtime execution. The capture proof in
`proof/native/core/` opens actual CCZ and HQ-regenerated forms in the
pinned CommCare Core checkout, traverses native form-entry events, enters
answers, changes relevance and clears one repeat member. It inspects both XPath
results and serialized submission XML. This exposed editor-shadow parsing,
hidden URL overwrites, capture preloads and missing parent IDs that structural
checks had accepted. No remote submission or attachment upload runs.

The case-operation proof also reads native `CaseInstanceTreeElement` data and
applies finalized submissions through Core's `CaseXmlParser` to indexed
in-memory storage. It checks stored records, repeat correlation, snapshot reads,
conditional dependencies, link rejection and scalar/identity bounds. A disabled
link guard makes the negative control fail by accepting a missing target.
Its recorded-clock matrix controls only `now()` through Core's function-handler
seam and runs Nova's emitted form on both export paths. Native typed clock
capture and typed-question formatting produce plain text with the writer's
date, clock and uppercase `%Z` offset; independent `java.time` expectations
cover calendar and daylight-saving boundaries across writer and reader zones.
Plain and Markdown prompts display that captured text unchanged. This proves
capture-as-recorded display, not viewer-local conversion of stored datetime
strings.
Evaluating an emitted XPath with Nova's own evaluator does not establish device
parity. Native in-memory application is also not a transaction rollback test;
Postgres atomicity and HQ server processing require their own evidence.

Standalone report retention uses HQ's actual SQL processor and attachment
writer in a fresh database with real commits. Read a new domain-scoped
`XFormInstance`, reparse its stored XML, and feed that document to HQ's
`TableConfiguration` and workbook writer. The parser's unsaved object and
cached answers cannot prove retention. Two visits retain separate answers
and create zero cases; rollback units still refuse commit callbacks. This
boundary proves storage and export rows from known form ids. Indexed form
discovery and report-view/export permissions need separate evidence.

Case-write admission tests start with a fully accepted document and prove that
a refusal reaches no persistence host. The shared tool body is tested once;
invoking it twice behind different stubs does not establish SA/MCP transport
parity. Accepted results feed the real preview engine and export paths, with
query iterations, cousin repeats, scalar routing and actual gated identity
edits. Persistence and transport contracts remain separate tests.

Generated corpora must pass the actual strict schema as well as semantic
validation; TypeScript casts and a domain-rule pass cannot establish schema
validity. Construct admissible values at the generator, without filtering or
parse-and-strip repairs. Share expensive compilation when multiple properties
consume the same samples. Keep coverage thresholds in the test that gathers
them and enable counterexample shrinking. The two compiler corpora share one
expansion/archive per sample, then check all wire surfaces, form identity joins,
and the complete bundled media bytes. Finite samples establish regressions,
not exhaustive validity or native consumer acceptance.

Source inspection is appropriate only when source structure is the rule being
enforced, such as a forbidden dependency across an architectural boundary. It
cannot establish runtime admission, persistence, rejection, or restoration. Use
compiler checks for assignability contracts and execute the actual owner for
behavior. A copied call-site inventory is review documentation, not a test.
The frozen migration import policy parses static module specifiers, including
relative imports; it does not claim to resolve computed runtime loaders. Its
parser owns one isolated compiler session and does not load the application
type graph. `.test-d.ts` contracts are checked by `npm run typecheck`, not counted
as Vitest execution evidence.

Do not pin incidental strings, source formatting, CSS class lists, or mock call
sequences unless that exact value or order is the external contract. A test that
restates its fixture, snapshots an implementation, or mocks away the behavior
should be removed or rewritten. Do not duplicate a full workflow for each minor
input variation when a focused test can prove the varying rule.

A transport test must retain the real request and response adapter. Test
disconnects and partial responses at a local HTTP server when exception classes
or streaming behavior matter; replacing the entire request helper hides those
failures. Native-language suites belong in that language's test runner, with
positive discovery and a bounded process lifetime when invoked from Vitest.

MCP handler tests use a real SDK client and server over the linked transport
(`lib/mcp/__tests__/client.ts`). A captured registration callback bypasses input
validation, request context, notifications, and response projection. Put stored
app authorization and continuation reauthorization in Postgres tests. Keep
pagination byte limits, Unicode boundaries, and malformed cursors in pure tests;
compare complete reconstructed results through the same consumer checks.

A shared tool's body and what a client reads from it are two contracts. A tool
body returns canonical values; the authoring boundary prints them. Calling
`tool.execute` (the workspace harness's `runTool`) proves the body and never
runs that boundary, so an assertion about what a client may send or will read
belongs on `makeAuthoringHarness` (`lib/agent/__tests__/authoringHarness.ts`),
which runs production's one call body. Asserting an authored value on a tool
body's raw result restates the bug it should catch. Read coverage follows the
app, not the tool: `readContract.test.ts` sweeps every registered read over an
app that uses the features authors reach for, and `readTotality.fuzz.test.ts`
reads generated admitted apps. A new read tool or a new stored value that a
read must print extends those, not a test of its own tool in isolation.

A published input schema is wire, and its consumers are not Nova. Clients hand
each schema to a model provider, which checks it with its own JSON Schema and
regex engines and turns the client away before its first tool call when either
refuses. Ajv shares JavaScript's regex engine, so it agrees with Nova about
every pattern and cannot stand in for that reader. `servedSchemas.test.ts` lists
every tool through the real client and hands each schema, as delivered, to a
validator for its declared dialect and each `pattern` to the Rust regex engine
(`rregex`). JavaScript's `v` mode is not a substitute: it refuses patterns
providers accept. Coverage follows the served list, so a new tool or a new
pattern, including one Zod generates, needs no test of its own.

For emitted policy languages, evaluate the actual output with an independent
language implementation. `captureCondition.test.ts` uses CEL and checks its
Google IAM-specific `extract` extension against Google's published examples.
A hand-written predicate beside an emitter does not prove the emitted policy.
Role-admission tests must query real PostgreSQL catalogs: fabricated booleans
can exercise a refusal rule while hiding a broken membership query.
For asset placement and process supervision, use temporary files and actual
children. Signal tests run in an isolated process group with bounded cleanup;
they must join children and prove parent listeners are removed. For lazy
dependencies, inspect a real bundler's static and dynamic output graph instead
of searching import text.

Organization editor state tests use the real ownership rules and complete
assignment proposals. A fake verdict keyed to a fixture name only proves that
the component displays its own mock. Test incomplete reads, peer replacements,
permission changes and page selection in the production state model; use the
actual browser workflow for focus, picker interaction and persisted reload.

A rejection test must begin with an otherwise admissible input. Prove the valid
case succeeds before introducing the fault, or pair it with an accepted case
that uses the same fixture. Matching a generic error cannot establish why the
operation was rejected. Seed nonempty data before testing deletion or clearing;
asserting that an already empty table remains empty proves nothing.

## Local test projects

Ordinary `*.test.ts` / `*.test.tsx` files run in the `unit` project, including
component tests and integrations whose external boundaries are mocked. Tests
that actually read or write Postgres use `*.postgres.test.ts` (or `.tsx`) and
run in the `postgres` project. Only that project boots Docker and migrates the
database. Both projects share the existing worker pool and file isolation.

`npm test -- path/to/file.test.ts` selects the appropriate project automatically.
`npm test -- --project=unit` runs without Docker. `npm test -- --project=postgres`
selects the database suite. CI runs both projects. A misplaced database fixture
fails before connecting rather than falling back to local database credentials.

Worker-record lifecycle tests begin with canonical app creation and real
guarded persona/catalog edits. Installing the expected schema directly in a
fixture hides omissions at genesis and writes that run before schema changes.
Assert persisted rows, schema sequences and physical row versions; inject a
Postgres failure at schema admission to verify app birth rolls back.

Authorization tests that cross app and Project storage use
`setupAppStateTestDb(prefix, { authSchema: "migrated" })`. It prepares the actual
Better Auth and Nova auth-app migrations once, clones them per test, and seeds
users, Projects and memberships that satisfy their constraints. App-state
fixtures redirect the case-store connection to the same isolated database, so
production store factories and their authorization callbacks remain active. Its auth
migration imports are lazy, so suites using only app-state storage do not load
the auth migration graph.

Separate tests by their dependencies. A file-wide database hook makes even a
pure formatting assertion pay for a database. Keep pure projections, mocked
boundary contracts, and real database acceptance in sibling files. The
`caseDataBindingClient`, `caseDataBindingActions`, and
`caseDataBinding.postgres` suites illustrate those three boundaries.

Do not test a convenience fixture as though it were production behavior. Call
the real function with independently chosen inputs and a counterexample that
would distinguish the intended behavior from a plausible wrong implementation.
For example, submission authority tests give the client and committed form
conflicting destinations, then verify which one production code honors.

A test document is the kind of document production holds. `buildDoc`
(`lib/__tests__/docHelpers.ts`) returns a `BlueprintDoc`, frozen all the way
down, so what is derived from it is remembered as production remembers it, and
a write to it throws. Its `configure` callback writes the document while it is
still a `BlueprintDocShape`, before it is settled. State a variant with
`editDoc`, which hands its callback a draft and returns a new settled document;
ask a function that wants a `BlueprintDoc` about the result, not the draft. A
document assembled by hand is settled with `settledCopyOf`
(`lib/domain/settled.ts`), never cast: the compiler refuses a literal, a
spread, a clone or a draft where a `BlueprintDoc` is wanted, and the lint
rules in `lib/lint` refuse a cast to one and an Immer with freezing turned
off, in tests as in production. A test whose subject is a document that can
still be written makes one on purpose, types it `BlueprintDocShape`, and says
so. A copy of a fixture made only to write to it hands production a kind of
document it never holds.

The table of answers (`lib/domain/answers.ts`) still checks at run time that
every subject it is handed is settled before it keeps an answer, because a value can get past the compiler: a client
payload nobody hydrated, or one that came through `any`. A test of that check
builds its subject, an open copy, a draft or a root frozen around open parts,
with `mistypedAsSettled` (`lib/__tests__/mistypedAsSettled.ts`), the one
helper the cast rule exempts. It is for that test and nothing else.

## Own asynchronous work

Every operation started by a test must finish or be cancelled and joined before
teardown ends. Register teardown when acquiring the resource, so a failing
assertion cannot skip cleanup. Await asynchronous assertions and interactions.
`void promise` suppresses lint; it does not provide ownership.

For background streams, test both completion and cancellation. Hold the running
promise, abort in `finally`, and await it; release readers, listeners, and timers
in the owning implementation. For database clients, release checked-out clients
before destroying the pool. Never use force-exit or catch-and-ignore to make a
run appear finished. An intentionally rejected promise needs an explicit awaited
rejection assertion.

Use fake time for debounce, lease expiry, retry, or heartbeat behavior. Advance
only the interval under test, stop/unmount the owner, verify no further work is
scheduled when cancellation is the behavior, and restore real time in teardown.
Do not sleep to wait for behavior: await the specific promise, observable state,
or UI condition. RTL interactions must commit inside `act`; use `findBy*` or
`waitFor` for asynchronous UI. The shared setup fails escaped React updates.

Biome's floating/misused-promise rules and Vitest's unhandled-error failures run
in the ordinary checks. Vitest also fails a test that leaves a `.resolves` or
`.rejects` assertion unawaited. They are guardrails, not a proof that arbitrary async
work cannot leak; resource-owning code needs explicit lifecycle assertions.
There is no duplicate async-hooks test run.

Native provider tests retain the real SDK and use an owned loopback HTTP peer.
Some SDK stream implementations leave unreachable pending promise allocations
after their sockets, readers and result work have settled. Record those
async-hooks diagnostics honestly; an exit code of zero does not make the run
leak-clean. Do not replace the SDK with a mock, exclude its dependencies, or
isolate the test in a child merely to hide allocations. Verify completion,
transport failure and cancellation through observable resource ownership.

## Database fixtures

Use `sql/__tests__/setup.ts` for SQL that fits a rollback transaction. Code that
opens its own transactions uses `setupPerTestDatabase({ databaseNamePrefix,
schema: "migrated" })` or `setupAppStateTestDb()`. Each test gets a separate
database cloned from a closed, immutable template built by the real migrations
once per run. Do not replay the whole migration history in behavior-test hooks.

Migration tests omit `schema` to clone an extensions-only database, then execute
the migrations they are testing. Templates are never test targets. The shared
base templates contain no application fixture rows. This preserves real commits and test isolation
without repeatedly installing PostGIS. Do not replace transaction tests with
nested transactions or shared mutable tables to gain speed. Tests using the
module-scoped database handle must stay sequential within their file.

The default fixture pool has one connection. A contention test must open a
separate client for each competing transaction and an observer when needed.
Prove blocking with `pg_blocking_pids` or an equivalent database signal; two
operations queued for one pool connection do not exercise database concurrency.
Close those clients in `finally` after releasing and joining the operations.

For expensive shared preconditions, `prepareTemplate(db, pool)` runs once per
suite and closes that database to connections. It can build a historical migration
prefix or seed the apps and schemas needed by a submission suite. Each test
receives its own clone; the behavior under test still executes in the test body. Do not
move the behavior being asserted into template preparation or share a writable
database across tests. `preparedTemplate.postgres.test.ts` verifies committed
write isolation and cleanup, including the prepared template.

## Performance and verification

Start with the latest CI job timings and the `test-timings-*` artifacts. The
report includes file import/setup costs as well as test and hook execution.
Reproduce the slow files locally before running a broad graph. Run one broad
suite at a time on a 16 GB machine, including across agents/worktrees.

Use `npm test -- path/to/test.ts` for focused work and `npm run test:changed` for
an import-graph check. Vitest keeps transformed modules on disk under
`node_modules/.vitest-cache`, keyed by file content and this configuration, so a
repeated focused run skips most of the transform cost; `npx vitest --clearCache`
empties it. To look for an intermittent failure, rerun the same selection with
`--repeats=<n>` rather than looping a shell command. Configuration, dependency, and shared database-preparation/migration changes
force a full changed run: those dependencies sit outside the test imports.
Vitest exposes that trigger only at the root, so use explicit file selection
for the first local check. CI runs all tests, independent of changed-file selection. Preserve file
isolation and unhandled-error reporting; increasing timeouts, adding retries,
skipping tests, or reducing assertions is not a performance fix.

The CI wall-time target is five minutes from workflow start to completion,
including setup and fan-in jobs. Compare actual hosted runs; local timings and
runner CPU totals do not establish that target. Smoke has two explicit lanes:
component peers in real Chromium without an app server/database, and app journeys
against the production server with one database per job. Each authenticated test,
repeat and retry owns separate accounts, sessions, Projects and mutable data.
Case-schema lifecycle tests retain stale-version, retirement, reactivation and
atomic data-migration evidence. Physical indexes are fixed infrastructure; a
property or app count increase must not grow the physical index set.
Managed local browser contexts also own a distinct client network identity through
the production proxy contract; the real auth limiter remains enabled.
The public Playwright reporter supplies exact attempt identities; the ordinary
JSON report supplies native CLI selectors for cost-balanced lane partitions.
Every selected list is rediscovered and verified before seeding.
`config/smoke-execution.json` controls job/worker defaults; the CI workflow's manual
inputs compare four/six jobs with one/two workers. Job allocation is proportional
to measured lane costs, with at least one job per lane. Flaky browser results fail
CI even when a diagnostic retry passes. Choose defaults using three hosted runs
per candidate and five consecutive complete green runs at the chosen setting;
include setup, fan-in, runner time and resource observations in the comparison.

The September 2026 hosted comparison selected six jobs with two workers per job.
All twelve comparison runs passed every smoke test on its first attempt. Six jobs
had complete-workflow medians of 4m58s with one worker and 4m59s with two; within
the five-second tie window, two workers used fewer runner-minutes (51.29 per run
versus 52.69). Four jobs exceeded the five-minute median target at either worker
count. These are hosted observations, including setup and aggregate checks;
future workload changes need fresh measurements. Detailed timings and resource
observations remain in the CI artifacts and shipping PR.

The proof lane's pull request half has no cap on its time: it runs every
group its change leaves out of the evidence store, and its planner chooses
only how many shards run them (`python3 -m proof.lane.plan fit`: about six
minutes where nothing the lane reads changed, about fourteen with every group
observed afresh, as modelled). It runs without the readers
(`PROOF_READERS=0`: HQ, Core and HQ's editors over every document, nothing
handed to Formplayer, the Web Apps client, CommCare Android or Connect), its
shards running blocks of groups packed from each profile's measured costs
(`proof/timings.json`) on four-vCPU amd64 runners. Each scheduled night runs the lane
with every reader over what changed since main's last store snapshot, each
week runs it whole and fresh (the run that proves the store's keys), a
document too heavy for one worker observed in pieces, each opening an issue
when it fails; someone who wants to see a reader's verdict before merging
can start a run by hand over the documents the change touches
(`proof/README.md`, "The lane in CI", "Timings and what the lane is expected
to take", "Documents observed in pieces" and "Seeing a reader's verdict
before a merge"). It is the one place a result is
read rather than recomputed: an observation is reused only under a key that
names every input it read (and the profile it ran in), a sample of documents
is observed afresh and held to the store on every pull request, and the whole
lane is recomputed weekly in both profiles; every judgment, fresh or stored,
is held to the register on every run (`proof/README.md`, "The evidence store
and its audits"). Measure a harness change by the CPU-seconds it costs per
document and per job, not by wall time on a larger machine.

The checked-in `e2e/smoke-timings.json` only estimates placement: it cannot
select tests. New or renamed tests get a five-second estimate. Refresh timings
from passing first attempts in each uploaded browser report's `timings.json`,
retaining earlier measurements for tests that did not pass on their first attempt.
Never turn the timing file into a fixed discovery list.

CodeQL is a separate workflow with its own timing. Its official action declines
incremental analysis when GitHub's compare response reaches its 300-file cap.
The broad test-audit PR therefore receives a full scan. Report that cost
separately from the testing workflow; do not claim the five-minute target for
all checks or reduce security coverage to make the timing look better.

CI installs only the headless shell used by its smoke projects. Full Chromium
is required for local headed/profiling workflows, but downloading it for a
headless CI job adds setup time without exercising another browser.

Media lifecycle tests drive production state models with native File, Response,
and stream objects, replacing only fetch. Native upload progress and setup
failure cleanup run in Chromium against a temporary HTTP server. The Files
journeys use the actual production UI and controlled media endpoints; live role
changes update the isolated smoke database and restore membership in `finally`.
Retain actual media element handles across access changes to verify sources and
playback were retired. A disappearing role locator alone cannot prove closure:
a parent dialog becomes hidden to role queries while its child confirmation is
open. Wait for the topmost dialog to be removed.

The migrated app-state fixture can exercise the production schema-service
factories through its isolated local database URL. That fixture owns both its
explicit pool and any application singleton pool opened through the URL; it
closes both before dropping the database. Database contention probes use a
separate controller connection, observe `pg_blocking_pids`, and release the
lock and drain the operation in `finally`. Observing through a blocked
single-connection application pool would deadlock the test itself.

Project management is tested through real MCP SDK requests and the migrated auth
tables in `lib/mcp/__tests__/projects.postgres.test.ts`. Invitation acceptance
uses Better Auth with Nova's actual organization configuration. Native database
triggers prove creation rollback and write-free repeated role assignments;
concurrent membership DML proves authorization is read after acquiring the gate.

MCP export tests use the real SDK, persisted apps, Project data and deployment
records, and the actual export boundary and compilers. They open the returned
ZIPs, decode workbook cells, and inspect XML and media bytes. A mocked compiler
returning an arbitrary buffer cannot prove a usable download. Replace only the
external object store; keep metadata selection and Project authorization real.

Commit-response loss uses a transparent local PostgreSQL protocol peer. It
forwards real traffic and drops the server's COMMIT acknowledgement after an
actual INSERT transaction commits. Recovery therefore encounters real durable
rows and a real driver disconnection, without replacing SQL or transaction
methods. The peer, connections, requests and optional post-commit action are
owned and drained. A transaction-held contention observer calls
`pg_stat_clear_snapshot()` before each `pg_stat_activity` read so it can see a
newly connected waiter; it also fails immediately if the operation finishes
without reaching the expected lock.

## Publishing across boundaries

MCP publishing uses the actual SDK, migrated Postgres, export validation and
compilers, with only KMS/object storage and the remote HTTP peer controlled.
Inspect the peer's actual multipart bytes with the platform parser, then read
the workbook or ZIP using its consumer. Observe persisted ownership and phase
records at the point the next remote write arrives. A called-spy assertion
cannot establish those ordering or recovery properties.

Malformed inventory and upload replies must exercise the real decoders. A
malformed inventory cannot authorize replacement, and an unknown upload verdict
cannot establish that nothing landed. Native table locks prove that upload
responses wait for event persistence. Fake SDK handler capture is removed;
registration, input validation, progress and results use linked SDK transports.

Organization publishing follows the same actual-boundary method: create places
through the production store, send their real JSON payloads to the controlled
peer, and inspect ownership before app import. Cover a tree that crosses the
100-place batch boundary, archived subtrees, exact adoption, preservation of
foreign JSON, and refused versus unacknowledged writes. Test a shared inventory
deadline by advancing a controlled clock between real HTTP pages; own and drain
the peer's blocked response promises. Do not imitate the deployment ledger in
an in-memory mock.

HQ project-space discovery uses actual upstream-shaped JSON and native HTTP.
Its concurrency test holds complete groups of eight responses on explicit owned
promises, then releases each group; it proves a failed request drains its
siblings and prevents a ninth request. Do not substitute zero-delay timers or
Response-shaped objects. URL tests assert the request the peer actually saw,
including legacy domain spellings, dot-segment refusal, pagination and redirects.
A recorded runnable deployment supplies the before/after proof that malformed
version JSON cannot become an authoritative release withdrawal.

Media upload tests serialize a real deduplicated PNG ZIP through native multipart
and decode HQ's acknowledgement and completion reports. Controlled timers prove
the upload and whole-poll deadlines. For partial JSON, use an actual local HTTP
socket and confirm abort closes it: an in-memory whole-body response cannot prove
ownership after headers arrive. Persisted SDK publishing covers malformed media
status alongside disconnections and verifies the app mapping survives.

Worker provisioning runs through the actual SDK and browser action over persisted
personas, actual guarded persona changes and the production ownership ledger.
Native HTTP checks compare returned passwords with the bytes HQ received, cover
partial/unconfirmed creates and separate place assignment, then retry by recorded
identity without passwords. Use real PostgreSQL locks and trigger failures to prove
answer ordering and credential survival. Reporting-read failures run against an
actual failed database read rather than a mocked setup-artifact function. Password
generation tests control only the entropy boundary to force missing character
classes and biased-byte rejection; transport log checks belong at the native peer.

Provisioning credential retention is tested through the real session store with
no React renderer: repeated uncertain attempts, identical replies, same-named
targets on different servers, exact confirmed creation, dismissal and reset.
The production credential component also runs in Chromium with production CSS
and the platform clipboard, proving copy labels, candidate accumulation, remount,
single-row dismissal and the touch target. This component check is separate from
the actual SDK/Postgres/HQ provisioning lifecycle.

HQ transport cancellation uses actual loopback sockets with the selected HQ host
mapped only inside the test dispatcher. Stalled headers and partial accepted or
refused response bodies must settle at the owned deadline and close the socket.
An in-memory response fixture cannot prove body cancellation; a global timer count
can also include Undici's unrelated scheduler, so native checks assert request
settlement and socket ownership directly.

Database process failure tests run the actual runtime factory in separate Node
processes. The parent terminates the exact idle, checked-out, or querying backend
and verifies process survival, rejected work, one connection diagnostic, a healthy
replacement and no remaining connections. After the child has naturally exited
and been joined, a bounded catalog observation waits for PostgreSQL to unregister
its backends, using fresh autocommit reads and requiring no other connection in
the entire test database. A timeout reports remaining PIDs, states and waits.
This observes peer teardown, not unfinished application work: the installed pg
client closes its local socket after sending Terminate, and the protocol provides
no server catalog acknowledgement ([PostgreSQL termination flow](https://www.postgresql.org/docs/current/protocol-flow.html#PROTOCOL-FLOW-TERMINATION)).
Never use this observation to excuse an unjoined child, a forced successful-path
exit, a detached reaper or a pool that has not been closed. This avoids Vitest's
own error handlers accidentally supplying an owner absent in production. Pool
shutdown tests also exercise direct auth use, initialization in flight and concurrent close/reopen.
Per-test database pools retain connection failures and fail their owning teardown
after closure; `DROP DATABASE ... FORCE` cannot excuse a blanket error listener.


Admission and listing cleanup is part of its caller's lifetime. The native
`scanCleanup.postgres.test.ts` holds the stale authority row, proves the caller
has not returned and any new admission has already committed, then verifies the
refund immediately after release. Do not add test-side polling after the API
returns to compensate for a detached production reaper.


`streamReadOwnership.postgres.test.ts` opens the actual app and chat relay routes
with real membership, migrated Postgres and LISTEN/NOTIFY. It blocks each read
lane or authorization cadence in SQL, then proves both consumer cancellation
and abort-to-EOF wait for the read. The app-state contention helper uses the
same owned pool teardown as the ordinary isolated database fixture; it has no
pool-idle polling loop. Finish or cancel each response before closing its fixture.


HQ transport tests share `withSocketHttpPeer` for actual request/body/socket
lifetimes. The named HQ host alone maps to loopback; it exercises native HTTP,
not TLS. Controlled peer tests cover exact acknowledgement and classification;
streaming peers cover incomplete headers/bodies and prove cancellation. The
compatibility success fixture never finishes its body, so an implementation
that reads case data fails its available verdict at the owned virtual deadline.

Build XML bounds use native HTTP peers as well: the exact byte limit preserves
multibyte text, one extra byte refuses, and both plain and gzip bodies must be
cancelled before the peer finishes its response. The limit applies after HTTP
decompression. A separate partial-body case proves the deadline closes the
socket; a complete in-memory response cannot establish that lifetime.

Generated setup guidance runs against complete schema-admitted, fully validated
documents. Its assertions cover exact manual controls, each independent
case-flow and address-book projection, current ordered fields and automations,
live/adopted/partly-pushed places, regeneration after edits, and stable step
identities. HQ's current templates, views and location query establish the
manual instructions; a passing projection test does not prove a person applied
them or that HQ executed the result.

XML checks must distinguish syntax from value preservation. `xmlBoundary.test.ts`
shares a malformedness corpus with the native HQ/libxml proof, exercises the
actual mutation gates, and checks exact decoded whitespace and Unicode. The
native proof parses actual HQ source and local CCZ forms; Core separately
initializes both forms and reads their answer and question text. A successful
HTML-parser round trip or an emitter paired with its own oracle is insufficient.
The same admitted prose fixture carries whitespace-only runs between references,
Unicode spacing, embedded NBSP, escaped markup, helper messages and localized
labels. HQ regeneration preserves separator outputs; the ordinary proof also
consumes full HQ builds before and after two Vellum saves. Core reads exact
plain and Markdown text and dynamic validation messages at two answer values
in each language. This catches native parser removal, HQ indentation, Vellum
character replacement and unsubstituted constraint templates that an XML text
round trip cannot observe.

Case tiles use the same admitted document corpus in ordinary CI and the native
proof: actual archive fields and session datums, HQ export, and programmatic
preview projections. HQ's real detail contributor regenerates the export;
Core's suite parser reads both paths and inspects native tile dimensions, style,
hidden sorting and grouping. These are parser/model checks, not rendered UI
acceptance. Reproduction commands and external-domain controls are documented
in `proof/README.md` ("Native proofs").

The compiler's navigation corpus has a second native chain: HQ regenerates the
forms, Core checks ordinary case writes and navigation values, and Core's actual
Search query strings pass through HQ's CSQL compiler. The record distinguishes
native model/value execution from a full session or server query. Ordinary CI
checks the admitted artifacts and their cross-export joins; the native chain
runs in the proof lane and skips nothing.

Search evidence likewise uses twelve admitted apps and native HQ suite
contributors, followed by Core's actual query manager, selection nodesets,
claim parameters/relevance and detail templates on both export paths. Retained
pre-fix manual-link suites are native negative controls for source-context
binding. These checks establish engine values and declared request behavior;
they do not claim an HTTP request or Android screen. Reproduction commands live
in `proof/README.md` ("Native proofs").

Search prompt acceptance adds three fully admitted fixtures. The native query
manager consumes both generated suites and the emitted lookup rows, then checks
required and validation errors as answers change, filtered choices and removal
of unavailable selections, numeric/location guards and shared computed values.
Ordinary CI retains the small metadata/dependency contracts and complete export
joins. The proof lane writes the exact source hashes and artifacts into the
`native/prompt/` directory of the block that runs the family
(`blocks/<block>/` in the run's output), and `proof/README.md` ("Native
proofs") states the commands and limits.

The CSQL function corpus closes the nested-emission boundary: two admitted apps,
HQ-regenerated entry trees, Core's real query manager, and twenty resulting
lookup queries compiled by native HQ into independently specified complete
filters. Twelve further payloads assert native argument ASTs, including matcher
functions and typed relation chains; they do not execute relation queries.
The pre-grouping quantity is a negative parser control. Private emitter tests
cover composition and admission without claiming that a string assertion or
Nova's own XPath parser proves native CSQL acceptance.

Validator message coverage is a TypeScript obligation: every classified
user-reachable code needs a renderer. Copy tests cover missing and populated
details, internal fallbacks, ordered collections, choice refusals and specific
repair reasons. Boundary tests carry real findings through that renderer so
missing location details cannot be hidden by a synthetic rich finding.

Runtime quote safety uses a single admitted app with six complete query shapes.
Core owns input presence, computed values and prompt-error transitions; native
HQ consumes all 144 resulting query strings and compares full filters or exact
refusals. The former tests that replaced XPath nodes with literal strings before
calling Nova's evaluator are gone. Ordinary CI checks artifact assembly only.
Lexical helper tests retain explicit per-dialect examples and a deterministic
finite-double decimal round-trip property, without claiming native acceptance.

Static quote reachability has a separate native counterexample. The retained
pre-fix suite produces four refused queries under Core's real equality rules;
the opposite branches in a currently admitted document produce four safe values
on both export paths. The ordinary test checks the full admission findings and
their authored paths. Private representability tests assert complete diagnostic
sequences and recursive normalization, without presenting a context-free check
as proof of document admission or native execution.

Instance collection is checked against isolated consumers, not merely its own
current set of leaves. Four admitted forms independently use a related count,
a count condition, existence, or absence inside a value. Native Core opens and
submits each local and HQ-regenerated form with zero or two matching children,
plus unrelated rows and a wrong-type row. The retained pre-fix form raises the
actual missing-instance exception during initialization. Ordinary CI checks the
complete declared instance set; structural collector tests cover union across
both AST families, scoped naming and source refusal without claiming execution.

Source material tests retain actual Project-filtered media lookup, persisted
extraction results, and reconstruction. Only external storage bytes and provider
responses are controlled. Assert refusal for pending or mismatched assets and
source changes; these tests do not establish live model interpretation.

Document mutation tests start from admitted stored documents, serialize the
commands, pass the real mutation and commit gates, and assert resulting state.
Lower-level malformed inputs and stale replay cases are labeled separately.
Independent endpoint generators own diff roundtrips; generating the desired
state with the reducer under test is not an independent oracle. Sequence
replay is ordered: moving distinct members around shared anchors can produce
different valid results, so a blanket convergence assertion is incorrect.

Collaboration diagnostics are checked through actual Error message, stack and
cause properties. JSON.stringify omits nonenumerable Error fields and cannot
prove sensitive text was removed. Disposed runtime tests own pending watches,
queued edits, subscriptions and reader cancellation instead of relying on
unmount alone to hide unfinished work.

Shared authoring grammar tests validate complete payloads with an independent
JSON Schema validator and exercise the actual canonical preparation boundary.
Creation identities, options, named references, lookup data, null/omission, and
semantic refinements need observable state outcomes. Counting schema nodes or
finding phrases in a prompt does not prove a call is expressible.

Markdown planning tests use the real revision and review writers against
migrated Postgres. They exercise concurrent ownership, exact passage edits,
request replay, source/revision changes, and permission loss. The document's
wording and headings are not a schema and must not become text-pinning tests.

Durable model-context tests use migrated PostgreSQL and actual independent
connections blocked at the session authority row. Test exact replay with later
suffixes, changed append bytes, generation changes and revoked authority, and
inject late SQL faults to prove that response items, completion and revision
commit atomically. Corrupt the fields bound by existing event digests before
recovery and verify refusal. A real SDK request to a local Responses server
proves that recovered file URLs and decoded response messages can be sent
again; an object-shape assertion alone does not prove provider serialization.


The unified orchestrator tests retain the real SDK, shared tools, private
workspace, plan/review store, and durable model ledger against a local Responses
HTTP peer and migrated Postgres. They resume at unanswered calls, private writes,
canonical checkpoints, and active or completed peer reviews. Assertions inspect
actual saved state, semantic receipts, usage, and emitted progress. Separate
loop tests interrupt headers and partial responses and prove cancellation joins
owned work. Scripted provider responses establish lifecycle behavior, not model
judgment or live-provider acceptance.

A paid quality trial uses the production orchestration path with synthetic
requests and an isolated local Project. Its transport captures credential-free
requests, reserves conservative spend before dispatch, and retains unknown
charges. Inspect the resulting app, source, plan, messages, reasoning summaries,
failed tools, and corrections. Keep failures in the evidence and use a fresh
reviewer for app quality. Do not present a schema pass or scripted fixture as a
model-generated result.

For the actual AI SDK, keep protocol conversion and streaming adapters real.
A private Responses HTTP peer can emit ordered tools, valid structured output,
partial bodies, compaction and cancellation without a paid request. Prove
persisted ancestry and recovery with migrated PostgreSQL, and assert real stored
response items and completion evidence. Avoid fabricated accepted plans or
fixtures whose asserted properties do not exist on the stored record type.
Question-card and transcript models own state; browser checks still own the
actual focus and Motion binding.


Form evaluation tests run the production engine in its isolated Node worker.
`npm test` and `npm run test:changed` build the Preview worker assets first.
When selecting these tests directly with `npx vitest`, run
`npm run build:xpath-worker` after changes to the engine or evaluator. The worker
host owns termination and joins it on success, failure and timeout.

App Test execution-budget checks advance a controlled monotonic clock across an
eight-action call while retaining real PostgreSQL authority and rollback. No
action prefix, session step or request receipt survives the exhausted call. A
separate native worker test fires the owned execution timer and verifies that
termination joins before rejection; the database timeout remains the backstop.

OAuth discovery tests run the strict MCP client's discovery against Nova's actual
protected-resource and authorization-server route handlers, Better Auth over
migrated Postgres, and the production hostname proxy. Only HTTP dispatch is
controlled. They assert exact issuer agreement, canonical RFC 8414 path selection,
both OIDC fallbacks and rejection of the former origin-only advertisement. This
proves metadata and host policy; a served Next artifact check separately proves
that the framework mounts those routes. The public HTTP smoke checks all canonical
and alias paths through the running Next server with production Host headers.
Local standalone auth deliberately uses its loopback `BETTER_AUTH_URL`, while
resource advertisement uses the production hostname constants; each is checked
against its exact configured issuer. On a deployed URL the same smoke also
requires exact cross-document issuer equality. No external sign-in or credentials
are needed for discovery.


Transcript persistence tests retain production authority, merge, tombstone,
continuation and Project-move paths on real Postgres. The incremental-storage
checks compare physical row versions, inject a terminal marker failure to
prove part writes roll back with it, and compare a growing-answer workload
with a whole-value SQL control. SQL parameter bytes are a deterministic
regression gate; connection time is reported as a local measurement, never a
shared-runner timing assertion or a production latency claim. Migration tests
start from the actual preceding migration set and prove exact SQL JSON-value
preservation, scan fencing, active-work refusal, rollback and safe retry.
