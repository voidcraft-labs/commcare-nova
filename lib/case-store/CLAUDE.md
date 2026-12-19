# lib/case-store — Postgres case store

The runtime storage layer for case data. Cloud SQL Postgres is the
live runtime; the AST→Kysely compiler of the stored `Expression` union's
record arms (`./sql`, the union in `lib/domain/expression`) is the only
evaluator of case rows. It decides which case rows a list, a count, a page, a
group, a search result set or an operation target holds; no JavaScript filters,
sorts, counts or pages rows of the store. `CaseStore.readDeviceCaseDatabase` is
the store's one read of what a worker's device holds. Preview's XPath evaluator
evaluates form logic, case-backed choices, case and worker reads, and display
conditions over that snapshot as Core evaluates over its casedb, and it never
decides which rows a list shows. Neither substitutes for the other: a list's
rows never come from the snapshot, and a form's casedb read never queries
Postgres. Where one expression reaches both, agreement tests hold them together:
`sql/__tests__/instantOrdering.postgres.test.ts` for datetimes, and the absent
and blank rows of `sql/__tests__/compilePredicate.harness.postgres.test.ts` for
every atom. CSQL runtime segments and obligations also evaluate over the
snapshot, and `sql/__tests__/csqlComposition.postgres.test.ts` holds the
composed search to the same rows.

When Android orders Search results by a calculated Results field,
`querySearchResults` supplies the captured response and the eligible case IDs
to a synchronous device calculation. The worker's world loads before the
transaction. Postgres orders the returned field values, applies the page
window and returns the same values in the calculated cells. Supporting
records remain available to the calculation without becoming list entries.
Long text shared by the sort cells, such as a joined list of results, travels
once per field. A substring can split a UTF-16 pair. Join any matching
halves across piece boundaries before presenting lone units as U+FFFD,
keeping each shared interior once. Postgres reassembles the pieces before
comparing each value, so blank placement, collation and ties use the
ordinary sort rules. An optimized Android list keeps the failed cell IDs
separately. Only those diagnostics bypass normalization, even when a
successful value has the same spelling. A cached failure can quote a
whole roster. It shares its text across cells just as a successful
calculation does. A decoded null character cannot enter a Postgres key
or a saved App Test observation. Refuse it at the Search projection
boundary, including in ordinary display fields outside the current page.
When named tile fields share a value, keep one cell and each distinct
comparison in pick order. An earlier text pick can break a numeric tie,
and a raw template can break a tie after accent folding.
An Android companion can choose matches and their order after the store
returns the eligible cases. Keep those candidates packed and the dictionary
local to the read. Expand only the final page before recording Details.

Collect sort cells in bounded batches. Small columns fit inline. If
the values exceed the inline budget, keep the excess in a temporary
table private to this read in the same transaction. Read by column
and case ID only among the cases that already passed the query.
The temporary table cannot add rows or outlive the transaction, even
in an App Test that makes several reads before rolling back. An
expression that produces different text for each case still has to
produce the full text that Postgres compares.

Web Apps evaluates a Results field against the submitted Search prompts
in Postgres. A mixed field is already the text the comparator reads, so
the page uses the projected sort value as its displayed cell. Other
calculated cells keep their native display types.

When Search cells share text, keep the reference through paging. For
each such column, compare the distinct packed cells of the eligible rows
with the ordinary sort terms. The failure flag belongs in that key when
it suppresses normalization. Order cases by the resulting dense ranks.
Ties, including ties between different spellings, still defer to the
next key. Expand only the selected page for display. All columns use
the same materialized rows so a condition or draw cannot run again.

One Search page uses the same eligible IDs for its count, device sort and
display. A result condition that draws `random()` or `uuid()` runs once per
candidate even if a grouped page moves back to the last available group.
The page query keeps the original server order and the full response for
calculations. A new Search read evaluates the condition afresh.

In Android Details, a records tab selects its own rows before testing
their fields. Keep that boundary in SQL. A child of another case cannot
fail this read. On the selected rows Android evaluates every field before
discarding blanks or paging. A nonempty first cell cannot short-circuit
a later read of an unloaded inline Search answer. The failure marker is
constant and contains no case data. Keep conditional branches lazy and
evaluate fallback arguments even when the first value is present.

## Public surface — barrel

`appTestNamespace.ts` is the narrow exception for disposable authoring journeys.
It exposes the production data store inside a caller-owned transaction and a
generated isolated namespace, with a complete table-resolution and column-shape
guard. The migration's constrained definer routines create/drop only that
namespace; runtime has no general schema-creation privilege. Internal foreign
keys are rebuilt against cloned tables. A clone carries its source's primary
and unique keys, and the edge table also its two keys by `ancestor_id`, which
the restore closure reads every round; no other index is copied. No live rows, external foreign keys or
live triggers are copied. Source authorization occurs before changing the local
search path. Submission effects and the test-step receipt share one transaction.
Lookup table definitions and rows both live in that namespace, so submission
locks never reach live Project lookup tables. Their definition identities and
row data come from the journey's authorized snapshot.
Disposal first checks the generated namespace's pending deferrable constraints
using schema-qualified, quoted names, then drops it in that same transaction.
It never changes public or other test namespaces' constraint timing. A failed
constraint or later receipt write rolls back disposal and all preceding effects.
See `lib/preview/app-tests/CLAUDE.md` for the lifecycle and external-effect limits.

External consumers import from the `@/lib/case-store` barrel: the `CaseStore` / `SchemaCaseStore` interfaces, row/arg/result types, the two production constructors (`withProjectContext(projectId, actorUserId, ownerId)` — the tenant-bound reads/writes store with both identities explicit; `withSchemaContext()` — the actor-free, app-scoped schema-ops store with a dynamic current-Project fence), the typed error classes, and JSONB value types. The implementation, sample generator, and test harness stay package-private; tests reach them via subpath.

`casePropertyRenamePreflight.ts` is the narrow read-only exception used by the
builder's app-wide rename review. Its in-transaction reader accepts an already
admitted simultaneous relation and returns counts only: distinct live rows,
parked rows including dismissed entries, per-source counts, and exact
destination-occupancy groups. It filters by `app_id` only—never Project,
owner, hold, or dismissal—and JSONB own-key presence makes null and blank
destinations occupied. The caller owns the transaction so authorization,
Blueprint sequence, lookup verdict, and counts share one request; the result
is explanatory and never substitutes for the rename transaction's locked recheck.

`CaseStore.readDeviceCaseDatabase` is the running Preview's complete casedb
read. It applies the bound worker's restore closure across every retained case
type, including types no longer present in the active Blueprint, and returns
the visible rows plus their direct parent/custom index edges under one
repeatable-read transaction. The same snapshot supplies the authorized source IDs for its direct edges.
Each actual edge looks up the target by its case ID, app and bound Project.
Resuming a working entry rechecks its held case IDs against the same worker
closure and parking conditions without reading their property values again.
Each edge persists `target_case_type`, matching Core's
`CaseIndex.mTargetCaseType`: the type is captured when the relationship is
written and never re-derived from the target row on read, so a later target
retype does not alter casedb `@case_type` metadata. The
`20260825000000_case_index_target_type` migration backfills historical edges
from their target rows, refuses dangling edges it cannot backfill, and makes
the column required for every future writer.

**Submitted case attribution belongs to a physical case block.** A Save to
Case block can calculate its date and worker. The executor uses the same
case-block order as HQ, keeps the greatest modification timestamp, and stores
a close’s worker and date separately from the last modifier’s. The authenticated
submitting user remains the user who made the submission. The migration leaves
`closed_by` empty for existing cases with no recorded closing worker.

A Save to Case block can write ordinary properties named `status` and
`last_modified`. HQ holds these in case JSON beside its lifecycle and
modification timestamp. Nova stores them in `cases.saved_case_properties`,
separate from the declared case property schema. The migration adds an empty
object to existing rows and App Test namespaces. The device casedb exposes
the saved status child and the lifecycle status attribute. It reads the
built-in modification date even when the form writes an ordinary
`last_modified` property. The marked leaf keeps the scalar each branch
submits. A typed date and time gives the viewer's day and a text answer
keeps its spelling. A later calculation reading that update sees this same
value before Core or HQ applies it. Signed submissions keep the separate server and device
values through receipt replay and the next restore.

An imported Save to Case update to `date_opened` uses the submitted answer
text. An integer question removes leading zeroes as Core does, while a text
question keeps them. HQ can parse a year alone as January 1. Core needs the
calendar day, so the local opening date remains invalid until restore. An
opening date HQ cannot parse rejects the transaction. A later calculation
sees the form's update. A calendar day such as `today()` stays a day even
when Date opened has a custom label. A formatted timestamp keeps its clock.

**The case-type map is the MATERIALIZABLE view.** `buildCaseTypeMap` builds from `lib/domain/effectiveCaseTypes.ts::materializableCaseTypes` — writer-DERIVED property types included, whether the writer is a field or a typed case operation (the compiler's casts stay in lockstep with the type checker), and implicit standard entries excluded. A Hidden Value writer contributes the type inferred for its calculation (`lib/domain/expression/inference.ts`); one whose value does not fit the property it writes is refused at the commit gate (`HIDDEN_VALUE_WRITER_TYPE_MISMATCH`), so no materialized type rests on a disagreement. Writers that agree on no one type are materialized as `text` where inference joins them (`ruleSets.ts::joinsAsText`), and the executor stores each value as the text a device submits for it: a write to a text property compiles a number as `float8` (`sql/compileExpression.ts::compileSubmissionValue`) and stores `numberLiteral.ts::numericAnswerText` of it, the text `Recalculate.wrapData` holds, and a date as its day (`postgres/submissionEnvelope.ts::storageValueFromEvaluation`). Its arithmetic is a device's binary64 (`nova_device_float_math`, below), so a sum such as `0.1 + 0.2` stores `0.30000000000000004`, the text a device holds for that double. A standard entry explicitly declared in the catalog remains for its authoring metadata and order, but `caseTypeToJsonSchema` filters every `CASE_SCALAR_PROPERTY_NAMES` member from the closed JSONB schema. Standard-name references resolve through `sql/dataTypeTokens.ts::RESERVED_SCALAR_COLUMN_BY_PROPERTY` — the exact Nova name→column map (`case_name`→`case_name`, `date_opened`→`opened_on`, `last_modified`→`modified_on`, `external_id`→`external_id`, plus `status`/`owner_id`/`case_id`/`case_type`) — consumed by `compileTerm`, the predicate `is-blank` arm (timestamp columns collapse it to plain `IS NULL`), and the preview display seam (`caseRowDisplayValue`), so a standard name every checker admits also queries, filters, and displays from its first-class column. No live alternate-name projection exists.

**Runtime operation targets are resolved facts, never client descriptors.** `caseOperationTargetRequestSchema` accepts only `{ caseId }`. The envelope executor (`postgres/submissionEnvelope.ts`) loads the row through the tenant-bound pre-submission snapshot and then calls `validateCaseOperationTargetDescriptor(request, resolved, expected)` with server-owned `{ caseId, caseType, projectId }` plus the expected `{ projectId, snapshotCaseType }` from `caseOperationExpressionSnapshotTypes`. That snapshot type is intentionally distinct from the operation's rolling semantic type after an earlier retype. Parse failure, absence, id mismatch, and foreign tenancy intentionally collapse to `not-found-or-out-of-scope`; a type mismatch is reported only after Project authorization succeeds. The seam itself stays pure; its live callers are the executor's expression-target arms.

**Case ids are opaque CommCare wire identities, not intrinsically UUIDs.** The authored-key identity contract deliberately admits deterministic ids such as `nova-case-v1:<namespace-uuid>:external-123`; `idFrom` is an exact authored key inside that Nova-owned app/form/operation/type namespace, never a raw global CommCare id. Storage matches the contract: the whole identity family — `cases.case_id`, `parent_case_id`, `case_indices.{case_id,ancestor_id}`, `parked_case_values.case_id`, plus its PK/indexes and the one FK — is `text` (the `20260724030000_opaque_case_ids` migration, which resolves the `cases` schema explicitly because privilege convergence relocates it), Nova-generated ids default to `uuidv7()::text`, and no UUID cast or UUID-only parser survives in the read/write path. Two consequences are load-bearing: the durable default ordering is `(opened_on, case_id)` ascending — `PostgresCaseStore.query` emits it explicitly when no sort is supplied, and the preview sort-key builder leads its unsorted arms with `date_opened` — because ids carry NO time order; and the builder URL is the one boundary a case id crosses as a path segment, percent-encoded by `lib/routing/location.ts::serializePath` and decoded by `parsePathToLocation`. `scripts/scan-case-id-storage.ts` reports the family's state and the non-UUID-shaped value census (read-only; run it as the pre/post check around the widening and as the production rescan).

A numeric case-operation write carries the lexical value of a case leaf
selected by the actual expression branch. Its transaction authorizes that
one property to hold the copied text during creation, update, linked writes
and retype. Every newly entered number and calculated numeric result still
passes the destination validator. The permission comes from the SQL
evaluation over the opening records. Public case insert and update take no
such permission.
A calculated day has a second, narrow case. Core writes the integer year
of a DateData answer. For a year outside four digits the SQL evaluation
marks that selected day as a retained leaf after checking the calendar.
A Hidden Value needs both the verified DateData answer class and a
valid calendar day to receive the same treatment.
Text reads keep the spelling. Device date reads pad a short year before
the cast. A quoted date and a fresh typed answer still take the normal
gate, and Date opened has its own acceptance rule.
A signed device journal keeps worker-visible case rows after a submission.
Each receipt records its run and monotonic order in the same transaction as
its case effects. A case whose text, links, transaction day or identity
differs from the server restore stays visible in SQL-backed lists until
Sync. Rows the form never changed do not replace a newer row on a later
list. Form calculations continue to use the signed opening they received.
Dates for a local write use the worker's zone. A fresh restore uses HQ's
calendar day, and the storage timestamps retain their instant.

When Previous on Android keeps an earlier choice for the same form,
the receipt records a digest of the menu and the ordered choices from
the submitted opening. Only the matching prefix on the current device
journal can supply those records again. Earlier receipts without that
digest keep the ordinary list checks.

When a form can pass along a choice or Android can queue another form,
a signed submission records the menu and the case IDs in selection
order, including two choices from the same list. Preview matches each
intervening entry to the landing that preceded it. For a simple entry
without saved choices, its unambiguous route and submitted primary ID can
establish the same path. A changed row alone never proves a form link.
For explicit links in Android apps with queued destinations, the receipt
keeps the selected or submitted IDs and their types after the device
applies that form. Only the generated ID and type checks use those types.
An intervening form can change a type before the worker reaches the
destination. The destination itself sees the updated case.
The signed opening also names the host list when an Android Register
button supplies the return. Keep that menu ID on this receipt so the
next opening can verify which button led to the new case. The form's
own menu alone cannot identify it.

On a form-initiated type change, the transaction preserves each untouched
case value. Where a numeric property's declaration changes, it stores the
source type's lexical value, such as integer `7` or decimal `7.0`. New
answers still validate under the destination declaration. A linked write
can replace a retained value when its new answer satisfies the property's
existing declaration.

The submitted-value scan reports both device values that require the new
reader and existing case rows whose declared properties the previous writer
would reject. Include active App Test namespaces in the scan. If either
count is positive, recover forward with the compatible writer or restore
the approved cutover checkpoint. The receipt-order migration preserves
active App Tests and the receipts they already hold.

## Worker case profile and device identities

The worker profile resolves its case by the saved external ID. A device finds
its worker case by the `hq_user_id` visible in its restore. A form can change
either value. If the external ID changes, the next profile save can create
a replacement. The originally submitted case retains its physical ID and
history. Nova holds that original profile association in
`worker_profile_origin_id` to distinguish initial Preview materialization
from a case whose identity a form changed. This column belongs to the case
store. Device reads and form receipts carry neither the column nor a replacement
mapping. For a legacy row with a null external ID, profile sync still finds the
row by the saved worker key. Profile sync and submission serialize on the app's
relationship write lock.

## The atomic submission envelope — `applySubmission`

A worker-record write resolves exactly one open `commcare-user` row by
`hq_user_id` in its opening restore before any submission effects. The write
locks the physical row inside the bound app and Project.
Its owner must match the acting worker. Missing, closed, wrong-owner or duplicate
records refuse; an ordinary case whose id equals the worker id is never a
substitute. The resolved case id, which may be historical, also identifies the
worker row in the transaction-captured device patch and durable replay. No
submission reconstructs it from the acting user id or creates a missing record. A guarded root update
checks its condition against the submitted answers and the signed case snapshot.
When the guard holds, the row in that snapshot supplies the physical ID. The
executor checks the physical row's current access and status before applying
any effect. An absent or closed row requires a fresh opening. A profile save
can replace the worker case for subsequent forms while the open form still
writes to its original case. A false
condition skips target lookup and leaves the signed opening requirement in force.
One update in an ordinary repeat locks the same retained case when there are live
entries. Those entries write in row order. A direct answer excluded by relevance
omits its write for that entry. A present empty answer still clears the property.
With no live entries the transaction skips the lookup and still checks the signed
opening.
App Tests supplies the corresponding snapshot from its server-held journey state.

A linked write (`fromLinkedRecord`) follows the signed opening's route and
rechecks every record on it under the current scope. Its destination may be
the worker's own `commcare-user` record, eligible only as the acting worker's
open record (`workerRowAvailable`), as on every other route to a worker
record. The write keeps the worker record's key rules
(`workerRecordWriteNameAllowed`) and learns an undeclared key on that record
as a linked write learns one on any type (`linkedPropertyType`). A claim or
owner-mapping record is never a linked destination.

A basic single-case follow-up can write through a declared parent and then a
literal user index. The program retains the typed route even when no routed
answer participates. Both retained endpoint IDs and their current case types
are authorized and locked before applying any effect. An empty routed update
advances the reached record's timestamp and preserves its properties. A
present blank removes the written property. Current link edits do not choose a
different record for the opened form.

A case change's values compile under the `casedb` reading, so their arithmetic is a device's (`sql/CLAUDE.md`, "Every device reading"): `arith`, `negate` and `double` compute on binary64 through `nova_device_float_math` over each operand's Core number, as Core does. `total * 0.07` with `total = 3` saves `0.21000000000000002`; division by zero saves an infinity for a nonzero dividend and a blank (Core's NaN) otherwise; a stored text that is no number reads as NaN, so arithmetic over it saves a blank. Declared integer division (`quotient`) truncates the binary64 quotient toward zero (`trunc`). A bound form answer is read as its declared type first, so an answer that is no number fails its cast (`22P02`) and rolls the submission back (`postgres/__tests__/conditionalWrite.postgres.test.ts`). The committed form supplies `formFieldTypes` with its operation program; expressions retain the current case scope and lookup-column definitions.

Every `applySubmission` transaction first claims the
`(app, Project, actor, entry_key)` idempotency row under the entry advisory
lock, independently of attachment presence. A new claim checks the committed
app sequence before any case effect; a matching completed claim returns its
stored result before that fresh-claim fence or current topology, while a
different form/digest rejects. The receipt is completed in the same transaction
as the case operations' effects. A case failure therefore rolls back the
uncompleted claim and every case write; two concurrent first requests serialize,
and only one can allocate generated case identities.

The accepted result records each operation instance that ran
(`operations`, `OperationEffectRecord`: the operation, its scope iteration,
its selected-case position, its action and its case id), the cases the form
creates among them. A receipt written before child cases were
operations records each child as `{ authoredChildIndex, parentCaseId, caseId }`
(`CreatedChildCaseReceipt`), and one older still holds only flat child ids;
both remain replayable for provenance. No live consumer reconstructs an
identity from a flat array position. The result carries the post-effect device
patch and its direct index edges. Signed submissions apply only their submitted
leaves, edges, and timestamp to the opening row. Core keeps both readings
of the owner in one slot and preserves a present empty leaf on the device.
A keyed create that reaches a case absent from the signed opening starts
from a fresh device record. HQ can retain the values and links it already
holds for that same ID. An empty update changes just the device timestamp. A childless block leaves that row and its edges as they
were when the form opened. HQ can still record history for either
block and retains a later modification time it already holds. An omitted load
creates no case history. A receipt marks rows with no device case action so
they can carry forward only while the worker can still restore them. A receipt
with only unchanged rows uses one marker regardless of the selection size.
The receipt's optional journal position is allocated after the app's
relationship write lock and stored with the patch in the same transaction.
The greatest acknowledged position bounds a worker read, including
committed receipts whose responses were lost. The full carry scope hashes
the device and its Sync generation. Existing receipts keep their original
replay data and are available by their original entry keys.
The JSONB receipt owns the patch, and replay rehydrates its
timestamps to the live `CaseRow` types. The patch also carries the stored
property-type map for every returned row case type, so a Preview casedb can
preserve typed lexical semantics after a type leaves the active blueprint.
Time answers are stored in the bare-clock spelling the question submits.
A restored case-to-case Time copy retains the source text, including an
explicit offset. Device SQL and the form runtime compare the untyped leaves
as text. The migration records older ambiguous `Z` spellings separately on
live and archived values. Restored device reads interpret those tags as
wall clocks while a fresh restore preserves explicit offsets on new values.
A fresh write clears its old marker even when it has the same text. The
migration tags the same clocks in every retained device snapshot (each
receipt's patch and each live App Test session's state, by the snapshot's own
`propertyTypes`, else its store's declarations), so no reader distinguishes a
snapshot saved before the cutover; its reverse path removes those tags. A
signed opening created before the cutover uses a version Preview no longer
admits.
The result stores the exact committed-blueprint digest used to derive its
program and routing topology; callers may replay effects across later app
edits, but must not choose a next screen from a different digest. Callers must not reconstruct accepted
state with a later `readCaseDatabasePatch`; that would mix the submission with
a later writer and can drop a just-closed case from a fresh device restore.

When the server also supplies a capture intent, it first runs the DB-first
pre-acceptance durability seam in `submissionAttachments.ts`: under the entry
lock, exact selected `staged` rows become `preparing` before any external copy.
A bounded worker copies each immutable generation to its deterministic
create-only durable key, verifies size/CRC32C/type/generation, and records
`prepared`. The scheduled five-minute worker leases the same recovery rows, so
a request crash after copy but before row update is exhaustively rediscoverable
by deterministic destination verification. The later mandatory receipt
transaction re-proves exact structured attachment references and atomically
moves those `prepared` rows to `submitted` beside the receipt and case effects.
Before acceptance, each row's immutable filename/extension/content type is
re-proved against the capture kind and accepted-format table in the committed
snapshot, so a stable UUID/path cannot carry image bytes after a peer changes
the field to audio. There is no post-commit GCS await: accepted case effects
categorically point at a verified durable generation outside the staging
lifecycle prefix.

`CaseStore.applySubmission` applies one whole form submission, its case operations in array order with the own case's change first, in ONE transaction under the standard lock order (authorize → receipt replay or claim → relationship advisory → schema locks sorted up front; a followup/close bound case's type is discovered inside the update core, the same pattern `update` uses). For a fresh submission, the store validates the ordered selection and prepares the compact operation schedule before taking the advisory or case locks. The executor (`postgres/submissionEnvelope.ts`) mirrors the XForm emission in `lib/commcare/xform/caseOps.ts` phase for phase: expand the authored `(order, uuid)` sequence over the physical multiplicity scopes (root first, then each concrete repeat row with its nested rows before its generated case block; single-case forms preserve authored operation order, while multiple-selection forms run form-level operations once per iteration followed by, for each selected case, the operations that run per selected case (`caseOperationRunsPerSelectedCase`: the own arm, a session-targeted update or close, a create linked to the loaded case, whose allocation only that selected case's operations read); a several-case form's root selected-case changes run after its repeats' rows, where the form prints their group (the program's `effectOrder`, from `caseEffectLayout`); the caller supplies per-iteration form-answer bindings plus the doc-level analysis from `lib/doc/caseOperationOrder.ts`, since the blueprint never crosses this boundary); allocate every create identity in TypeScript before any evaluation (generated ids mint `uuidv7()`; authored keys run the shared `deriveAuthoredCaseId` and abort on blank/over-205 keys BEFORE any DML — the pinned TS↔XPath identity vector runs against this executor); evaluate every condition, value, and runtime target through the AST→Kysely compiler anchored on the loaded case for every operation in a single-case form, including creates and expression targets; multiple-selection forms give each per-selected-case operation its selected case and keep form-level operations anchor-free even when only one row is selected (the advisory lock plus evaluate-before-effects gives operation record reads one current pre-effect transaction view, while submitted form-answer bindings retain entry values; native calculates can retain an initialized form's record view across other local submissions, so this does not establish native current-at-submit or compare-and-set behavior; `TermBindings.actingUserId` is populated from the store's bound actor, never the client); resolve and reauthorize targets (`session` = that selected case, `op` = the transaction's allocation record, `expression` = tenant-bound load + `validateCaseOperationTargetDescriptor` against the immutable snapshot type, with expression targets inheriting the running app's hold exclusion); then run `validateResolvedCaseOperationTypeSequence` over the whole server-resolved sequence before the first write. The durable submission receipt includes the device patch for every case written, including a case reached through an index. Effects apply in physical order (per operation: create → property writes → rename/retype → close → links → the writes that save through `via` to a case above; the own arm's close runs after its writes when the form's close condition holds). For the supported Basic follow-up overlap, Preview supplies the authored Text update before the appended Case Management update of the same property, which keeps an empty answer. The validator excludes other duplicate own-property writes and prevents a separate operation from retyping or closing that case. A several-case form's own arm applies its one shared patch to every selected case in selection order; all share the envelope's single receipt and transaction. Every evaluated fixed-text scalar passes through `prepareCaseScalarTextValue`: boundary U+0000..U+0020 code units are removed and the 255 UTF-16-unit cap is enforced; create-name, rename, and owner reject blank, while `external_id` keeps an explicit blank as `""`. The own arm's writes use the same contract. An imported standalone Survey can submit the original top-level Text answer as its case name. The wire and its guard keep the original text. Preview checks the original length and stores the device's trimmed value, including an empty name from an answer containing only spaces. `case_name` and `external_id` route to dedicated row columns across single/bulk create, update, merge, and retype and never enter JSONB. A form's type change applies the new type, rename and submitted values in one transaction. Postgres keeps every existing value and validates only the submitted leaves against the destination schema. A number stored for a property whose declaration the destination changes keeps the text a worker read under the source (a whole number's `7` stays `"7"` under a decimal, a decimal's `7` stays `"7.0"` under a whole number or text), as a case block that changes only `case_type` keeps it (`applyRetypeEffect`). An unanswered optional Date that the form writes is an explicit empty value. A required Date still needs a day. Link CRUD is identifier-keyed (delete-then-insert; null target removes) and persists the AUTHORED `child`/`extension` relationship; a `parent` identifier also maintains the denormalized `parent_case_id`, which holds the `parent` index alone whatever wrote the row (Sample-data, below). A duplicate authored id merges create-of-existing style — onto a prior submission's row or onto a row this same envelope created. An emitted blank custom-property leaf stays present. Scalar blanks use an empty string and multi-selects use an empty JSON array. A condition that omits a leaf leaves the stored value alone. Typed date, time and numeric reads treat a present empty leaf as blank. A decimal answer saved by a form keeps the text the untyped case bind submits, including a whole number’s spelling. Exact Search reads that spelling, and the worker’s next restore keeps it. Historical numeric JSON remains readable. A link-only operation still advances `modified_on`, the wire's per-block `@date_modified` stamp. The own arm of a one-case `followup` or `close` form that writes no property, name or external id still stamps its case's `modified_on`, as HQ's processing of its block does; a several-case form stamps each selected case when its shared group is present, even if the update is empty. Any failure rolls the entire submission back with a typed error: `SubmissionRejectedError` (a discriminated `rejection` union: authored-key, text-value, target, sequence, new-case with reason `case-id-taken`, retype-not-portable) for operation-contract rejections, the standard typed errors otherwise — partial success is unobservable. Every create the entry gives a session datum takes the id the entry's session minted, whichever its placement (`lib/commcare/casePlacementPlan.ts::planFormCaseWire`'s `datums`: a registration's own case, each basic subcase outside a repeat, and each open action outside a repeat of a form its menu emits advanced): the program names each such create with its datum's key (`CaseOperationProgram.entryCaseKeys`, `new-case` or `new-child-case:<type>`, a later datum of the same type `new-child-case:<type>:<n>`, `lib/domain/entryCaseIdentity.ts::entryNewCaseKeyNumbering`), and the envelope derives `lib/domain/entryCaseIdentity.ts::entryDatumCaseId(appId, entryKey, key)`, the id the form's logic read as `session/data/<datum>`. Every other create, a repeat's, a several-case form's and a Save to Case block's outside the entry's datums, mints `uuidv7()`. An entry id that names an existing case, in any tenant, refuses the submission (`case-id-taken`) and is never an upsert: the insert itself decides, `ON CONFLICT (case_id) DO NOTHING`, and writing nothing becomes the typed rejection inside the same transaction, so a concurrent save of the same id refuses the same way; an exact retry of a saved entry replays its receipt before reaching that check. The production supplier is `lib/preview`'s `buildSubmissionOperationProgram` (one authorized committed-doc snapshot, capture authority, durable receipt identity, and the engine's collected per-scope answers); the program is exercised by `postgres/__tests__/submissionEnvelope.postgres.test.ts` and end-to-end by the preview acceptance suite.

A Save to Case index with `nativeIndex: "lookup"` filters by ID and the
index label on the cases at form open. With `nativeIndex: { lookupType }`
the filter uses that type. Both the submitted index and the receipt
keep the original label, including an empty one. A direct ID uses no
type filter. An absent or differently typed case in a lookup produces an
empty index, removing the existing connection under that identifier while
the other effects run. A guarded lookup uses the same opening rows and
types and rejects the submission on a miss. Both the link and a read of
its calculated ID compare the restored type as the device sees it, even
when the server's type includes surrounding spaces. If an earlier change retypes
the parent, the guard checks the parent's type before that change. A match
still passes the live access and self-link checks. An explicit empty
formula and a removal without a formula both clear the connection.

When a connection targets the ID of an earlier create, a skipped change
can leave that case with its original type. The executor checks the
incoming type against the form's admitted types for that ID. If the
connection's own block includes an implicit type assignment, it runs in
that block.

A saved guard on an update writes the declared type unless the form
supplies a different result. This holds for selected cases and cases the
form created, even when a previous change assigned another type to that
ID. A create's own guard follows the type the create chose. The next
change sees the last executed assignment. A guard cannot change a
worker record's type.

A nested case change can use the ID allocated by an earlier create in an
enclosing repeat. The submitted operation schedule preserves the form's
positioned effects. The executor compares the positions of all enclosing
rows of the create, along with any selected-case iteration, before binding
the ID to the update or to an expression reading it.
A positioned create hidden by its authored group supplies a blank ID to
expressions in the same or a nested row. It creates no case and contributes
no effect to the replay receipt.


The signed opening identifies each primary case and its actual type.
Authorize a shared entry at that type. Include the original form's
implicit type assignment and `guardCaseType` in the schema locks.
An unguarded lookup beside an ordinary property adds neither assignment.
An implicit type runs in the main block, even on a close. A later
calculation reading that type sees the original form's value on the
update. A separate guard runs in its own position. Keep the distinction
between a block with no update leaves and one whose answers were skipped.

A submitted case type keeps HQ's received spelling in Postgres and Core's
trimmed spelling in the device receipt. HQ's form receiver parses datetime
text throughout the submission, including case types selected from the catalog
or supplied by a calculation. Validate authored property writes against their
declared type before storing the receiver's spelling. HQ applies the same
conversion to the destination type recorded on an index. A signed device
snapshot lets the worker continue with the device's spelling until sync.
Recheck the current row and index in Postgres before applying a follow-up,
close, or linked write. The next submitted type change uses HQ's receiver
spelling. Deployment uses the existing case and receipt format. The submission executor locks
existing candidate declarations with the other schema locks and validates
new writes against the schema actually reached. Retyping leaves prior case
values available. An unlisted type takes only the form's own text properties.
The worker submission creates a case row, while the blueprint still owns all
schema declarations.

An only-if-changed write reads the value the signed device snapshot held
when the form opened. When a direct question holds a number and writes to
a custom text property, the case executor compares the old lexical value
with the typed answer using Core's number coercion. It renders the answer
as submission text for storage when the comparison finds a change.

The submitting device’s receipt keeps the spelling of a newly submitted numeric
leaf and the presence of an explicitly cleared child. The next form reads the
empty child as blank, including when copying it into another typed property.
A fresh HQ restore uses its own rules for blank external and location IDs. If
both owner spellings are submitted, Core reads the last physical leaf as both
`@owner_id` and `userid`. HQ applies the owner to its case column and stores the
custom `userid` in its property map. Preview uses the physical form order for the
receipt, including the question order in a several-case update.
For an owner update that reads the answer directly, including one on a
linked case, Core trims the submitted leaf. Postgres keeps the spelling
received by HQ and applies HQ's owner fallback for an explicit empty value.
An update of the linked case's name can read a separate trimmed answer.

For a Case Management registration, the initial owner and the answer
that assigns the case are separate leaves. A skipped answer leaves the
initial owner in place. A later calculation can read the update answer
including its spaces, even when Core trims the stored owner. In a Save
to Case create the owner belongs to the create itself, and an optional
second assignment belongs to its update. Use the planned placement on
the first run as well as the one recorded after publishing.

The older bounded opening has separate limits of 101 physical close effects and 256 KiB of compact selected-case data with direct indices and property types. A read-only bounded follow-up can select up to 500 records under the same byte limit. A bounded follow-up uses the same authorized opening and selection recheck and records the submission without case changes. It checks the projected bytes before the relationship lock and again with the selected cases locked. Each raw database projection is measured and returned in one SQL snapshot. The bounded path locks schema keys without reading raw validator documents and performs the unconditional status change after checking the locked row and stored schema. The receipt replays before recalculating the live budget.


An entry-supplied creation ID must be unused when the submitting transaction
runs. Check independently loaded rows and competing create allocations before
executing effects. The unique case insert handles IDs outside the loaded
rows. An exact retry returns its saved receipt before either check.

Referenced lookup tables are held `FOR SHARE` in UUID order after the store's
app authorization, relationship advisory, and schema locks. Lookup writers take
those tables `FOR UPDATE` before changing either definitions or rows, so all
operation conditions and values read the same pre-effect lookup generation.

An operation's condition is checked before its write conditions, and each write
condition is checked before its value is evaluated. A false write condition
preserves the existing property and skips the calculation unless the shared
update group also needs its result to decide relevance. All guards and
values keep their physical instance's bindings and run before effects under
the same app/Project advisory lock. An expression that fails as it executes
(a bound answer that is no number, a function Core fails) rolls back the whole
submission; device arithmetic raises no error of its own, since division by
zero answers as Core's binary64 division does. Operations compile
under the `casedb` reading, and a condition over a property the case lacks is
two-valued (`sql/CLAUDE.md`, "Two-valued predicates"): a negated or `!=`
condition holds for it, as the form's own evaluation on a device does. The focused real-Postgres
`postgres/__tests__/conditionalWrite.postgres.test.ts` checks both omitted and
executing calculations, including decimal inputs, numeric zero and failures.

For a property calculation over form answers that requires numeric conversion,
`submissionEnvelope.ts::evaluateBatch` binds the result computed from that
iteration's answers. `caseWriteNumberText` recognizes the same complete tree
at admission, writer inference and submission. Numeric questions keep their
validated value. A Hidden Value keeps its verified class. Text uses Core's
`FunctionUtils.toNumeric` in the worker's zone, including the platform's
day-number epoch. The calculation keeps binary64 intermediates until the
untyped case leaf is written. NaN writes an empty leaf, infinity keeps its
sign, and a false write condition omits the leaf. A fixed text column with a
trim guard (`external_id`, `location_id` or `hq_user_id`) first passes through
Core's `replace`. Its XPath string conversion spells NaN as `NaN`. A native
raw column has no such conversion.

When another operation reads a generated numeric update, Core reads the
wrapped value as a Double. Its XPath spelling can differ from the text
submitted for that update. For example, an untyped leaf can submit
`3000000000` and a later `string()` can return `3.0E9`. A bare copy keeps
the digits. A Boolean can submit `1` or `0` and still test as true or false
through successive copies. Keep each distinct from a number or Text that
submits the same digits. A conditional returns the selected value, so a
later comparison or calculation still uses its type. An empty leaf counts
as one node, and an omitted update as none.

`submissionEnvelope.ts::savedUpdateReader` projects a marked answer for
both its write and a later calculation reading the generated update.
An ordinary `untypedAnswer` must copy a calculated Hidden Value with its
verified answer class. A saved metadata leaf may also use an ordinary
question. A date contributes the worker's day. Text with the same clock
and offset keeps its spelling in the form and on the device. HQ normalizes
a timestamp on receipt after the form's calculations have run.

A case ID calculated in a repeat has both a stored ID and a value for
expressions that read the attribute. Keep both on the same allocation,
including for each selected case. A later link or change that names that
create uses its stored ID to locate the case. A direct reference to the
attribute in a calculation keeps its answer type. A lookup by ID returns
the text on the restored case, even when a number supplied the search key.
For a lookup with the ID and case type in one predicate, Core compares
each restored ID using the value's type. Numeric `317` can find `0317`,
whereas Text `317` needs that spelling. If both IDs match, the scalar
read fails before any change is saved. Keep this comparison on the
signed restore. The resolved ID still needs its ordinary access checks.

Each calculated update wraps its own result before another bind reads it.
This applies to arithmetic over earlier updates, direct copies and the
verified number in a Hidden Value. For example, dividing one by ten billion
in one update and multiplying that update by ten billion in another gives
zero. Core's `Recalculate.wrapData` made the quotient an integer before
`XPathPathExpr.unpackValue` read it. A fixed column's trim guard calls
`replace()` on the original XPath result, so the column holds text even
when the calculation returned a number. A shared row that only tests the
string for presence still writes the original value.

When a case name or shared external ID comes from a trimmed question,
the generated update and any later calculation read the trimmed sibling.
This also applies to Basic and Advanced case names. The question itself
keeps the worker's original answer. A native raw name or an unguarded
shared calculation still reads the original value.

Save only if changed compares the original answer before rounding the
generated update. A Decimal can therefore differ from the stored number
even if both submit the same digits. A saved property and a later read
of its update use the same comparison. A Hidden Value holding the number
7 leaves `007` unchanged, while the text `7` replaces it. A trimmed external
ID compares as text, so changing `007` to `7` still emits the update.
A Basic follow-up or close action saving a Whole Number or Decimal directly to the
case name, external ID or location ID compares the question as a number.
The answer `7` keeps an existing `007` when saving only changes. A later
calculation sees the same omitted update. The owner update compares the
absent `owner_id` child and submits the answer's text independently
of the current owner attribute. Fixed column length checks still apply.

For a form that updates several selected cases, the shared update group
tests each source independently of its write condition (`blankSavesNothing`).
A link always includes the group. Otherwise the group needs at least one
present source. Each shared row tests its own source first, even with a
link, and only a present source needs the row's condition. A failing source
rejects the whole submission. Empty text, an empty multi-select and a blank trimmed name
or external ID leave their rows out. Zero and false still count as present.
So do `number()` of a blank Text answer, division by a blank number and
`0 div 0`, because `string(NaN)` is `NaN`. A later calculation counts a
present row whose value wrapped to blank as one leaf and a missing row as zero.
When every write condition is false, a present group still submits an empty
update. Core's `CaseXmlParser.parse` and HQ's
`SqlCaseUpdateStrategy._apply_case_update` advance the modification time
without changing the properties. An omitted group leaves the time alone.

A child's relationship is its create's link, from the committed document:
the client cannot assert it, and the envelope persists the `parent` edge as
`child` or `extension` exactly like the XForm. An extension child case is an
operation's create with an `extension` link, persisted as `extension` like
every authored relationship; Preview's restore scope gives it to its host's
owner where the open action leaves it unowned (`-`), because a live host's
extensions are live (`sql/compileRestoreScope.ts`).

A generated operation's condition controls whether its block is submitted.
For an authored case change, a close condition independently controls its
close action. A present childless case block records the submitted case ID
in the receipt and advances the server-side timestamp of a separately
authorized existing row. It supplies no device patch. HQ can make an
untyped case when a childless block names an unknown id, so Preview
refuses that target. A direct ID on a childless block can name a row
outside the opening if the worker still has access to it. A typed lookup
that misses at opening produces a blank ID, which Core rejects even on a
childless block. A recognized empty update still loads the case and
advances the device timestamp. A signed opening that never held the case
refuses a recognized authored update or close.
The submitting device reads the time of its case block until it syncs.
The stored case keeps the greatest modification time that HQ has received.
A close keeps the time of its own block as the closure time. The signed
receipt carries the device value through navigation and replay.
Vellum only retains an update element when it holds properties, so the
runtime distinction alone does not make a physical empty update editable.

An authorized close by selected or allocated case ID needs only the case.
A previous block can calculate a type that has no schema in the app. The
close preserves the case’s property values and commits with the prior block
in the same submission.

A new case's conditional owner leaf is evaluated in the row that creates it,
against the immutable opening snapshot. An irrelevant owner expression is
never evaluated and that fresh case belongs to the submitting user. Group
defaults still apply to their separate HQ case actions.

**The operation program is also the external-data compiler-context boundary.** Its optional `lookupTableSchemas` binds `tableId → member → type` and the ordered row values granted to this worker at the app and Project boundary. Search, record lists, submissions and App Tests use the same row projection. A native restore can have rows without a Nova database identity. SQL evaluates the actual projected values. Preview derives the exact table ids from canonical lookup-reference occurrences whose carrier UUID belongs to the built form's operations, using the same committed blueprint that produced the program; a carrier-free program performs no definition read. `evaluateBatch` threads this one map into every condition, value, runtime target, write guard, and link target, and the schema-healing wrapper retries `applySubmission` with the same envelope object and map. Each signed evaluation statement binds and materializes a referenced table’s captured rows once, including the rich row content and restore order. The CTEs are local to that statement. SQL error diagnosis halves the ordered projection range until it can identify the first failing expression and its field bindings. Each probe includes only its own lookup sources. Later authorization and writes keep their ordinary live-table scope. It also threads the committed organization-level hierarchy: a fixed-place owner evaluates to the same UUID stored in `app_locations` and emitted as the fixture `@id`, while a reverse owner hop walks the selected case owner's live ancestor branch to the admitted unique destination level, choosing the destination only among the program's `workerPlaceIds` (the places of the worker's own `locations` fixture the entry opened with, as a device chooses; none resolves no owner; admission keeps at most one match, so no order is needed). Never fetch definitions or organization shape from inside individual expression arms or substitute a fallback type: lookup governance keeps referenced table/column identities and types stable, organization admission makes reverse hops scalar, and the submission holds its worker data and Project scope through execution.

A type-only retype keeps an existing text value verbatim in a destination integer or decimal property. JSONB already holds the lexical value. Direct reads, text columns and copies into text keep it. A numeric device read applies Core's numeric conversion to the stored text. Validation of an insert or an explicitly written property stays strict. On a retype or later patch only unchanged numeric-property strings from the locked row can pass through. This needs no row rewrite or schema migration. The HQ receiver and Core over its restore are exercised in `proof/editors/test_retype_retained_value.py`.

The additive migration `20261210010000_core_number_text` installs the PostgreSQL number formatters used by these reads. Apply it through the ordinary migration job before serving the new revision. It rewrites no case rows. During an application rollback keep the functions installed until every revision that calls them has drained. The migration's down step removes the calling function before its formatter.

Schema conversion keeps a cleared property present as `""` on a scalar or `[]` on a multiple-choice property. A missing property stays absent. Automatic recovery leaves an occupied key alone, including when a worker cleared it after dismissal. An explicit Put back archives the displaced answer, including a cleared value.

Recovery must preserve these strings. Before reverting to a version that casts numeric properties directly, check affected rows in a read-only transaction. Join `cases` to its active `case_type_schemas` on app and case type, expand `cases.properties` with `jsonb_each`, and find JSON strings whose corresponding schema property has type `integer` or `number`. A nonempty result requires a release containing the compatible reader and validator. Converting values to numbers would lose the original spelling and cannot recover `blue`. Replaying the already committed case transition is unnecessary.

Form case type changes and case schema edits are separate operations. A form's type change follows the native case transaction. A schema edit continues to use the authorized cast and parking lifecycle for the case properties it edits. `lib/domain/caseRetype.ts::planCaseRetype` describes declaration differences and supports the retained explicit Date overwrite placement.

**Schema drift after a derivation change is a scan-then-migrate.** Stored `case_type_schemas` rows converge to the CURRENT derivation only when an edit touches their case type — `classifyCaseTypeChanges` diffs prior-vs-prospective views that both already carry the new derivation, so a deploy that changes what schemas derive FROM leaves stored rows stale until `scripts/scan-schema-drift.ts` (read-only sizing) + `scripts/migrate-schema-drift.ts --execute` (per-property `retype` migrations — uncastable values park — then a plain re-sync per case type) run over the old data.

The drift report preserves current select identity through `x-novaDataType` and
compares owned property keys, including names such as `constructor`. Its legacy
enum recognition is diagnostic only: a repair still passes the writer's exact
canonical stored-schema decoder. Real Postgres scan tests cover type reporting,
JSONB key ordering, app scope, and additions/removals; versioned repair and
retirement remain covered by the schema-lifecycle tests.

Historical ordinary extension edges follow the same scan-then-migrate rule.
Before automations, ordinary parent writes always persisted `child`; advanced
case-operation links already persisted their authored relationship and may own
the same `parent` identifier, so a catalog-wide rewrite is forbidden.
`scan-case-parent-relationships.ts` classifies each current extension edge from
same-Project topology, durable ordinary-child receipts, any executed operation
touch, and ancestry mutations. The paired writer requires traffic cutover,
takes the app then relationship locks, reclassifies, and compare-and-sets only
`repairable-ordinary` rows. Unknown, operation-touched, catalog-changed, and
noncanonical rows remain loud refusals. Generic `CaseStore.update` likewise
requires an explicit relationship for every non-null parent assignment and can
repair a same-parent stale edge; it never preserves an old value or guesses
from the current catalog.

**One deliberate exception:** the connection layer's `getCaseStorePool()` (subpath `@/lib/case-store/postgres/connection`) is a runtime export the auth layer (`lib/auth.ts`, `lib/auth/db.ts`) imports so Better Auth runs on the SAME `pg.Pool` — one pool per instance is what keeps the connection budget (`enforceConnectionBudget`) intact. Do not route it through the barrel or "tidy" it back to tests-only; the pool-sharing the budget depends on is the reason it's exposed.

## Creation stamps — every insert path sets `opened_on` + `modified_on`

All insert paths (`insert`, the submission envelope's row creates, the
package-private bulk path the sample generator rides) default `opened_on` AND
`modified_on` to the insert's server time (`postgres/store.ts::creationStamps`),
mirroring
CommCare's case lifecycle. An explicit caller value wins.
Fresh restores take the opening and modification days from HQ's UTC wire
dates in every zone, on both platforms: Core's `DateUtils.parseDateTime` keeps
the date fields of HQ's `date_modified` text and moves only its clock, so
casedb's `DateData` holds the UTC day
(`proof/native/core/RestoredCaseDayRuntimeTest.java`).
An unsynced device retains its local submitted day for a newly created case's
opening date and for the last modification. The signed continuation retains
those date origins independently until a fresh restore replaces the row.
An authored opening date in a case change overrides the creation stamp.
HQ processes that leaf as an ISO calendar value or instant, while Core
parses a calendar day in the local case database. Preview retains both
outcomes in the signed receipt, which can distinguish an invalid local
opening day from an older row with no opening timestamp. A fresh restore
uses the received date. `update` and `close` re-stamp `modified_on`.

A saved case change’s `name` leaf goes to the HQ case name column after
its ordinary `case_name` update. On the device it remains a separate
property until the next restore. The signed patch carries the actual
device name and this property along with the case's other writes. The HQ
case row holds the received name and carries no extra `name` property
for this update.

## Case lifecycle is one storage operation

`CaseStore.close()` owns both halves of the built-in lifecycle transition:
it stamps `closed_on = now()` and `status = "closed"` together. Callers never
choose a close status; CommCare's `@status` vocabulary is the lifecycle value,
not an app-defined workflow stage. A retry over a consistent closed row is
idempotent. Re-closing a row left inconsistent by the former close path repairs
its status while preserving the original `closed_on` and `modified_on` event
times. Historical import and deliberate recovery/reopen flows use `update()`
and explicitly pair their intended values (for example,
`{ status: "open", closed_on: null }`).

The former preview path can have persisted closed rows whose status stayed
`open`. Deploy this invariant with the required one-off data choreography:
`scripts/scan-case-lifecycle-status.ts` (read-only sizing),
`scripts/migrate-case-lifecycle-status.ts` (dry-run, then `--execute` in an
explicit write-capable environment), then the scan again to zero. The repair
changes only `status`; it preserves the already-correct lifecycle timestamps.

## No preview mode — the running-app view shares the editor's rows

The running-app view reads the SAME `cases` rows the editor
inspects — no `InMemoryCaseStore`, no per-session lifecycle;
The builder's centralized **Case data** manager creates or replaces real rows;
replacement includes hand-entered and Preview-entered cases and requires an
explicit destructive confirmation. Replacing a parent case type preserves its
surviving children but atomically detaches them (`parent_case_id = null` and
removes the corresponding `case_indices` edges); it never cascades deletion
into another case type or invents random relationships to the new sample rows.

Automation matching is another read over these same rows, not an execution
runtime. `countCases({ automationCriteria })` composes the automation kind's
ordinary property criteria, case-update closed-parent criterion, and each
organization-backed location owner set into one tenant-bound SQL count and
always limits the outer case to `status = "open"`. Closed-parent relation walks
bind both sides to the store's app and Project. Structurally distinct setup-only
UCR/registered-custom criteria
and HQ server-modified age never enter SQL; `lib/automations/matching.ts` names
those omissions in the result. No case-store method updates a case, sends a
message, or advances a schedule on an automation's behalf.

Three property-comparison families bypass the generic expression compiler to retain HQ's
runtime value rules. **Equals / does not equal** compares the criterion only
with a stored JSON string. A JSON number `5` does not equal criterion `5`, and
numbers, booleans, objects, arrays, null, and missing values satisfy does-not-equal.
A parent comparison follows every depth-one `parent` identifier regardless of
child/extension relationship. A valid host comparison has exactly one possible
canonical extension: the app gate refuses host-scoped automation reads when an
advanced case operation can add another extension index to that case type,
because HQ leaves host ordering undefined. Historical rows can retain a second
extension after the operation that authored it is removed, so a count whose
matching criteria read the host returns both its match aggregate and an
ambiguity aggregate in one PostgreSQL statement snapshot. Any otherwise-visible open target row with
more than one distinct depth-one extension host refuses the count; closed rows,
held rows, other case types, other apps, and other Projects cannot trigger it.
The SQL resolver still chooses the canonical `parent` extension first, then
identifier and target order, as a total defensive behavior for documents and
queries outside that authoritative Preview count; no reported count depends on
that ordering. Missing relations do not match either comparison,
while a missing property on an existing related case matches does-not-equal as
HQ does. **Has value / has no value** treats a string containing only Python
`str.strip()` whitespace as blank while non-string JSON scalars have a value,
including through case-update parent/host relations; a missing relation has no
value. The SQL uses that explicit Unicode trim repertoire rather than
PostgreSQL's locale-dependent POSIX whitespace class.
Alert regex uses
HQ's beginning-anchored behavior and evaluates stored strings only; it never
casts a number or boolean to text. PostgreSQL evaluation runs under C collation;
the admitted pattern is lowered to absolute-start ARE syntax, unescaped dots
outside classes exclude LF, and `$` accepts absolute end or exactly one final
LF. PostgreSQL's newline-sensitive modes are not used because they would also
change negated-class behavior that Python leaves alone. Closed-parent is fixed to the standard
depth-one `parent` child index accepted by HQ's setup form. A location clause
is one exact owner-id set derived before the query from the selected place,
its requested descendants, and personas whose primary place is in that set;
the SQL layer combines it under the same ALL/ANY operator and does not read the
organization store independently.
**Day-offset date comparisons** use this same automation-specific relation
resolver rather than the generic identifier path. `parent` follows the
depth-one `parent` identifier regardless of relationship; `host` follows the
same sole-extension contract and defensive resolver used above, so a child
link merely named `host` cannot match. HQ converts every resolved datetime to its own calendar
date before adding the signed day offset. Nova therefore takes an ISO value's
leading `YYYY-MM-DD` component (preserving an explicit offset's authored day),
truncates standard UTC timestamps in UTC, and compares UTC today as a date; it
never preserves the time of day or lets the Postgres session timezone shift it.
An automation criteria group is never dropped merely because every locally
evaluable collection is empty: the SQL lowering preserves Python/HQ's boolean
identity exactly, so `ALL` of zero local criteria is true and `ANY` of zero is
false. Setup-only omissions remain named separately and never turn empty `ANY`
into an all-open count.

## Tenant scoping is structural — `(app_id, project_id)`; `owner_id` is a second axis

Case data is shared at **Project** scope. Every tenant-bound
`CaseStore` carries a Project id resolved (and membership-gated) at
the request boundary; `withProjectContext(projectId, actorUserId, ownerId)`
is the construction path, and every read/write internally adds
`WHERE project_id = <bound>` so a new method inherits the filter
automatically. The compiler stack (`./sql/`) handles the JOIN-side
`project_id` filter on every `cases` row inside relation walks (see
`./sql/compileRelationPath.ts`); `PostgresCaseStore` owns the
outer-scan filter on every method. The two halves combine to make
cross-Project reads structurally impossible.

The request gate is only a read optimization, never a write authority. Every
actor mutation reauthorizes inside its own case transaction in this lock order:
`apps FOR SHARE` → shared membership gate + exact membership row → relationship
advisory lock → all involved `case_type_schemas` rows in sorted order → case
rows. The transaction rejects a store whose bound Project no longer matches
the freshly locked app. `update` first discovers immutable `case_type`, then
takes the schema lock and re-reads the row `FOR UPDATE`; registration locks all
primary/child schemas before its first insert. Restore, dismiss, replace,
close, populate, and reset use the same fence. Parked-value replace updates the
case and archives the review entry in one transaction.

`owner_id` is the **CommCare case-owner** — a SEPARATE axis written
on every insert. Worker and location assignments use it to seed the device
restore described below. It is never a tenant filter and
never to be repurposed/dropped. The two axes are orthogonal:
`project_id` (tenant / sharing) × `owner_id` (case ownership).

Case submissions record the modifying worker in `cases.modified_by`. A dependency
can reach a worker without having an assigned owner. HQ’s restore uses that case’s
last modifier as the effective owner. Preview uses it for the restored owner and
inline result owner. Submitting a block for an unassigned case gives the persisted case to the submitting worker. A device that already holds the case keeps its previous owner until sync unless the block changes it. An active empty `userid` leaves an empty child and
owner attribute in that device's case. An unrelated submission preserves the
restored lexical owner, including a previously stored decimal such as `7.0`.
Writing `case-id` creates a child whose value is the actual case ID, including
any surrounding spaces. The next form sees these device changes before sync.
Case filters, signed form writes and save-only-if-changed comparisons read Core’s restored text. The SQL restore population still follows assignments and
links. The nullable column is added to the live ledger and existing app-test
namespaces before application rollout. Older receipts and historical rows can
lack a modifier. Recovery preserves the recorded identities and leaves unknown
history empty. A fresh close updates the closing time and modifier even when
the case is already closed. A replay of the same receipt returns the original
outcome and preserves intervening edits.

The migration also installs the immutable `public.nova_device_decimal_text`
function before rollout. SQL reads, case-list choices, and form preloads render
numeric JSON according to the stored case type’s decimal declaration. Case
list rows and relations read their declarations in the same database snapshot
as their values. SQL numeric comparisons use the stored numeric value. The
owner attribute and the `userid` child use the same restored text, including
space-separated values from a multiple-choice property. Text
copied from a case keeps its spelling.

When Core’s `date()` reads a restored case leaf, its text uses JavaRosa’s
calendar syntax. For instance, a saved `2024-01-02T01:00:00Z` yields
January 2 at the case date boundary. The offset moves its clock. PostgreSQL’s
own date parser accepts terms such as `tomorrow` that Core refuses, so the case
SQL compiler parses the selected text with `public.nova_device_date_parts`
(`sql/compileExpression.ts::compileCaseCopiedClock`). It returns the written
calendar date, the clock and any offset as Core’s `DateUtils.parseDateTime`
reads them, and fails text Core cannot convert with SQLSTATE `22007`. The
compiler moves an offset-bearing clock into the viewer’s time zone and copies
it onto the written calendar date. `public.nova_device_date_text` returns only
that function’s calendar date; no compiled read calls it, and the case-store
tests hold Core’s refusals through it. An actual number still takes the
device’s epoch-day path. Migration `20261210005200_device_date_text` installs
both date routines, and `20261210005100_device_decimal_text` the decimal
printer, before the application rolls out; neither changes case rows. An
application rollback can retain all three routines and the modifier column.

### Device functions that fail run per row

A device function that fails on a value an author can write is `VOLATILE`
(`20261211032000_device_raising_functions_per_row`, whose
`RAISING_DEVICE_FUNCTIONS` names them: the text argument, `selected-at`,
`sort-by`, `join-chunked`, `checksum`, `id-compress`, `weighted-checklist`,
`json-property` and the date parser with the SQL function over it). Postgres folds an
`IMMUTABLE` call whose arguments are decided before the query runs, a bound
parameter included, while it plans the statement, and evaluates a `STABLE`
one while estimating a comparison with a column or as a filter checked
before the first row; only a `VOLATILE` call waits for a row. A device
evaluates a case list's filter, columns and sort keys per case, so a list
with no cases is empty even where a call fails for every case. Every other
device function keeps `IMMUTABLE` and raises only for an operation or a byte
length the compiler never passes, or, for `nova_device_utf16_text`, a U+0000,
which only `json-property` produces (from a `\u0000` escape). Postgres text
cannot hold it, so there a list with a case fails where Core answers; a list
with none is empty, as `json-property` is `VOLATILE`.
`json-property` reads org.json 20251224's permissive grammar, the version
commcare-core pins (`20261211026000_case_json_property.ts`, mirrored by
Preview's `lib/preview/xpath/javaRosaJson.ts`): a `\u` escape's four units read
as `Integer.parseInt(s, 16)` reads them (a sign, any BMP decimal digit, full-width
letters), a number's digits as `BigDecimal` reads them (any BMP decimal digit),
and a comma right after a separating comma ends an array. Containers nest on an
explicit stack, so no depth costs Postgres stack. Both readers answer
`lib/preview/xpath/__tests__/orgJsonPropertyVectors.ts`, whose answers are the
pinned jar's.
A list filter condition that reads nothing of the listed case runs once
before the first row whatever its functions' volatility, so the list and count
reads compile the filter through `sql/compilePredicate.ts::compileListFilter`,
which evaluates such a condition per row.
None of the volatile functions may back an index, a constraint or a generated
column, which Postgres requires to be `IMMUTABLE`: a function that must back
one keeps an `IMMUTABLE` body that answers every value, and the failure
moves to a `VOLATILE` function that calls it.
`postgres/__tests__/raisingFunctions.postgres.test.ts` holds the three
classes to what each does, every failing family to an empty list and a
failing one, the catalog's volatility to this list, and the list read to its
tenant index with the functions evaluated per row as with them folded.

### Ordered Preview selections

Preview marks a device sort key with `normalizeSort` when Core reads it
through `AsyncEntity.evaluateSortData`. `postgres/sortKeys.ts` removes
the Combining Diacritical Marks block after NFD before testing for blanks
and applying the comparator. The terms read the selected value, so every
draw is still shared with the quick filter. The raw field fallback, the
case ID used for paging and HQ's Search request order stay unchanged.

A running case list can materialize its complete ordered population as
`preview_case_selections` and `preview_case_selection_items`. The insert uses
the same case-store predicate and worker scope as the list. The worker can
select individual records or send one page of choices at a time. A page size
sets the transport window. The document supplies the maximum for the whole
selection.

A sealed selection has an immutable revision. The opening signature binds
that revision and the selected rows' order to the app, Project, actor,
authentication session, worker, Preview run, menu, and blueprint revision.
The browser can submit the signed opening without including its record IDs.
A compatible form link uses the same seal. The opening checks both the
committed destination and a receipt for the submitting form, with the same
document and worker session.
Under the case-write transaction, the store verifies the seal, current
selected parent relationship, and selected row types and restore membership
before applying effects. A receipt replay can return after the selection
expires. Expiration removes the header and its rows. The maintenance job can
reclaim expired selections without reading active ones.

The migration adds the two tables without converting persisted apps or case
rows. The case-store migration and privilege convergence install the tables
and grants before the serving revision uses them. An application rollback can
leave the tables in place so expiry and investigation can finish.

### Restore scope — ownership seeds a fixpoint, it does not filter

`QueryArgs.restoreScope` narrows a read to what one worker's device would
actually hold. It is NOT `owner_id IN (…)` and cannot be written as one:
CommCare's restore takes a FIXPOINT over the case-index graph that ownership
only SEEDS (`casexml/apps/phone/data_providers/case/livequery.py::get_live_case_ids_and_indices`),
so an owned child pulls in its closed parent, that parent pulls in its own open
extensions, and a closed HOST kills its extension chain. `sql/compileRestoreScope.ts`
is the rule, carries the citations, and is pinned against all 45 graphs of HQ's
own `case_relationship_tests.json` — the oracle is that FILE, not `livequery.py`'s
module docstring, whose eighth example the pinned fixtures contradict.

**One statement declares its CTEs once.** A Kysely creator that carries a
`WITH` (the device overlay, the restore closure, a Search's sealed results)
puts it on every query built from it, so a subquery built from it declares
the `WITH` again: the overlay's patch bound again with its JSON, the closure
computed again, and under `UNION ALL` SQL Postgres refuses (an any-relation
walk printed `union all with recursive ...`). So each read has two handles
(`sql/statementDb.ts`): the statement handle starts only the outermost
statement, and every subquery is built from its `WITH`-less twin, which reads
the CTEs by name. A compile context's `db` is that twin's type, `SubqueryDb`,
and `subqueriesOf` is the one way to get one: it gives a plain handle back as
itself and a registered statement handle's twin, and refuses an unregistered
handle that carries a `WITH`. A handle that declares CTEs registers through
`withDeviceOverlay` (the overlay, over a plain handle) or
`withStatementCtes` (more CTEs over a handle, keeping its twin and its
overlay keys: the restore closure's `creator`, a Search result's sealed
results). A subquery derived from a builder the statement handle started
(the case datum's rank in `buildCaseSelect`) is placed with
`postgres/sortKeys.ts::withoutCtes`. `postgres/__tests__/deviceRestorePlan.postgres.test.ts`
holds every overlay statement it reads to one `__nova_device_patch` and no
patch parameter bound twice.

**Over the device overlay every hop is read by key.** A device's reads after a
submission (and a worker with no saved record) run over
`postgres/deviceCaseRead.ts::withSubmittedDeviceCases`, which shadows `cases`
and `case_indices` with views: the table's rows plus the device's own, the
patch sent once per statement in the one-row `__nova_device_patch`. Both views are
`NOT MATERIALIZED`, so a set read of them (a list's rows, a hash join) reaches
the tables once. A per-row read of them does not stay small: a key pushed into
a view reaches the table's index but scans the device's whole patch, and a join
inside a per-row subquery can be planned as a scan of the whole view for each
row (a parent column on a 3,000-case list read 12 million rows). So every
per-row hop over the overlay reads through `DeviceCaseKeys`, the table's rows
by index and the device's by a key of the patch: the restore closure's edges,
hosts and next cases (`sql/compileRestoreScope.ts`) and every hop of a relation
walk (`sql/compileRelationPath.ts::keyedHops`, whose first hop reads from the
anchor, so a walk is joined `LATERAL` or read in a correlated subquery). Both
find the keys from the handle (`deviceCaseKeys`), which every handle of the
statement shares. A Search reads the plain tables, never the overlay (a device
patch with a Search population is refused); the one read that holds both is
a Search result's Details (`store.ts::withDetailPopulation`), whose sealed
results are declared over the restore's overlay handle, so the searching
worker's hold (`searchPopulationHeldBy`) reads the device's cases by key too;
`deviceRestorePlan.postgres.test.ts` holds each repeated scan of the patch in
that read to the rows under one key.

**The restore closure walks round by round, reading each round's edges by
key.** `sql/compileRestoreScope.ts` walks the graph as HQ's own `livequery`
does. The walk's rows are the cases it reached, one each, and `UNION` keeps a
row only the first time a round reaches it, so each round's rows are the cases
new to it and the walk ends on any graph. A round reads the edges of all of the
previous round's cases at once, from one array (a window over the round's
rows, since a recursive term may not aggregate its own rows), and the walk
starts from one array too, which keeps Postgres's estimate of each round
small. A live case's edges are read in two directions, UP by its own
`case_id` and DOWN to its extensions by `ancestor_id`, each an equality an
index leads with, as HQ's `get_related_indices` splits the same walk; the
down read has its own index of extension edges
(`migrations/20261211033000_case_extension_hosts.ts`), so a household that
holds most edges as children does not make Postgres scan the edge table once a
round. Three shapes were measured and rejected. A walk that looked up each
reached case's edges with one OR across `case_id` and `ancestor_id` gave
Postgres no key: where one household held every edge it estimated each lookup
as the whole table and scanned the edge table once per live case (9 million
rows and 1.3 s for a 3,000-case household). The same walk with a forced keyed
lookup per case is planned from Postgres's estimate of a recursive query, ten
times its first round at each level, and its estimated cost crossed the JIT
thresholds of a 60-case restore, which then spent 400 ms compiling. A walk of
one row per round that carried every case reached so far in that row cost the
square of a chain's length, one round per link (73 MB of temporary files and
1.7 s for 3,000 links).

On the plain tables Postgres plans a join to `unnest(round.frontier)` for
ten keys. A chain needs just one, so on a 2,000-edge table the join chose
a full scan in each of 1,996 rounds, reading 3,992,000 rows in each of the
three directions. The chain on a 3,000-edge table got indexed reads.
`frontierEdges` states the upper bound on each key's one-based position,
`cardinality(round.frontier)`. Postgres estimates three keys for that
bounded scan and still sees one join for the whole round. A household
that holds every extension can read the whole table once for the round.
A separate per-key arm for narrow rounds pushed a 3,000-member restore
over the JIT threshold even when the wide round ran only the set join.
The device overlay keeps its keyed reads at every width. Each far case
still has to belong to the app and Project.

`postgres/__tests__/deviceRestorePlan.postgres.test.ts` holds restores linear
in the tenant and the patch: over the device overlay, a list over a device
holding 300 unsynced rows and a parent column over it; over the plain tables,
linked parents, hosts and extensions, a household with 3,000 children and one
with 3,000 extensions, a Search's related cases over such a household, chains
of 3,000 children and of 3,000 extensions (no temporary files), chains of
60 and 300 cases beside another worker's 3,000-child household, eight
unrelated cases beside a household of 3,000 extensions, and a
60-case restore planned under the JIT thresholds. Without the extension
index the 60-case chain scans the household every round. At 300 cases
Postgres can still use the general ancestor index. An App Test's
copy of the edge table carries the same two keys by `ancestor_id`
(`nova_create_app_test_namespace`), and
`__tests__/appTestNamespace.postgres.test.ts` holds a 3,000-case chain there
beside a 5,000-child household (a copy without the keys read 5 million rows
for a 1,000-case chain alone). On tables with 1,000, 2,000, 3,000 and 5,000
edges the device test holds the same restored identities and a bound on rows
read across a wide household, deep chains of children and extensions, and a
chain that reaches a household, with links outside the tenant at every size.
`sql/__tests__/compileRestoreScope.generated.postgres.test.ts` holds the
closure's membership to the rule, written out in TypeScript, on generated
graphs over the plain tables, Search seeds and the device overlay.

A walk from a Search result's Details reads the cases that Search delivered
(`postgres/store.ts::withDetailPopulation`: `detail_result_cases`,
`detail_result_indices`). Postgres holds no statistics or index for them, so
each hop reads by key there too, from the one-row `detail_result_keys`
(`compileRelationPath.ts::SEALED_RESULT_KEYS`), and keeps a row only if the
Search delivered it (`store.ts::onlyDeliveredCases`, a set the plan hashes
once). `postgres/__tests__/searchDetailPlan.postgres.test.ts` holds a count over
3,000 delivered children linear in the delivered cases.

**The closure is gathered once per statement.** The outer scan of a read keeps
`RestoreScopeQuery.restrict`, a membership Postgres may turn into a join so a
small closure drives the read of a large tenant by index. A `cases` source read
once per row of another read (a relation walk's hops, a chosen case, a worker's
record: the compile contexts' `restrictToRestoreScope` and
`restrictWorkerToRestore`) takes `restrictEachRow`, which looks the row up
among the closure's ids, gathered once for the statement as the keys of one
object. As a join, or as a subplan Postgres declined to hash on the closure's
estimate, the membership scanned the closure once per row, on the plain tables
as over the overlay.

**A claim is a row.** A search's claim is a `commcare-case-claim` case the store holds
(`CaseStore.claimCases`): open, owned by the worker, with a `host` extension index to the chosen case, so
the fixpoint's ordinary rules make it and its host live. `releaseClaims` closes a worker's claims, and a
sample-data replace deletes the claims of the hosts it deletes. `sql/__tests__/restoreScopeClaims.postgres.test.ts`
holds it over HQ's graphs with a real claim row.

**A search reads past it.** `QueryArgs.searchPopulation { heldBy }` is HQ's
case search population (`case_search/utils.py::CaseSearchQueryBuilder._get_initial_search_es`):
every open case of the type in the bound Project, bound by no restore. A read
carries `restoreScope` or `searchPopulation`, never both (a compiler
invariant). `heldBy` is the searching worker's restore, and each returned row
says, from the same statement, whether that restore holds it (`heldOnDevice`),
so a caller claims only the cases the worker's device does not hold. A count
with a search population reads the open cases.

`QueryArgs.parentCases` / the case-type arm of `CountArgs.parentCases` is a
separate running-menu constraint: an ordered, unique set of at most 100 parent
ids plus its declared case type. One id is the ordinary parent-first flow;
several produce the union of direct depth-one non-extension children.
`SelectedParentCases.index` is the named index an advanced chain's list step
reads: absent, a child is linked to a selected parent through any direct index
that is not an extension (HQ's basic `[index/*[not(@relationship='extension')]=…]`);
present, a child is a case whose index of exactly that identifier names a
selected parent, whatever its relationship (HQ's advanced
`[index/<identifier>=…]`, `suite_xml/sections/entries.py::get_parent_filter_by_ref_id`),
one more condition on the index row's identifier in the same statement. The SQL
first proves the COMPLETE parent set belongs to the same app and bound Project
and has the declared type. Any missing, foreign-Project, or wrong-type member
makes the whole constraint false, so a crafted partial set can never widen or
silently reinterpret the child population.

Four things about it that are load-bearing:

- **Absent means the whole tenant, and that is a contract rather than a
  default.** Authoring surfaces — the case workspace, sample data, the rename
  preflight, the automation sweep — read the tenant because none of them is
  standing at a device. Only the RUNNING preview passes a scope, and only for
  what a device holds (a browse list, the device snapshot, a form's preload,
  the persistent tile). A search's Results, and the cases chosen from them,
  pass a search population instead, because HQ's case search reads the
  Project's open cases of the type, not a restore. `loadCaseDataAction`
  serves both, which is why it takes an explicit `deviceScoped` argument
  instead of deriving one.
- **Relation walks carry it too.** `whereVisible` applies the hold and the
  restore together at every walked `cases` row, and `relationPathContextFrom`
  is the ONE place the walk's context field list lives. Scoping only the outer
  scan leaves a list faithful at the top level and wrong one hop down, where
  nothing on screen reveals it.
- **The CTEs attach to the OUTERMOST statement only.** A Kysely creator carries
  its `WITH` clause into every query built from it, so handing the CTE-bearing
  creator to the compile context gives each leaf subquery its own copy of the
  closure. The compile context takes the plain handle.
- **The hold is an outer filter, never a graph filter.** A held case stays out
  of the list and still relays liveness, because restore membership is a fact
  about the device and parking one property value must not drop a whole
  extension subtree from view.

**Open means "not closed", never `status = 'open'`.** `cases.status` is
nullable with no database default and optional on insert, so a great many rows
carry NULL and equality silently erases every one of them. Every lifecycle
read is `is distinct from 'closed'`. The direction of the mistake decides how
bad it is: in the automation host-ambiguity probe — which exists to REFUSE a
count it cannot resolve — the miss fails OPEN and lets the count run on an
ambiguous population.

**The bound store carries two identities, and they are not
interchangeable.** `withProjectContext(projectId, actorUserId, ownerId)`
binds `actorUserId` — the Nova member — as the identity EVERY
authorization fence keys on, and `ownerId` as
the CommCare worker whose `owner_id` new rows carry and whom
`acting-user` resolves to. Previewing as a persona is exactly this split:
the worker is a persona UUID, which is authored blueprint content, while
the signed-in member still authorizes; previewing as the member passes the
same id in both slots explicitly. `requireActorUserId()` and
`requireOwnerId()` are separate on purpose — collapsing them would let an
app choose whose data a request reads. The constructor is the trust boundary:
every supplied Project, actor, and owner identifier must be a nonblank string
before a query builder can exist, so `undefined`, blank, and forged selectors
cannot fall through into an ownerless or unauthenticated query. Persona selectors
never cross this boundary directly; the authorized committed-blueprint resolver
turns one into the explicit actor/owner pair first.

`CaseStore.count` also has an owner-wide arm used by persona removal. It counts
every retained row for `(project_id, app_id, owner_id)` across current and retired
case types and includes held rows when requested; it deliberately requires no
materialized case schema because `owner_id` is a reserved scalar. The builder
does not enable persona removal until that exact count succeeds, and a retry
re-runs the same authorized snapshot flow.

**Schema row work is the deliberate app-scoped exception.** `applySchemaChange`
(the `SchemaCaseStore` slice, built by `withSchemaContext()`) and guarded
case-type retirement migrate or fence
EVERY member's rows of an app's case type, so their per-row
migrations filter `(app_id, case_type)` ONLY — no `project_id` /
`owner_id`. The store binds no actor or construction-time Project, but every
standalone schema mutation starts with `apps FOR SHARE`, rejects a missing or
deleted app, and holds the app's current Project placement stable through its
schema/data transaction. Hard schema deletion exists only as the package-private
`PostgresCaseStore.purgeSchemaForMaintenance` escape hatch used by maintenance
tests; neither public store interface nor `withSchemaContext()` exposes it, so
ordinary consumers cannot erase the archived contract or its sequence fence.
Explicit case-property rename composes its
schema/data migration directly into the guarded writer's already app-locked, authorized
transaction.

**Re-tenanting is the second, narrower exception — `retenant.ts`.**
Its transaction-injected primitive rewrites `cases.project_id` only from the
app-locked, Project-authorized move and same-Project recovery transactions in
`lib/db/apps.ts`; it has no standalone connection-owning wrapper or package
barrel export. A cross-Project move updates cases before the app Project flip,
then commits both on the same physical transaction with blueprint and thread
media remap, presence purge, the migration batch, and notifications. The
deferred composite cases→apps FK permits that intermediate order while making a
split committed placement impossible. Exact same-Project recovery takes the app
lock, derives the fresh app Project rather than trusting a caller value, and
uses the same primitive as a case-only repair; it writes no migration row and
purges no presence. Only `cases` carries `project_id`, so that update is the
complete case-store portion of either transaction.

## Typed error contract

User-domain errors (`./errors.ts`) carry `instanceof` discrimination so routes map them to typed result arms. Non-obvious rules: `CaseNotFoundError`'s message deliberately does NOT distinguish "outside the bound Project" from "never existed" — tenant boundaries stay structural, never message-leaked. `CasePropertiesValidationError`'s structured `failures` surface in the response body, but the `(appId, caseType)` pair stays server-log-only. All classes use `readonly name = "<ClassName>"` initializers so the literal name survives bundler transforms. Every other throw in the package is an internal-invariant violation using the formatters at `lib/domain/expression/errors.ts`.

## TypeScript validates writes — there is no in-database trigger

`PostgresCaseStore.insert` and `PostgresCaseStore.update`
validate the candidate `properties` payload against the case-
type's ACTIVE JSON Schema (the row in `case_type_schemas` with
`is_active = true`) via `ajv`
BEFORE the write reaches Postgres. The schema row is fetched on
demand and the compiled validator is cached per
`(appId, caseType, schemaContent)`. Numeric strictness stays enabled even
though AJV permits annotation keywords: `NaN` and infinities are refused
before JSON serialization could turn them into null. This includes numeric
JSON tokens such as `1e400` that overflow JavaScript during parsing. The same
validator configuration owns parked-value and cast conformance.

`update` merges the patch over the row's existing document and,
before validating, SHEDS inherited keys the current schema no
longer declares: any key in a row but not in the stored schema is
provably an orphan (every write validated against the then-stored
schema, so a fresher-than-schema key cannot exist), left behind by
a property removal. Shedding with
the write is what keeps orphan-carrying rows writable instead of
failing `additionalProperties` forever. Only the INHERITED half is
shed — an unknown key in the caller's PATCH is still a validation
error. CommCare form submissions keep inherited keys outside the app's
catalog when they update a case. The write validates the properties it
names and preserves other leaves, including ones written by another app.
An explicitly blank property still replaces its previous value.

The API route is the trust boundary; the database is internal.
There is no in-database trigger and no `pg_jsonschema` dependency
— Cloud SQL doesn't allowlist that extension and the validator
we already have in TypeScript lives at the right layer for our
architecture.

## `applySchemaChange` is one atomic transaction

Case-type removal uses the sibling lifecycle operation rather than
`applySchemaChange`: `classifyCaseTypeChanges` emits `retire`, and
`applyBlueprintChange` marks the schema row inactive inside the SAME guarded,
app-locked transaction that persists the Blueprint removal. Existing case rows
and parked values remain untouched. The inactive row retains the last active
JSON Schema and the removal's `mutation_seq` in `retired_seq`; the generated
`is_active` column is exactly `retired_seq IS NULL OR synced_seq > retired_seq`.
Normal validation treats an inactive row as absent, while a later
higher-sequence reactivation diffs from that archived contract and runs the
ordinary transition migrations. Because lifecycle is sequence-derived, a
previous application revision that advances `synced_seq` also reactivates
correctly without knowing the new columns. A delayed sync below the retirement
sequence no-ops, and an equal-sequence sync may retry only an already-active
row—never reactivate an inactive one. Historical orphaned active rows use the
required scan-then-migrate pair:
`scripts/scan-case-type-schema-retirement.ts` (read-only, supports `--prod`) and
`scripts/migrate-case-type-schema-retirement.ts` (dry-run by default,
`--execute --confirm-old-revision-drained` to write). Execute the backfill only
AFTER the new revision has 100% traffic and every old-revision request has
drained: the previous binary can remove a case type without writing
`retired_seq`, so a pre-cutover pass cannot close the compatibility window. The
writer performs its own post-write zero-finding verification; follow it with the
standalone zero-finding rescan. The audit also reports inactive current types.

The production writer is not a human `--prod` connection: those IAM users are
read-only. The explicit Docker `maintenance` target bundles
`case-type-schema-retirement.cjs` and `schema-drift.cjs`. Provision
`commcare-nova-case-type-schema-retirement` with the immutable maintenance
image using `scripts/infra/manage-deployment.py job`; ordinary deployment does
not refresh this Job. For an old-writer cutover, first verify 100% new-revision
traffic and wait for requests from the incompatible revision to drain (the
conservative bound is `cloudRunRequestSeconds` in the runtime manifest).

```bash
python3 scripts/rollout/deploy-cloud-run.py --execute-job \
  --project=commcare-nova --region=us-central1 \
  --job=commcare-nova-case-type-schema-retirement \
  --image="$NOVA_MAINTENANCE_IMAGE" --wait-seconds=3060 \
  --execution-arg=case-type-schema-retirement.cjs \
  --execution-arg=--execute \
  --execution-arg=--confirm-old-revision-drained
npx tsx scripts/scan-case-type-schema-retirement.ts --prod
```

The Job's stored args are dry-run only. Every write invocation goes through
`deploy-cloud-run.py --execute-job --image=...`: it proves the Job generation,
immutable image, authority and template, submits the Job etag once, and verifies
the immutable Execution snapshot plus every task. Explicit `--execution-arg`
values supply writer flags and the per-run drain acknowledgement. The scanner
includes derived worker case types as current storage, even when absent from
the authored catalog.

If the scanner reports an inactive current type, first run the same fenced
executor with `--execution-arg=schema-drift.cjs` and
`--execution-arg=--execute` (append `--execution-arg=--app` plus the app id for
an app-scoped repair), then run the retirement command and the read-only
production scan again. The scanner prints these exact target-preserving
commands; do not substitute a bare local writer or plain `gcloud run jobs
execute` command after a production scan.

### Schema migration (one Kysely transaction)

1. **Schema sync** — read the stored schema row (`FOR UPDATE`, so
   concurrent syncs of one type serialize), regenerate the JSON
   Schema via `caseTypeToJsonSchema`, and UPSERT into
   `case_type_schemas`.
2. **Per-property transition detection** — on every WINNING sync,
   `detectPropertyTransitions` diffs the stored schema against the
   derived one and classifies every same-name property whose
   validation semantics changed into two migration families, both
   run in the SAME transaction as the schema write (so the schema
   row and the row population can never disagree, whichever caller
   synced — the guarded post-commit sweep, genesis materialization,
   point-of-use heal, and drift scripts):

   - **String↔array flips** (the select single↔multi conversion):
     the TOTAL reshape — string scalar → one-element array, array →
     space-joined string (XForms convention) into an UNCONSTRAINED
     string target. A present empty scalar becomes an empty array,
     preserving the submitted leaf. An absent value stays absent.
     No value can fail these.
   - **Retypes** (everything else — a `format` keyword appearing or
     changing, string→integer, array→date, numeric→array): each
     row's value attempts `tryCastValue` into the new type; an
     uncastable value PARKS (`parked_case_values`) with its key
     dropped, and the row STAYS. A value the cast keeps keeps the text a
     worker reads, in every direction between text, the two select types,
     whole numbers and decimals: a string target stores the restored text
     of the old declaration (a decimal's `43` becomes `"43.0"`, its `1e7`
     `"1.0E7"`), and a number target stores a number exactly where the new
     declaration reads that number as the same text (a whole number's `7`
     reads `7`, a decimal's `7.0`; so a text `"30"` becomes `30` under a
     whole number, and a decimal's `42` parked as `"42.0"` returns to `42`,
     `numberReadAs`). Anything else keeps its spelling as a retained
     number leaf: a decimal's `7` retyped to a whole number stores `"7.0"`,
     a text `"007"` stores `"007"`, and a whole number's `7` retyped to a
     decimal stores `"7"`. A whole-number target still sets aside text that
     names no whole number within int4 (`exactWholeDecimal`: `7.25`,
     `1.0E21`, `blue`), and a decimal target text that names no number;
     text a whole-number declaration already held moves to a decimal as is,
     so that retype never sets a value aside (`castCanFail`). CommCare keeps
     a case property as text (`commcare-core Case::getPropertyString`) and
     reads it as a number only when an expression asks
     (`FunctionUtils::toNumeric`: Java-trimmed, digits, `-` and `.` only,
     else NaN; a whole-number sort truncates through `FunctionUtils::toInt`,
     `EntitySorter::applyType`). Every SQL numeric read already parses the
     stored text that way (`sql/coreSortNumber.ts`), so a retained leaf
     orders, filters and computes as the device does, and a value that was
     always a number reads exactly as before. Values an earlier retype
     rewrote (a decimal's `7` stored as a whole number's `7`, a text `007`
     as `7`) cannot be recovered: the text is gone, and no migration
     invents it. A typed decimal admits finite native answer text and
     legacy JSON numbers. Identity widenings
     (temporal/geopoint→text OR →single_select,
     text⇄single_select — the select's authored type survives via
     the schema generator's required `x-novaDataType` annotation)
     rewrite no rows — every stored value
     already conforms — but still count as type transitions for the
     closing restore step below. Fixed physical indexes contain no property
     casts and require no rebuild when a property changes type.

   Without this step, a regenerated schema would strand every
   pre-transition row: merged-document write validation rejects
   the old value on the row's next write of ANY property. Row
   writers serialize against the transition via the schema-row
   `FOR SHARE` their in-transaction validation holds (contract on
   `getValidator`; uniform lock order: relationship advisory →
   schema row → `cases` rows), so no write validated against the
   old schema can land after the detection's scan.

   Every park captures its transition (`from_type` / `to_type` — a
   narrow-options park carries its select type on both sides), and
   the winning sync's closing auto-restore (step 4) runs for
   every property whose declared TYPE changed in the sync —
   detected flips, retypes, AND identity widenings (a date→text
   convert-back rewrites no rows but is exactly the transition its
   parked values wait for) — while skipping DISMISSED entries: the
   review surface's soft archive (`dismissed_at`) means "reviewed,
   chose not to restore", so a later convert-back doesn't resurrect
   them. Same-type syncs stay out of scope so a deliberate
   narrow-options flush isn't undone by the next unrelated edit.
   Every stored-schema consumer first runs the same exact canonical
   decoder: the top-level object must contain only Nova's three schema
   keys, and every property declaration must equal one
   `schemaForDataType` shape byte-for-shape. The decoder owns the
   resulting type tokens, so text↔single_select is an ordinary explicit
   identity widening; malformed or pre-cutover schema shapes throw
   instead of being inferred, skipped, or compiled permissively. The tenant-bound
   review slice on `CaseStore` (`listParkedValues` — standings
   computed against the currently-stored schema: `fits` /
   `blocked` / `undeclared`, no occupancy arm —
   `restoreParkedValues` / `setParkedValuesDismissed` /
   `replaceParkedValue`) reaches tenancy by joining through
   `cases`; the schema store's `unparkValues` is the automatic restore
   operation, and both restores share one conformance-
   gated core split on ONE axis (`restoreEntries.overwriteExisting`):
   the review's explicit put back is a human decision and OVERWRITES
   whatever the slot holds; automatic restore paths are
   automatic and never overwrite. An overwrite never destroys: a
   displaced value that isn't redundant with the original (equal, or
   a multi-select survivors-subset) is archived as a NEW dismissed
   entry — recoverable under Dismissed, holding nothing. And a
   DISMISSED entry can't be put back directly (`restoreParkedValues`
   filters them to `kept`): its case may be live with a peer's
   replacement under the slot, so a stale client's Put back never
   clobbers — move back to review first.

   **The HOLD.** A case with an active (undismissed)
   `parked_case_values` entry is held out of every default read:
   `query` and `count` exclude it unless the caller passes
   `includeHeld` (`QueryArgs` / `CountArgs`), so the running app —
   case lists, search, counts, form loading via `readCaseData` —
   simply doesn't see it until review resolves its waiting values.
   Only the review's View case dialog and the builder's case-data
   population count opt in. Availability is per-CASE; storage stays
   per-value. Dismissal releases (loss accepted, the case runs
   without the value); moving an entry back to review re-holds;
   direct `update()` writes stay possible (the review's own Replace
   path uses them) — the hold is a read-side contract, not a write
   lock. Reopening a selected case from a retained Search response still
   checks its current hold, even though the response supplies the values.
   Because the running app can't reach a held case, the NORMAL
   flow can't land a newer value in a parked slot — the reason the
   standing union has no occupancy arm. A dismissal round-trip can
   (dismiss releases → a form writes → move-back re-holds); the put
   back still proceeds and archives what it displaces. The hold also
   applies JOIN-side: every `cases` row a relation walk reaches
   (`compileRelationPath` — relation predicates, count-of-related,
   calculated columns) carries the same active-park exclusion, so a
   count never disagrees with the list beside it. The ancestor
   ENRICHMENT walk (`traverse` for form preloads) deliberately still
   reads held rows — a child's form showing its parent's name is
   reference data, and blanking it would recreate the
   hole-in-a-form trap the hold exists to prevent.
   **`conversionImpact` (on the schema slice) is the consent
   preview**: given `(appId, caseType, property, toType)` it runs
   the migration's OWN cast (`tryCastValue`, same blank-value drop)
   over the migration's OWN population — every row of the app's
   case type carrying the property, held cases included, no tenant
   filter — and reports `totalWithValue` / `uncastable` /
   `alreadyHeld` / value samples, so the consent surfaces (the
   builder's convert dialog, the SA `editField`'s
   needs-confirmation round) show exactly what the migration would
   do. Read-only; the pure edge verdict it pairs with is
   `castCanFail` in `lib/domain/casePropertyTypes.ts`, and the
   contract suite's parity sweep keeps the two in lockstep.
3. **Per-row migration** — only when `change` is supplied. The
   two arms are `retype(fromType, toType)` and
   `narrow-options(removedOptions)`. NO arm removes a row — a
   value the new declaration cannot hold parks with its key
   dropped, `parked_case_values` preserving the original + a
   person-readable reason, and the row stays present and writable.
   The retype arm shares the detection's cast engine (one property,
   caller-named). Narrow-options parks the FULL original select
   value while a multi-select keeps its surviving elements on the
   row — a deliberate opt-in flush, since stored values outside the
   current options are otherwise legitimate history. Case-property
   renames are not inferred here: the explicit batch-exclusive
   `renameCaseProperties` command uses
   `applyCasePropertyRenameInTransaction`. That dedicated path locks and
   admits every affected live and parked row, moves all keys
   simultaneously, preserves every non-name column, and persists the
   Blueprint plus accepted event in the same transaction. An own
   destination key is occupied even when null or blank. A restored
   property name outside the write grammar is an exact key throughout
   validation, SQL, an explicit rename and its inverse. A read alone
   moves no data. Dismissed
   parked values participate. A removal retires a storage key only when its type remains materialized and no writer, catalog declaration or built-in still supplies the property. The canonical writer and the HQ comparison use the same predicate, `removalRetiresCaseProperty`. Step 2 reports on its own
   `reshaped` / `retyped` axes so one row rewritten by both steps
   is never double-counted, and every park lands in the report's
   `parkedIds` + `failureReasons`.

The transaction commits when the steps succeed and rolls back atomically
on failure. The schema row + data are always consistent.

### The monotone `synced_seq` gate

`case_type_schemas.synced_seq` records the exact Blueprint sequence that admitted
or retired the row. The caller-transaction implementation locks the schema
lifecycle, refuses stale versions and equal-version reactivation, then writes
the schema and every data transition atomically. A later sequence may reactivate
from the archived schema; an unversioned maintenance write cannot reactivate.
`change` and `syncedSeq` remain mutually exclusive, so a stale additive no-op
cannot silently skip an explicit migration.

Genesis admits every storable case type, including the built-in worker case,
in the app's transaction. The chat-completion boundary calls
`applySchemaChange` once per type through `lib/db/materializeCaseStoreSchemas.ts`
to converge subsequent schema changes. Ordinary
worker-changing commits synchronize their schemas before writing worker rows.
Its failure contract splits on fault class (`lib/db/schemaSyncRetry.ts`
`isTransientDbError`): each per-type sync retries a TRANSIENT blip,
then **swallows** a still-transient terminal (`warn`; the
point-of-use `withSchemaHeal` re-syncs on recovery) but **RETHROWS**
a DETERMINISTIC fault (an identifier collision, a
`CaseTypeNotInBlueprintError`) — a real bug that would fail
identically on every heal, so the chat BUILD arm routes it through
`failRun` (refund + classified error) rather than complete-and-charge
a permanently-unusable app; the EDIT arm error-logs it (the edit
already committed + charged). Both the materialize and the heal pass
`syncedSeq` (the `mutation_seq` of the EXACT blueprint they
materialize — `ctx.latestCommittedSeq()` for the drain-end,
`app.mutation_seq` off the same `loadApp` snapshot for the heal) so
the monotone `synced_seq` gate converges them with a concurrent
additive sync.

The auto-save and MCP write boundaries route through
`lib/db/applyBlueprintChange.ts`; chat batches containing `retireCaseType` do
the same. Unused property removal is admitted by the canonical kernel for every editor.
It locks the storage schema and refuses any live key (including blank values)
or parked value, including dismissed entries, before applying the new schema
in the Blueprint transaction. A concurrent writer finishes first or sees the
new schema; there is no separate count-then-remove window. No collected values
are deleted. Removing a catalog
annotation for a property that remains effective does not retire its storage.

Explicit case-property rename and case-type retirement share
the guarded Blueprint transaction; ordinary additive changes ride a post-commit sweep of
the committed doc at the committed seq (`syncedSeq`), which
converges concurrent edits via the same monotone gate.

### Parent-path Search prompts

Preview uses the exact parent-property request key to choose the destination's
confirmed ignore-text rule, before matching parent values in the authorized
app and Project. A candidate without the required parent edges is a known miss.
An edge at either hop to a missing record or one with undismissed parked
values leaves the match uncertain. The search transaction reports it as
unavailable if the other filters still allow that candidate. A multiple-choice
property matches the text a device writes, with values joined in their saved
order. HQ caps terminal matches at 500,000 and reads a 1,000,000-result window
for an intermediate lookup. Each reverse lookup sends one Elasticsearch
terms clause. Preview bounds each clause at the default 65,536 IDs. HQ's
pinned Elasticsearch 6.8.23 warns above that count, and deployments that
enforce the default can refuse it. Preview checks the bounded sets before
selecting primary hits. Similar parent-value matching uses the destination's
exact related property key with the same certified tokenizer and similarity
rules as ordinary Search. Preview reports an unavailable match when an
uncertain related value could still affect the answer.

### Earlier record links in Search

A stored case has one creation-history flag and its set of observed cleared index identifiers. A live direct edge supplies its current target. Removing an observed direct edge remembers that identifier on the source case, including a surviving case detached during a sample reset. Assigning a new target removes the clear. Clearing an absent edge preserves the previous observation. The case row carries these facts across a Project move and drops them when the case is deleted. They are internal to the case store and excluded from the worker restore, case pages and submission snapshots.

Existing cases and newly loaded historical records have incomplete history. A local creation, including a submission or a generated sample, starts with complete tracking. A reused caller-supplied ID starts another case lifetime. The read-only `scripts/scan-case-index-history.ts` counts current edges, known clears, coverage and completed submission observations by app and Project. A post-submission snapshot alone cannot certify a missing edge's entire history.

### Completed worker searches

A submitted request resolves its destination's revision, maximum, time zone and effective property matchers in the authorized app/Project transaction. The database certifies the open primary population before the device sees its results. An unconfirmed matcher, historical clear, fuzzy expansion or cutoff can change the answer; each produces a placed refusal before a count, row or claim is returned. CSQL fuzzy predicates carry lower and upper bounds through negation and related-row predicates so that an independent filter can still establish a certain match or exclusion.

A similar match (`sql/certifiedFuzzyMatch.ts`) is HQ's `case_property_query(fuzzy=True)` read in Postgres: the stored value and the query split on Java's whitespace, cut at the 255 UTF-16 unit boundary and lowercased by the pinned JDK’s simple case mapping, any shared word a match; otherwise the whole query, Python-lowercased, as one term with AUTO edits (0 below three code points, 1 below six, else 2, Levenshtein without transpositions) and an exact two code point prefix. A row with no word within reach is certainly no match. The exact term and index-independent exclusions decide their own rows. A local Preview with no HQ app linked can count its complete simulated index, including the indexed spelling of saved choice lists. A linked app’s target index can include cases from other apps. Whenever an eligible near term depends on that unobserved corpus or crosses the local 100-word expansion limit, Preview returns `fuzzy-expansion-unavailable`. The index tokenizer counts UTF-16 units and never splits a supplementary character. The whole-term branch uses the generated Unicode 15.1 casing rules of pinned CPython 3.13, including contextual sigma and dotted I. The fixed prefix is removed before applying edit distance so the final two eligible query lengths stay within Postgres’s calculator limit. Native double results in the fuzzy branch use separate Python and Java spellings for the whole-term and analyzed clauses. `proof/hq/test_similar_match.py` holds HQ's own answers in `proof/hq/fixtures/similar-match-vectors.json`, and `postgres/__tests__/similarMatch.postgres.test.ts` holds the store to them. An ordered comparison reads a text property's `.numeric` value as Java's `Double.parseDouble` does (`sql/searchIndexedNumber.ts`); a spelling only Java reads stays undecided, as a sort key's does. Ordered ignored literals follow their single configured sequence across requested types.

`querySearchResults` reads the primary count and the visible, optionally grouped page under the same snapshot. Selectable types, inline filtering, display order and paging apply after the server limit. `readSearchResultInstance` includes request-only primary hits and the supporting cases of the requested types. Custom related IDs add seeds before expansion. The hierarchy walk starts from every search seed, including explicitly referenced closed cases, and returns each row's real status. Worker restore starts with the worker's open cases. Detail paths return their terminals and child tabs request their own types. Each related hop stays in the authorized app and Project, and may reach a closed case. A Preview claim repeats the selected result's search and parent membership checks inside its case-write transaction. A request-only or supporting record cannot become a selection or a claim from that search. The worker's restore keeps its persisted properties, including one named `commcare_search_score`. Only the online search result can supply its native score.

### Fixed case indexes

Physical indexes are fixed tenant, type and identity infrastructure. Adding,
renaming, retyping or retiring an authored property never creates an index or a
post-commit DDL task. Queries use the app/Project scope to narrow rows before
applying typed JSON predicates. Property count and app count therefore do not
multiply relation locks or planning work for every other app.

The former eager per-property expression indexes exhausted PostgreSQL's lock
table even with a small case fleet. Their retirement is an explicit scan and
maintenance writer followed by a migration that refuses remaining expression
indexes; it never drops thousands of indexes inside one transaction. The
runtime role has schema USAGE but no CREATE privilege. Release ordering and
proof live in `docs/architecture/case-index-retirement.md`.

## Sample-data

The generator is stateless and deterministic per `(appId, caseType.name, seed)`, and does NOT write to Postgres — `generateSampleData` routes rows through the package-private bulk-insert path so generated rows get the same JSON Schema validation + `case_indices` derivation as real inserts. Row `case_id`s are minted up-front in TS (`uuidv7()` — same RFC 9562 shape as the column default, so B-tree clustering is unchanged) so derived edges can reference them pre-INSERT. The bulk path stays package-private; the public interface keeps per-call `insert`, and a validation failure on any batched row rolls back the whole batch. `resetSampleData` runs drop-regenerate-validate-insert under ONE transaction so a mid-operation failure preserves the pre-call population. A generated child's edge to its parent is written under `parentIdentifier` and `parentRelationship`, which Preview's sample-data actions take from the committed blueprint (`lib/preview/engine/caseDataBindingHelpers.ts::sampleParentLink`, over `lib/domain/advancedModule.ts::ancestorLink`): the index a form's read of the parent walks, under the relationship the app's links under that name state (the case type's catalog relationship where no link writes it, and where `parentRelationship` is omitted), so a form opened on a sample child reads its parent as it reads a submitted child's and a list that leaves extensions out treats it as it treats a submitted one. `insert` takes the same argument for a supplied `parent_case_id` (an App Test's records), and `update` for an assigned or cleared one; each writes `parent` where it is omitted. The stored `parent_case_id` column has one meaning whichever writer made the row: the target of the case's `parent` index, and nothing for a parent named under another index (`postgres/store.ts::parentColumn`; a submission's link keeps it the same way, `applyLinkEffect`). It is denormalized: every read of a relationship (the device casedb, relation walks, the restore scope, a parent selection, the sample detach) reads `case_indices`, and `lib/preview/engine/__tests__/sampleParentIndex.postgres.test.ts` holds every writer to it. Per-row migrations bulk their writes the same way (constant round-trips regardless of row count).

## Running-app view binding

The flipbook's running-app screens read case data through the
binding helpers at `lib/preview/engine/caseDataBindingHelpers.ts`
(pure helpers accepting a `CaseStore`) plus the Server Actions
at `lib/preview/engine/caseDataBinding.ts` (resolve session
server-side, then either `resolveAuthorizedPreviewContext` for persona-aware
reads/writes or `gatedCaseStore` for member-only operations; both
membership-gate the app's Project and construct an explicit
`withProjectContext(projectId, actorUserId, ownerId)` store). The
document a client sends is the doc store's `state.doc`, which holds no
function; `toRscSerializableDoc` copies its null-prototype records into the
plain objects React's RSC serializer accepts.

### Automatic case selection

`queryAutomaticSelection` probes the device's eligible case IDs before reading the full rows. Within one snapshot it either returns every selected row in datum order or the exact overflow count with no row payload. Page size, the automatic read's row budget, and submission effects have separate limits. Completed Search keeps its own result snapshot and order.

### `queryGrouped` — clustering, in SQL, because there is nowhere else

A grouped case list clusters rows by a case connection between the
user's sort and the page window, so the clustering has to run inside
the same statement. `queryGrouped` is a SEPARATE method rather than a
flag on `query` because its WINDOW COUNTS GROUPS: `groupOffset` /
`groupLimit` name that in the shape instead of leaving `limit` /
`offset` meaning two things. It returns the groups, `listOrder` (the
page's case ids in the user's sort, before clustering, which lets a reader
re-cluster what a filter leaves of the page), `totalGroups` (the pager's
denominator) and `totalRows`, all from one statement, so
the page and the pager can never disagree and the ungrouped path's
stale-final-page reclamp has no counterpart here.

A read's `related` values (`QueryArgs.related`: a list's column read through
a relation, the related case's property) are projected beside the
calculated columns under the same prefixed aliases, each as the text a device
holds (`compileDeviceTextExpression`), so `row.calculated[uuid]` carries
them; their walks apply the read's restore at every hop.

The statement reuses `buildCaseSelect` — the same tenant, hold,
predicate, sort, and calculated-column compilation `query` runs — and
wraps it in four window levels: the group key, `row_number()` over the
user's sort, `min(row ordinal) over (partition by key)` for each
group's first appearance, and `dense_rank()` over that. The window on
the dense rank with `order by first-appearance, row-ordinal`
reproduces `commcare-core .../util/screen/EntityScreenHelper::groupEntities`
(first-appearance ordinal, members in post-sort order) and
`formplayer/.../beans/menus/EntityListResponse::getEntitiesForCurrentPage`
(boundaries on adjacent keys) exactly.

Two contracts inside it:

- **The empty key is the contract, not a null guard.**
  `coalesce(<ancestor lookup>, '')` is what `string(./index/<id>)`
  evaluates to on a case carrying no such index
  (`commcare-core .../cases/entity/NodeEntityFactory::getEntity`), and
  the clustering map takes it as an ordinary key — so every such case
  lands in ONE group, rendered as the device renders it. Never invent a
  synthetic "ungrouped" bucket; the runtime has no such concept.
- **The ancestor pick is ordered.** Nova's writers keep one ancestor per
  `(case_id, identifier)`, so `order by ancestor_id limit 1` is
  determinism insurance rather than a real fan-out — the same discipline
  `automationRelationIndexFilter` documents. A storage-order-dependent
  answer is one that changes under VACUUM.

`count` carries the matching measurement arm, `missingIndexIdentifier`:
how many cases of one type carry NO index with that name. It is a
MEASUREMENT, not an authored predicate, so it does not reach for the
expression AST, and it counts held rows because it answers a question
about the stored data an author governs rather than about what the
running app can currently reach.

The CommCare boundary keeps `lib/case-store/**` and
`lib/commcare/**` independent — a Biome `noRestrictedImports`
rule enforces the boundary.

## Local development

`npm run db:dev` boots the local Postgres (`compose.yaml`, the same
pinned postgis image the test harness uses) and applies the migrations
(`npm run db:migrate`, Kysely's `Migrator` via `scripts/migrate.ts`);
`npm run dev` runs it, then starts Next.js. When `NOVA_DB_LOCAL_URL`
(set in `.env`) is present, `postgres/connection.ts` uses a plain
`pg.Pool` against it instead of the Cloud SQL connector — an EXPLICIT
opt-in, not a `NODE_ENV` fallback, so a production misconfig still
hits the connector's loud `NOVA_DB_*` validation instead of silently
falling back to localhost. Local app processes may omit
`NOVA_DB_WORKLOAD` and default to `service`; `npm run db:migrate`
declares `migration` explicitly.

The read-only inspect scripts (`scripts/inspect-*.ts`) take `--prod`,
which points this same connection layer at the production instance
over its PUBLIC IP (`NOVA_DB_IP_TYPE=PUBLIC`) authenticating as YOUR
gcloud identity via IAM — per-developer prerequisites in
`scripts/lib/prodDb.ts`. The instance has no authorized networks, so
the connector's IAM-authenticated path is the only way in; Cloud Run
keeps riding the private IP (it never sets `NOVA_DB_IP_TYPE`). That
central `--prod` helper authoritatively declares the `operator`
workload, whose pool max is the residual ordinary-login connection.

The runtime pool owns both idle pool errors and checked-out client errors.
One failed physical connection produces one structured diagnostic; affected
queries still reject, and a new checkout replaces the unusable client. Shutdown
waits for initialization and existing checkouts, including direct Better Auth
pool use before Kysely initialized. Concurrent closes share the drain, and a
replacement pool waits until the old pool and connector are closed.

Every non-local process must declare its pool workload exactly:
`service` = 3 pooled connections, `migration` = 1,
`capture-cleanup` = 2, `audit` = 1, and `operator` = 1 ordinary connection. The
serving process also owns one dedicated LISTEN connection outside its
pool. PostgreSQL's direct-login `CONNECTION LIMIT` is the hard,
cluster-wide boundary: runtime = 16, migration = 1, cleanup = 3, and audit = 1.
Role attributes are not inherited, so migration, cleanup, and audit sessions
count against their own login roles. Migration inherits runtime's table
privileges; cleanup has no application-role parent and receives only
public-schema `USAGE` plus `SELECT`/`UPDATE`/`DELETE` on `form_attachments`.
Audit also has no parent and receives only the canonical scanner's exact read
surface. Those caps total 21 against `max_connections=25`; one slot remains for
an ordinary/operator login, while the final three are protected by
`superuser_reserved_connections=3` for true superusers
(`reserved_connections=0`).

Cloud Run's service/revision maximum of four is a soft outer control; it keeps
ordinary demand aligned at `4 * (pool 3 + listener 1) = 16`, but PostgreSQL
admission is what prevents a transient platform overrun from consuming the
maintenance/headroom allocations. Those final role limits and the `pgaudit`
extension are established by the separately invoked privileged bootstrap, not
by runtime or deploy-time compatibility machinery.
Cloud SQL flag provisioning is also exact because its patch API replaces the
whole set: `cloudsql.enable_pgaudit=on`, `cloudsql.iam_authentication=on`,
`max_connections=25`, and `pgaudit.log=all`. Audit flags are part of the same
durable contract as authentication/capacity, not unrelated settings a
convergence patch may drop.
Unknown or absent production workloads fail before connecting.

Data lives in the persistent `nova-cases-data` Docker volume
(`npm run db:dev:down` stops the container; `docker compose down -v`
wipes it). The three compiler extensions (`pg_trgm` / `fuzzystrmatch` /
`postgis`) install once on first boot via `dev/init-extensions.sql`, mirroring
the prod / harness privilege split (the migrate runner connects as a
non-superuser and cannot `CREATE EXTENSION`). Production additionally requires
the operational `pgaudit` extension. The pinned local/test image has no pgAudit
package, so local configs deliberately omit that production-only extension
while exercising the same compiler dependencies.

## Migrations

Kysely's `Migrator` owns migration application — `runCaseStoreMigrations`
in `lib/case-store/migrate.ts` is the single code path every environment
uses (the prod migrate Job, `npm run dev`, the testcontainers harness),
so tests apply the exact migrations production runs. Migrations are
forward-only TypeScript modules in `lib/case-store/migrations/`, each
exporting `up(db)` (and a teardown-only `down(db)`); `migrations/index.ts`
is a static import-based `MigrationProvider` (no `FileMigrationProvider`,
so it works the same inside the esbuild-bundled prod entrypoint, the
harness, and dev). Kysely records applied migration names in its
`kysely_migration` ledger and serializes concurrent runs with a Postgres
advisory lock.

`runCaseStoreMigrationsWithReport` is the production form of that entrypoint:
it returns the exact migration names applied by this invocation.
`runCaseStoreMigrations` remains the no-result wrapper for ordinary local/test
callers. The canonical-identity cutover uses the report to distinguish the one
deployment that must re-fence direct runtime sessions after convergence; no
schema guess or ledger reread substitutes for the migrator's result.

The case-store ledger makes `apps.project_id` `NOT NULL`; after Better Auth
creates `auth_organization`, the Nova auth-app ledger installs the exact
validated Project FK. This persisted invariant is separate from
`withSchemaContext()` constructing a schema-only `PostgresCaseStore` with no
bound Project. That constructor mode remains intentionally nullable and its
narrow interface plus `requireProjectId()` prevent tenant-bound case methods
from using it.

### Authoring workflow

1. Add a timestamp-prefixed module to `lib/case-store/migrations/`
   (`<YYYYMMDDHHMMSS>_<slug>.ts`) exporting `up`/`down`. Raw DDL goes
   through `` sql`...`.execute(db) `` (one statement per call).
2. Register it in `migrations/index.ts`'s `caseStoreMigrations` record
   (keys sort lexicographically → apply order).
3. Update the owning Kysely type contract in the same commit:
   `lib/case-store/sql/database.ts` for runtime case tables, or
   `lib/db/pg.ts::AppDatabase` for app-state/auth-adjacent tables such as lookup
   data. The compile-only database tests and harness smoke tests catch drift
   between DDL and types.

`20260815010000_design_localization` owns the initial-build translation attempt,
batch, receipt, and exact-once batch-usage tables. Attempts/batches are mutable
only for durable recovery; receipts and usage accounts receive append-only
runtime privileges. Their foreign keys deliberately bind automatic translation
to one accepted design revision/build plan rather than masquerading as a general
existing-app edit lifecycle.

There is no declarative `schema.sql` and no autogenerated diff — the
migration modules ARE the source of truth.

Migrations are intentionally replay-idempotent because the migration adoption
tests erase Kysely's ledger and replay the complete chain over an existing
schema. Keep guarded constraint additions, `IF NOT EXISTS` tables and indexes,
`ON CONFLICT` singleton seeds, replaceable functions, and drop-before-create
triggers replay-safe. The `down` path is test/local teardown only; a deployed
schema change always fixes forward in a new migration.

`20260728010000_case_schema_index_convergence` is an exact cutover, not an
`IF NOT EXISTS` adoption migration. On one transaction/connection it takes an
advisory lock and `ACCESS EXCLUSIVE` table locks, then classifies the complete
relation/column/type/default/constraint/index/trigger catalog, relation and
index owners, full effective ACLs, and every convergence row before its first
write. Only the exact pre-cutover catalog may run the plain
`ALTER`/`CREATE`/initial pending-sequence `UPDATE`; the exact final catalog is a
read-only rerun. Partial objects, wrong names or definitions, ownership or ACL
drift, extra/duplicate constraints or indexes, invalid sequence relations, and
a schema/deletion-tombstone overlap block. In particular, a legitimate
`index_pending_seq > index_synced_seq` final row is preserved byte-for-byte on
rerun rather than reset from `synced_seq`. Its `down` is forward-only. This is a
historical-prefix contract: `20261111000000_retire_case_expression_indexes`
subsequently removes the entire convergence metadata contract after its
expression-index cleanup gate passes.

The holder identity migrations add server-minted `apps.run_holder_nonce` and
actor-bound `threads.active_holder_nonce`. Every holder-touching writer uses
`(mode, runId, nonce)` identity unconditionally.

### Destructive changes — expand-contract

There is no automated destructive-change lint. An ordinary schema change that
removes a column / table must go through expand-contract across
deploys — **enforce it by review**, not a tool:

1. **Expand:** add the new column / table in a migration; deploy.
2. **Migrate:** application code stops reading/writing the old surface;
   deploy.
3. **Contract:** a later migration drops the old surface, once no live
   reader remains.

The testcontainers harness replays every migration against a real
Postgres on each run, so an authoring-time SQL error fails CI loudly.

The canonical-identity migration is the deliberate non-rolling exception: its
old and new document/mutation schemas cannot coexist without preserving the
dual dialect the change exists to delete. It therefore runs only inside a
reviewed maintenance fence, after all old writers are drained and the
authoritative backup is complete. It converts snapshots and authored-identity
SQL columns in one transaction, establishes a new per-app fold horizon, and
admits no compatibility reader, alias, or transitive rollout state.

Review must also cover two hazards no tool gates:
(1) a `DROP TABLE`/`DROP COLUMN` in a migration runs against live
Cloud SQL on the next deploy with no automated gate — so destructive DDL
needs deliberate review; and (2) Kysely wraps the whole migration batch in
ONE transaction (Postgres `supportsTransactionalDdl`), which means a
migration CANNOT use `CREATE INDEX CONCURRENTLY` and a plain `CREATE INDEX`
on a large `cases` holds `ACCESS EXCLUSIVE` for the build's duration — and
the migrate Job runs while the OLD revision is still serving, so live reads
stall. Large index maintenance uses explicit scan-and-write tooling with
concurrent DDL outside the migration transaction. Authoring creates no indexes.
A fixed index the live `cases` table needs is declared in
`fixedCaseIndexes.ts` and built by `runCaseStoreMigrationsWithReport` with
`CREATE INDEX CONCURRENTLY` once the batch has committed, on every path that
migrates (the production Job, `npm run dev`, the test harness); it rebuilds an
index a failed concurrent build left invalid and stops on an index of the same
name with another definition. A migration builds no index on the live table,
and one that bounds its lock waits with `SET LOCAL lock_timeout` sets it back
to `0` before it ends, since the setting otherwise lasts for every later
migration of the batch. `migrations/__tests__/migrationBatch.postgres.test.ts`
holds both over every migration from the first one this release adds.
The same one transaction holds every table lock a migration takes until the
whole batch commits. The first migration that alters `cases` (in this release
`20261210005000_case_modifier`'s added column) takes `ACCESS EXCLUSIVE` on it,
so every later statement of the batch runs while the serving revision's case
reads and writes wait, including the two table-wide rewrites of case rows:
`20261210020000_submitted_property_values` tags each stored legacy clock and
`20261210055000_worker_profile_origin` copies each worker record's key. Their
rows are rewritten inside the batch because the revision the batch admits reads
both columns from its first request, so they cannot follow it as a later
script. They commit together with the submitted-property cutover, which
drains case and App Test writes before the batch runs
(`docs/architecture/deployment.md`, "Submitted case property values"); the
serving revision's case reads still wait for the whole batch, a stall that
grows with the live `cases` table.

Production privilege convergence moves `cases` (and its indexes) into the
isolated `nova_case_runtime` schema. Every Nova connection uses search path
`public,nova_case_runtime`, so existing unqualified queries remain valid while
fixed/auth/control objects continue to resolve and be created in `public`.
Runtime owns `cases` and has only `USAGE` on the isolated schema. It receives
no application-schema `CREATE`; migration owns the schemas and every fixed
object. Convergence audits the schema's
generic dependency inventory and rejects every persistent object except
`cases`, its attached indexes and constraints, and its implicit row/array
types. Local development skips role convergence, keeps `cases` in `public`, and
the same search path still resolves it.

Privilege convergence reads catalog ownership before issuing `ALTER OWNER`.
An already-correct owner must not request an exclusive table lock: the old
service is still reading and writing during migration. Real ownership repairs
and ACL reconciliation remain one audited transaction, with a local one-second
lock timeout. Contention aborts that transaction and blocks deployment; it does
not kill readers, skip privileges, or commit partial grants.

### Migration modules are immutable once applied

Kysely's ledger records migration NAMES, not content hashes. So **never
edit the body of a migration that has shipped** — every database that
already ran it carries its name in `kysely_migration` and silently skips
the edit, so the change lands on fresh databases (CI) but not on
production. Fix forward: add a new migration. (The two baseline
migrations are written idempotently — `CREATE TABLE IF NOT EXISTS`, a
`pg_constraint`-guarded CHECK — so they no-op cleanly against a database
that already carries the schema; they are just as immutable as the rest.)

### Production: the migrate Cloud Run Job

Migrations run as the `commcare-nova-migrate` Cloud Run Job, NOT on
container boot. `cloudbuild.yaml` builds the migration image in its own
step and `scripts/rollout/migration-gate.py` runs the Job while the app
image compiles (or reuses a verified Execution, below); the deploy step
waits on it, so a non-zero exit fails the build and code never ships
ahead of a failed schema change.

`migrate.cjs` is `scripts/migrate.ts` bundled by esbuild in the
Dockerfile's `migration-build` stage (kysely + pg + the Cloud SQL
connector inlined into one file) and shipped in the separate `migration`
image, whose `CMD` is `node migrate.cjs`. The Job runs that image under a
dedicated migration identity on the service's network. It calls
`getCaseStoreDatabase()`, so it connects through the SAME
`@google-cloud/cloud-sql-connector` + IAM path the runtime uses. Its connector
env wires `NOVA_DB_USER` / `NOVA_DB_INSTANCE_CONNECTION_NAME` /
`NOVA_DB_NAME` plus `NOVA_DB_WORKLOAD=migration`. Privilege convergence
requires the migration, runtime, cleanup, and audit role identities after
migrations.

Completed historical data repairs are not part of recurring deployment.
Their scan and writer CLIs remain in the explicit Docker `maintenance` target;
`docs/architecture/deployment.md` describes scan-first execution with an
immutable maintenance image. A repair proposes its complete target through
`appendSyntheticBatch`. Renames carried in translation unit IDs must move the
matching overlay entry in the same target. Fleet read failures are terminal;
per-app blockers remain visible in the repair report.

Every production migration invocation finishes with the rollback-only runtime
database probe in `lib/db/runtimeDatabaseProbe.ts`: it assumes the runtime role
inside the migration transaction, assembles every app's exact text carriers
through the production persisted decoder without a sample cap, reruns the
complete empty-batch absolute gate, and compares stored and structural Project
lookup edges even for a gate-failed parsed document. It strictly loads a gate-clean candidate,
reauthorizes an existing editable Project member, and exercises the real
guarded writer before rolling the synthetic batch back. Its report carries
actual parser, gate, and reference-index finding counts. This is an in-image serving-schema proof before
deployment, not an external health check after traffic resumes.

The one-time bootstrap happens outside Nova: create runtime, migration,
capture-cleanup, and audit as non-superuser direct LOGIN roles; make only
migration a member of runtime (never the reverse); leave cleanup and audit
without an application parent; apply their exact CONNECTION LIMIT 16/1/3/1;
install all required
extensions in `public`; and make migration the database owner before running
this entrypoint. Required extensions may be owned only by migration or Cloud
SQL's managed `postgres` role. Existing provider-installed extensions remain
`postgres`-owned because PostgreSQL exposes no extension-owner transfer and a
blanket `REASSIGN OWNED BY postgres` would seize unrelated managed objects.
`public` remains owned by PostgreSQL's `pg_database_owner`, whose current
member is the database owner, so migration is its effective owner without
replacing that built-in role. The one-way runtime membership lets migration
maintain runtime-owned tables.
Convergence directly grants cleanup only public-schema `USAGE` plus
`SELECT`/`UPDATE`/`DELETE` on `form_attachments`, and audits that it cannot
insert/administer attachment rows or access other managed tables or the case
schema. It grants audit only schema `USAGE` plus `SELECT` on the immutable
canonical scanner's exact relation inventory, and proves no extra table, DML,
sequence, routine, or `CREATE` privilege survives. Convergence deliberately
does not create roles, alter role limits, or
transfer the database ownership it needs to authorize its own `REVOKE`,
`GRANT`, and ownership changes.

The scheduled cleanup worker runs `runCaptureCleanupSchemaProbe` after winning
its exclusive advisory lock and prewarming the second connection, before any
maintenance. It asserts the exact ordered column/type/nullability contract and
zero-row read/update/delete authority in a rollback. Schema or authority drift
fails the execution. Worker code ships through the explicit `capture-worker`
image target and Job update. Ordinary application deployment does not build,
update, or invoke this worker, or alter Scheduler.

Ordinary deployment requires automatic scaling and creates exactly one Ready
revision at 100% desired and observed traffic. Historical migration
implementations remain immutable.

The canonical-identity cutover's frozen capture is lossless: dispatcher,
Project-orphan closure, and full-table scan all consume PostgreSQL's canonical
whole-row JSON text through one parser that preserves numeric lexemes and
prototype-shaped keys. Its fold baseline is database-owned, not caller-authored:
PostgreSQL reconstructs the complete current `PersistableDoc`, hashes the exact
UTF-8 `jsonb::text`, and admits it only with the same-transaction app, marker,
and complete entity set. The final audit pins the baseline table, index,
constraints, triggers, routine signatures/security, and PUBLIC/runtime ACLs
exactly. It also pins the complete structural dependency closure around every
authored-identity SQL column — columns, constraints in either direction,
indexes, triggers, and catalog dependency edges — independently of dynamic
role names, while privilege convergence owns the corresponding exact
owner/ACL profile. App genesis can create a baseline only through the
app-id-only `SECURITY DEFINER` routine.

The same entrypoint also owns the **auth** schema: after the case-store
migrations it runs Better Auth's own migrator (`getMigrations(...)
.runMigrations()`, which creates/updates the `auth_*` tables) via the
MCP-free `lib/auth-migrate-options.ts`, then the Nova-owned auth-app
migrations (`lib/auth/migrate.ts`, the `auth_oauth_grant_revocation`
watermark, canonical MCP resource initialization, and cross-schema invariants such as the apps→Project FK). Both are
idempotent and run on every migration invocation. Production reuses the latest
verified successful Execution only for an identical reproducible migration
artifact and unchanged full Job contract/etag. Changed migration artifacts run
this complete entrypoint, including the runtime fleet probe, before deployment.

### Checking prod migration state

The migrate Job's apply log surfaces in its Cloud Run Job execution
logs:

```bash
gcloud logging read 'resource.labels.job_name=commcare-nova-migrate' \
  --limit=20 --freshness=1h --format='value(textPayload)' --project=commcare-nova
```

The source of truth for "what migrations are applied" is the
`kysely_migration` ledger. Open Cloud SQL Studio at
`https://console.cloud.google.com/sql/instances/nova-cases/studio?project=commcare-nova`
and run:

```sql
SELECT name, timestamp FROM kysely_migration ORDER BY name;
```

### Required Postgres extensions

The database extension inventory contains these three extensions:

- `pg_trgm` remains installed by the database bootstrap and historical migrations.
  Runtime case reads no longer require property-specific trigram indexes.
- `fuzzystrmatch` — `match(mode: fuzzy)` (`levenshtein` for the
  term-level AUTO-fuzziness clause and the Project's words within reach) and `match(mode: phonetic)`
  (`soundex`, the encoder CommCare HQ's phonetic analyzer uses).
- `postgis` — `match(mode: within-distance)` (`ST_GeogFromText`
  + `ST_DWithin`).

Production also requires `pgaudit`, because the Cloud SQL flags enable full
audit logging only when the extension is installed in the database. The
privileged owner bootstrap creates any missing extension, transfers
non-permanent ownership, and inventories each required extension's owner,
version, `public` schema, configuration relations, and dependency catalogs.
Its permanent audit accepts only Cloud SQL's managed `postgres` or migration
as owner.

The testcontainers harness installs the three compiler extensions via its
container superuser before migrations run. Its pinned PostGIS image does not
package pgAudit, so harness bootstrap configs intentionally omit that
production operational extension.

`CREATE EXTENSION` requires `cloudsqlsuperuser` on production, and the
IAM-authenticated migration identity is intentionally non-administrative. The
temporary built-in bootstrap administrator therefore installs the extensions
in the same transaction that transfers all temporary-owned objects to
migration; pre-existing Cloud SQL-managed extensions stay `postgres`-owned,
and schema migrations then apply per deploy under the migration identity.

## Testcontainers harness

A real Postgres engine boots once when a `*.postgres.test.ts`/`.tsx` test
is selected. Ordinary unit tests in this package do not need Docker. The harness lives entirely
under `sql/__tests__/`; consumers import the fixture from
`setup.ts`.

### Container-per-run, transaction-per-test

The harness pins to two non-negotiable rules:

1. **One container per selected Postgres project, not per test file.**
   Vitest's `globalSetup` runs in the orchestrator process exactly
   once per run; the harness boots a `PostgreSqlContainer` there
   and publishes the connection URI via `project.provide()`. Per-
   file boots cost 5-15 s each on `pg_ctl init` + extension install
   and make the watch loop unusable.

2. **SQL compiler fixtures use BEGIN/ROLLBACK; code that owns transactions
   uses a separate database.** The `db` fixture in `setup.ts` opens a
   transaction in `beforeEach`-equivalent setup, immediately runs
   `SET CONSTRAINTS ALL IMMEDIATE`, seeds the exact parent app/Project
   rows used by the compiler fixtures, and rolls the transaction back
   in the `try/finally` cleanup wrapper. Immediate checking is
   load-bearing: the production cases→apps tenant FK is initially
   deferred so an atomic Project move can update the whole closure, but
   a rollback-only test would otherwise never reach its COMMIT check and
   could report an orphan case insert as successful. A dedicated
   constraint/transaction test that needs deferred behavior uses a
   per-test database and forces a real COMMIT. Don't bypass this with
   raw `pg.Client.connect()` — your writes will leak across tests
   and the harness's contract breaks silently.

   Tests whose code opens its own transactions use
   `setupPerTestDatabase({ databaseNamePrefix, schema: "migrated" })`.
   Each test clones a closed template built once using the real migrations,
   then drops its private database in teardown. Do not replay migrations in
   behavior-test hooks. Migration tests omit `schema` to get extensions without
   application tables. Historical exact-catalog tests prepare the actual migration
   prefix, not the latest schema with selected columns removed. Before asserting
   rejection after corruption, prove that the unmodified historical state is
   admitted; otherwise later DDL can make every rejection pass for the wrong
   reason. `databaseTemplates.postgres.test.ts` proves committed-write
   isolation and the distinction between the two templates. See `docs/testing.md`.

`harness.postgres.test.ts` checks that Kysely and raw queries share the same
uncommitted transaction, that a subsequent test cannot see the previous
write, and that a separate observer sees no sentinel rows after fixture
teardown. URI shape alone cannot prove container sharing or rollback. Index-plan checks compile the actual expression AST before EXPLAIN; hand-written equivalent SQL cannot prove compiler/index compatibility. The fixed-index scaling proof checks that scope restriction excludes unrelated tenants before evaluating a compiled property predicate. Schema lifecycle tests retain sequence fencing, drift repair, retirement and reactivation coverage; index count does not grow with authored properties.

### Image and extensions

`imresamu/postgis:18-3.6.1-alpine3.23` is the harness's pinned
image (referenced by SHA-256 digest, not by floating tag),
matching Cloud SQL's Postgres 18 major and its PostGIS 3.6 within
one patch. The full rationale (multi-arch parity, why-not the
official `postgis/postgis` image) lives in `globalSetup.ts`'s
`## Image choice` block.

`compose.yaml` names the same reference so `npm run dev` and the suite that
gates the merge run one engine, and `scripts/ci/print-test-image.mjs --check`
(the `quality` job) fails the build if the two drift — a half-finished bump is
otherwise invisible until a version-dependent behavior differs.

Database test and smoke shards each use their own runner and pull the image. Docker Hub
answers some of those with a 500 or a timeout, which surfaces as a vitest
unhandled error carrying no test output at all (or as a failed Compose boot)
and reads like a broken build. So CI pre-pulls the image through
`.github/actions/pull-test-image` (temporary mirror plus bounded retry, followed
by exact daemon-config restoration before later images can pull), and
`startContainer` in `globalSetup.ts` keeps its own three-attempt retry for the
paths that never run that action — a first local run, or a job added without
it. Neither classifies the error by matching on its message; the last one is
reported verbatim.

### `case_type_schemas` seeding lives at the per-test layer

`globalSetup.ts` applies the schema migrations (via `applyMigrations`)
but does NOT seed any `case_type_schemas` rows. Test bodies that need a
typed JSON Schema row insert it themselves via the `db` fixture —
the row is wrapped in the test's transaction and rolls back along
with everything else. That keeps the harness's global state
minimal: tests that don't care about the schema row don't pay for
it; tests that do care construct exactly the schema they need.

### Fixtures

The `db` fixture is the transactional Kysely handle; `pgClient` is the escape hatch for queries Kysely can't compile (`EXPLAIN ANALYZE`, extension probes, `SET`). Both share one connection, so they see each other's writes within the test transaction.

Submission expression batches use a savepoint. On numeric or temporal conversion, division
by zero or numeric overflow only, the executor diagnoses individual projections
in the same pre-effect transaction. The typed expression refusal preserves the
original cause and identifies operation, slot and source fields without SQL or
record values. Other database failures propagate unchanged.

### Properties learned through a signed case link

A verified linked answer can reach a type absent from the Blueprint. Its first executing save checks existing values under the schema lock, records the answer type in the canonical schema and lists the property in `linked_properties`. A schema born from an external case carries `linked_only` until a Blueprint sync adopts it. Retirement skips those external schemas. Drift and synchronization preserve learned properties until the Blueprint declares them. Linked updates preserve unrelated existing keys and validate each supplied key. The schema constraint rejects older writers that would drop a learned declaration.

The additive migration leaves existing case rows and Blueprint documents untouched. Existing disposable App Test sessions detect the changed table shape and can be restarted. Before rollback, inspect imported documents for `fromLinkedRecord` and schema rows for nonempty `linked_properties`. Once either exists, keep the current data and roll forward with a corrected build. Restoring an earlier binary and database together requires a verified pre-release restore point and a decision about subsequent writes. The migration refuses downgrade while learned declarations remain.


### HQ Search distance and numeric text

Server Search reads saved geospatial values through pinned HQ’s flexible
GeoPoint parser. Scientific coordinates use its Decimal range, exponent and
28-digit cutoff rules. The SQL applies Lucene 7.7.3's saved-point encoding,
floating-point distance key, radius inversion and encoded bounds. Device
case-list filters retain their own JavaRosa distance contract. Generated
Lucene constants and lookup tables come from the pinned JDK and Lucene jar
with `proof/native/GenerateLuceneDistanceTables.java`.

CSQL functions use the native query argument's spelling. CPython's binary64
text can select a shortest halfway decimal that PostgreSQL's printer
avoids. The fuzzy Search routine chooses the nearest decimal that rounds
back to the source bits under Python's tie and exponent rules. Where HQ
uses the Java keyword representation, that representation still applies.
