# Build and deployment

Cloud Build pushes one complete production application image directly from
BuildKit, admits its independently built migration artifact, and deploys one
service revision. The migration gate blocks the service update. The verifier
requires automatic scaling, one new Ready revision, and 100% desired and
observed traffic at the exact image digest. App, docs, and MCP public probes
finish the deployment. Ordinary releases do not build or update the recurring
cleanup worker, bucket policy, Scheduler, or historical repair Jobs.

## Build caches and identity

`scripts/rollout/build-image.sh` is the shared production-image boundary for PR
CI and Cloud Build. Both build the complete runner and migration image with a
private Docker-container Buildx builder. CI uses synthetic configuration and
loads the images for validation; production pushes the application directly
from BuildKit and reads its immutable digest from the exporter's metadata.
Build, migration, cache, and maintenance targets are fixed in their respective
helpers. The application helper does not accept target overrides.

Cloud Build uses one immutable tool image containing the pinned Cloud SDK,
Docker CLI, Buildx, and Node versions. Its independent build recipe is
`scripts/infra/Dockerfile.build-tools`; build and push it explicitly when those
pins change, then update the digest in both Cloud Build configurations. The
application pipeline never builds its own tooling. The worker machine size is
the Cloud Build default.

A private registry cache holds the installed dependency layer, exported with
`mode=min` from the `deps` target. npm installs directly into that layer, and
warm builds restore it directly. There is no intermediate dependency archive
to write, extract, or fingerprint.
A separate
OCI image holds only `.next/cache`, including Turbopack and native TypeScript
incremental state. BuildKit seeds its writable cache mount directly from that
image; the compiler cache never enters the host source context or an
application layer. Zstandard level 1 keeps publication inexpensive. GCS stores
only a small completion manifest, published after the immutable cache image.
There are no host gzip archives, extraction passes, or multi-gigabyte GCS
transfers. Cache publication overlaps service deployment.

The compatibility namespace includes format, platform, production/benchmark
profile, Node/npm configuration, dependency lockfile, Dockerfile, Next and
production TypeScript configuration, and the build helper. Source edits reuse
compatible compiler state. Every build still receives its unique Cloud Build
ID for deployment, runtime provenance, and Sentry release identity. Server
Action encryption uses the pinned secret version; secrets enter through
BuildKit secret mounts and are absent from image environment variables.

Missing, corrupt, inaccessible, or incompatible cache images fall back to an
empty seed before application compilation begins. An application compile,
type-check, source-map upload, or image-export failure is terminal; it never
triggers a retry disguised as a cold build. Cache export/publication failure
does not invalidate a successfully built application. Generated Cloud Build
control and verification files are excluded from the Docker source context.
Cache export has no application-build dependency and receives no application
build credentials. It requires an exact Build ID marker written into the cache
mount only after the complete build succeeds, so publication cannot invoke a
second compilation. Private
cache artifacts expire after fourteen days and are never deployable images.

The build runs Next compilation, Next page generation, the native production
type check, and Sentry upload in sequence. Compilation uses Next's compile mode
and exits before generate mode loads routes and prerenders pages. Releasing the
compiler's memory first keeps the two phases from peaking together on the
default worker. Parallel type checking and source-map processing also caused CPU
contention on that worker. The compiler processes use one Rayon, Tokio,
and Go worker to reduce measured contention without changing the Cloud Build
machine. These settings belong only to the builder stage. CI continues to
type-check the whole repo; the production configuration covers runtime code and Next's generated route
types. Turbopack generates native debug IDs and indexed maps with embedded
source content. The upload reads each file's debug ID to key its map and
leaves a file that already has one untouched; Sentry's symbolication reader
flattens indexed maps when needed. The upload retains the
SDK's exact manifest exclusions, including the private Server Action manifest.
The upload runs the `sentry` CLI that the Sentry SDK depends on. Nova declares
no copy of its own, so one CLI serves both and its version moves with the SDK;
the build test checks the installed CLI against every command and flag the
build sends.
Only after successful upload and release finalization are source maps and
mapping URLs removed from public, server, and standalone output. Cloud SQL,
Storage, KMS, the document/media parsers, and Sentry's server SDK use their
published native Node packages instead of being compiled into server chunks.
The Sentry server configuration carries the SDK's injected distribution-directory
value into its native global fallback, preserving frame-path rewriting.
Complete-image verification exercises workbook, document, and audio parsing plus
the generated instrumentation's error capture, release, transaction, and rewritten
stack frame through a local transport that never sends telemetry.

## Migration admission

The migration image contains the bundled migration entrypoint and its complete
transitive runtime dependencies. Its reproducible timestamps make unchanged
migration code retain the same digest across application build IDs. The
capture worker has a separate explicit image target. Neither bundle is in the
application runner.

Changed migration images use Cloud Run's Job PATCH API with the complete
writable Job configuration and its etag, preserving the full task template.
The API does not accept a field mask. Output-only state and execution tokens
are omitted, so updating an image cannot itself launch a migration.

`scripts/rollout/migration-gate.py` reuses a prior successful immutable Execution
only when the candidate digest, full Job contract, latest Execution identity,
and Job etag still match. It checks the Job again after reading the Execution.
Missing or failed evidence requires a real run. An active execution can be
joined only for the exact candidate artifact; another artifact refuses
admission. A changed artifact updates only the image with an etag fence and
executes the full migration/probe while the application compiles. This is an
artifact proof, not a commit-path heuristic or a compiler-cache success flag.

The migration runs while the previous revision is still serving, so every
schema change must be one that revision can live with: relax or add first, and
remove what it still reads in a later deploy. An explicitly authorized direct
maintenance cutover instead drains and disables the service before conversion
and uses the disabled-service release sequence below.

Privilege convergence reads catalog ownership before issuing `ALTER OWNER`.
An already-correct owner must not request an exclusive table lock: the old
service is still reading and writing during migration. Real ownership repairs
and ACL reconciliation remain one audited transaction, with a local one-second
lock timeout. Contention aborts that transaction and blocks deployment; it does
not kill readers, skip privileges, or commit partial grants.

Better Auth checks its own tables when a process starts and refuses every auth
request while they differ from its configuration. A managed table that holds a
required column Better Auth does not write is such a difference, even when a
trigger fills it. A bridge on a Better Auth table therefore uses a nullable
column or a column default, never `NOT NULL` with a fill trigger.

## Stable infrastructure

The source of truth is `config/deployment-jobs.json`,
`config/media-bucket-policy.json`, and `scripts/infra/manage-deployment.py`.
Commands print a plan unless explicitly passed `--apply`:

```bash
python3 scripts/infra/manage-deployment.py check
python3 scripts/infra/manage-deployment.py media
python3 scripts/infra/manage-deployment.py scheduler
python3 scripts/infra/manage-deployment.py cache
python3 scripts/infra/manage-deployment.py job \
  --job commcare-nova-migrate --image "$NOVA_IMMUTABLE_IMAGE"
```

`check` reads media policy and Scheduler configuration without changing them.
Drift fails deployment with the command that repairs it. Media updates require
the observed metageneration and refuse to remove an operator retention policy.
Job provisioning requires an immutable image. Migration admission verifies
authority, command/arguments, environment,
network, resources, task/retry counts, and timeout against the manifest.
Migration submission uses the verified Job etag and sends the execution POST
once. Cloud Run omits VPC fields from the Execution response, so the Job
check and etag fence establish that part of the execution contract; any VPC
fields returned on an Execution must still match. It then proves the immutable Execution and every task succeeded. A
concurrent template change fails the fence instead of running unverified code.
Read polling retries transient HTTP failures, disconnects, and truncated
responses within its existing deadline. Write failures remain terminal and
never resubmit a Job. Authentication failures remain terminal even when their
diagnostic response body is incomplete.

Cleanup remains scheduled every five minutes. After winning its exclusive
advisory lock and prewarming its work connection, each execution proves its
schema and zero-row read/update/delete authority before maintenance. There is
no separately launched deployment probe. Build the `capture-worker` target and
update its Job explicitly when worker code changes; ordinary releases leave
its image and schedule alone.

IAM setup remains `provision-deployment-identities.sh` (plan first, `--apply`
to execute). The build identity needs scheduler viewer, media metadata reader,
cache writer, image writer, and its existing service/Job deployment authority.
Grant new read permissions before switching pipelines. After the simplified
pipeline is successfully serving, remove its obsolete `roles/cloudscheduler.admin`
and `projects/commcare-nova/roles/novaDeploymentIngressMaintenance` project
bindings, plus `roles/iam.serviceAccountUser` on `nova-media-policy` and
`nova-capture-scheduler`, and `nova-capture-cleanup`. Do not revoke them while
the old pipeline can run.
The separate media policy identity remains available for explicit maintenance.

## Historical repairs

Recurring migration retains ledgered schema migrations, Better Auth schema
convergence, Nova auth initialization (including the canonical MCP resource),
privileges, and the complete rollback-only runtime
fleet probe. The completed language repair runs only through its explicit CLI.

Build the Docker `maintenance` target explicitly, tag/push it to the application
artifact repository, and resolve its digest. It contains historical scan/writer
bundles and defaults to a dry run. Provision the appropriate Job using
`manage-deployment.py job --image "$NOVA_MAINTENANCE_IMAGE"`; inspect the plan
before applying it. Scan the live data first. After inspecting the findings,
execute the paired writer through the same fenced Job runner:

```bash
python3 scripts/rollout/deploy-cloud-run.py --execute-job \
  --project=commcare-nova --region=us-central1 \
  --job=commcare-nova-historical-repair \
  --image="$NOVA_MAINTENANCE_IMAGE" --wait-seconds=3060 \
  --execution-arg=language-identity-repair.cjs --execution-arg=--execute
```

Use each scanner's `--help` for its paired Job and arguments. The maintenance
image must be supplied explicitly; the service image contains no Job
bundles. Worker case schemas are valid derived storage even when absent from
the authored case-type catalog; the retirement scanner includes those types.
Archive completed Job definitions, execution evidence, and immutable image
references before deleting obsolete Jobs. The archive of a direct maintenance
cutover is the private bucket `gs://commcare-nova-cutover-evidence`, one prefix
per cutover. It has no lifecycle rule and nothing is deleted from it: it holds
content-free reports, IAM policy reads and Job definitions, and its list of the
member keys each run sent is the one record of a run that writes no row. It
names members by user id, so the future whole-tenant deletion lifecycle must
list it. Do not delete them until a successful release no longer refreshes
them. Historical schema migrations are immutable.

Choice starting-value repairs use `scripts/scan-select-starting-values.ts` for
the read-only census and `scripts/migrate-select-starting-values.ts` for an exact
reviewed plan. The maintenance image bundles them as
`select-starting-value-scan.cjs` and `select-starting-value-repair.cjs`.
The writer accepts one of `--plan <path>` or `--plan-base64 <encoded-json>` and
requires `--execute` to write. Base64 transports the private plan through Job
arguments; it is not encryption. Keep execution metadata in the private cutover
archive. Each app is fenced by sequence and source/target digests, active
holders refuse, and reruns verify the durable receipt. The fenced Job runner accepts the scanner (optionally scoped by `--app`) and
the writer with `--plan-base64`, with `--execute` only for a reviewed write.

Apply these reviewed repairs before deployment admission: the runtime database
probe checks every saved app with the incoming validator. An app brought in from CommCare HQ is a saved app
like any other and passed this gate at its birth, so a rule that tightens ships
its scan over saved apps first, and that scan meets shapes only CommCare HQ's
editors author. After execution,
verify the affected app histories and require a clean full census or runtime
database probe before deploying the new revision.

## Incremental transcript storage cutover

`20261112000000_incremental_transcripts` replaces the transcript JSON column
with ordered message envelopes and parts. This is a direct maintenance cutover:
the previous application cannot serve after that column is removed. An ordinary
migration refuses a populated old table; an empty database initializes directly.
No dual writer or temporary compatibility bridge ships.

Before an authorized release, build the reviewed `maintenance` image and run
`thread-storage-scan.cjs` through the historical-repair Job. The scanner reports
counts, sizes, envelope findings and an exact logical-history digest, with no
message text. Resolve invalid envelopes before proceeding. The writer
`thread-storage-cutover.cjs --scan-digest <digest>` is read-only unless
`--execute` is supplied. Both commands are admitted by the existing fenced
Job runner, and both sources are included in the maintenance image.

The operator's release order is:

1. Stop admission and let executing runs finish. Paused conversations retain
   their holders, reservations and replay markers unchanged. Set
   the service to manual scaling with zero instances and verify it is disabled,
   with no traffic tags (tagged revisions escape service disabling).
   [Cloud Run documents this service-disable operation](https://docs.cloud.google.com/run/docs/managing/services#disable).
   Disable login for the runtime database role and wait for its sessions to
   close. The writer verifies `NOLOGIN` and zero sessions; it does not terminate
   sessions or change roles itself.
2. Scan again while drained and execute the writer with that exact digest.
   Kysely owns the migration transaction and ledger. The writer locks the
   authority and thread tables, refuses still-executing runs, checks
   the scan digest, splits every message, and compares PostgreSQL JSON values
   before removing the old column. Failure rolls back the schema and data.
3. Require a clean post-scan with the same digest and no damaged normalized
   rows. A retry verifies the completed migration and never rolls later
   migrations backward. Archive the content-free scan and execution evidence.
4. Keep the service disabled, restore runtime database login, and release the
   reviewed application through the normal migration/privilege/full-probe gate,
   submitting Cloud Build with `_DEPLOY_SCALING=disabled` (the default
   `automatic` deliberately refuses this state). Keep the ordinary merge trigger
   disabled for this release and submit the reviewed merged commit explicitly.
   Manual zero scaling removes the service's automatic minimum and maximum;
   the disabled state must not be checked as if those bounds were still present.
   The runner owns the service scaling flags and deploys with `--scaling=0`
   without automatic `--min` or `--max` flags. It proves the new Ready image and
   100% desired/observed traffic while still disabled, then restores automatic
   scaling and the configured minimum/maximum together with an etag-fenced
   service PATCH. It allows two minutes for minimum-instance provisioning
   plus the verified revision's startup probe budget, including its initial
   delay. For the production probe this allows six minutes after resuming.
   A terminal Cloud Run reconciliation failure ends the wait immediately.
   Success requires the same Ready revision, immutable image, untagged
   traffic, and automatic scaling bounds. Any failure before the PATCH
   leaves the service disabled. Verify its exact
   revision and traffic, public probes and authorized cold conversation resume.
   Do not restart the old image against the converted database. A failed release
   stays in maintenance until a compatible image is ready.

The maintenance window includes migration and application deployment; it is not
a zero-downtime change. Restoring the old storage format would require a
separately reviewed conversion, so the migration's `down` refuses.

## Conversation source retention cutover

The source-retention release follows incremental transcript storage. Use the
same direct maintenance window above, with the merge trigger disabled until
the final reviewed image is ready. If both changes land together, run the
transcript cutover first and this source cutover second, then release the final
combined commit. Do not resume an intermediate image against either changed
storage contract.

The reviewed maintenance image contains
`conversation-source-scan.cjs --bucket <media-bucket>` and
`conversation-source-cutover.cjs --scan-digest <digest> --bucket <media-bucket>`.
The writer is a dry run unless `--execute` is supplied. The scanner reads only
existing GCS content, starts no extraction, and emits counts, byte totals and a
digest without source text. Its digest covers Project ownership, exact available
content and each reference's disposition. Review the verified, baseline and
unavailable counts; baseline text cannot prove what an old turn read.

After runtime drain and `NOLOGIN`, rescan and execute that exact digest. The
writer holds the authority, thread and asset tables, refuses executing runs,
rechecks the scan, retains all content/links, verifies every copied value and
writes its receipt through Kysely's migration transaction. Any failure rolls
back the entire change. A retry verifies both the receipt and retained snapshot
without rereading potentially removed Library objects. Ordinary deployment
refuses historical references until this cutover has completed.

The maintenance Job must have read access to the chosen media bucket. The
current migration service account has Cloud SQL access but no bucket read grant;
prepare this as an explicit release prerequisite. Before the drained scan, grant
`roles/storage.objectViewer` on that bucket to the migration service account
(`gcloud storage buckets add-iam-policy-binding gs://<media-bucket>
--member=serviceAccount:<migration-service-account> --role=roles/storage.objectViewer`).
After the verified receipt is archived, remove exactly that added binding with
`gcloud storage buckets remove-iam-policy-binding` and the same arguments.
Record the prior policy first; never remove a pre-existing grant. This temporary
read grant needs release authorization and grants no storage writes. The normal
migration identity remains the only database writer; runtime privileges stay
unchanged. Verify the migration ledger and archived receipt, then use the
same disabled-service release procedure above. The full runtime probe now checks
retained links rather than requiring Library origins to survive. Cold-resume
verification should include an older document, an image, and an explicit current
Library selection. No reverse conversion is supplied.

## Benchmarking

Linux image builds emit `NOVA_BUILD_PROGRESS` at the start of each Next phase
and every 30 seconds, with a final sample after it exits. Samples report elapsed time, cumulative
build-container CPU time, cgroup memory usage and limits, the worker's available
memory, and OOM counters when the kernel exposes them. Compare samples around
the last Next milestone when a build stalls. `NOVA_BUILD_PHASE` records elapsed
time and the exit outcome when each subprocess finishes.

`cloudbuild.benchmark.yaml` builds and inspects the full final image with a fresh
build ID, real public configuration, pinned Action key, and real Sentry map
uploads. It does not push an app image, execute a database Job, or deploy. It
pushes a private benchmark migration artifact and disposable compiler caches.

```bash
gcloud builds submit --project=commcare-nova --region=us-central1 \
  --config=cloudbuild.benchmark.yaml \
  --service-account=projects/commcare-nova/serviceAccounts/nova-build@commcare-nova.iam.gserviceaccount.com \
  --gcs-source-staging-dir=gs://commcare-nova-build-cache/benchmark-source \
  --substitutions=_CACHE_MODE=warm
```

Use `_CACHE_MODE=cold` for a cache-free control. Measure cold and warm builds on
the same default machine and include cache restore/export costs. The release
targets are under eight minutes cold and under four minutes warm, measured
through successful production deployment and public verification. A build-only
benchmark cannot establish either release target.

## Correlating error reports

Server `log.error` and `log.critical` preserve the original thrown value for
Sentry exception grouping and attach the SDK's returned event ID to the Cloud
Logging record as `labels.sentryEventId`. Search Cloud Logging by that exact ID
from a Sentry event to locate its structured log, even when there is no app or
run identity. An SDK capture ID is not proof of ingestion: local-disabled
reporting, SDK filtering, or delivery failure can leave a log without a stored
Sentry event. Browser error relays that explicitly skip duplicate Sentry capture
do not acquire another event ID.

Shared MCP tool and work-lifecycle failures report the tool name, private work
identity and request identity when available; saved-app execution also carries
its loaded Project and run identity. Reporting does not include tool arguments;
tool, work, request and run identities remain diagnostic-only fields. The logger indexes Project, work,
tool, operation and phase alongside app/run/user identities in Sentry tags.


### Private export storage

Private downloads expire after one hour or sooner when their authorization,
Project, contents or destination change. The export gateway checks access
before reading each part. A subsequent preparation or the bounded
`scripts/reclaim-lookup-storage.ts --max-batches` drain deletes expired
parts by generation and refunds their Project charge after verifying deletion.
A lost write acknowledgement remains charged while its possible write settles.

The media bucket requires uniform bucket-level access and enforced public
access prevention. Its `private-exports/` rule makes an object eligible for
deletion one day after creation. GCS applies lifecycle actions asynchronously
and publishes no upper bound on deletion lag. A rule change can take up to
24 hours to propagate. The gateway enforces the one-hour visibility limit
throughout this interval. [Google Cloud lifecycle rules](https://docs.cloud.google.com/storage/docs/lifecycle)

For the first release, inspect the bucket and save its current metageneration.
`python3 scripts/infra/manage-deployment.py export-lifecycle --action install --if-metageneration NUMBER`
shows the candidate. Its `--apply` form requires deploy approval, updates only
the lifecycle field and verifies every rule and the new metageneration.
The preceding capture and pending-upload rules stay in effect. For rollback
use `--action restore` with the verified post-update metageneration. A change
by another operator requires a fresh inspection.

### Preview device restore order

The schema job creates `preview_restore_order` and its expiry index before
the candidate serves Preview. The table starts empty. The first restore of
each device records that device's delivered case IDs. Existing case and
submission data require no scan or backfill.

After rollout, open a Search that uses a positional case read, then add a
backdated case for the same worker. A second restore on the same device
keeps the first case and appends the new one. A new tab starts a fresh
restore. If a device needs a fresh restore, reopen Preview in a new tab.
Rows expire after seven days without use and are eligible for bounded cleanup
on new restores. Deleting the app or moving it to another Project removes
its old device order. The previous runtime can serve against the additive
schema during rollback.

### Imported Search headings

Existing documents need no conversion. A new HQ import or change review can
write language fallback choices on a Search heading. The previous reader
cannot open a document or replay a mutation that contains these choices.
Check a restored checkpoint with
`npx tsx scripts/scan-blueprints.ts --count-values labelFallbacks` to see
which current documents contain them. The count describes current documents.
It can miss an earlier import or edit in history.

Keep the release's database checkpoint and matching revision before opening
writes. After the first import or change review that writes one of these
choices, recover forward to a reader that supports it. A return to the
matching checkpoint requires drained writes and restores the app and its
history together.

### Submit wording on menus listing shared forms

An older Nova adoption can hold an HQ source snapshot that includes a Submit
translation for a listed form while its Nova document has no entry. Publishing
over that source offers an HQ review before replacing the wording. The review
compares the previously deployed Nova document with the live HQ reading.
An override the deployed Nova revision already held can still be removed
through a normal Nova edit. Keep the prior deployment baseline and application
revision together when recovering an older adoption. Existing documents need
no database conversion.

### Worker case identity

Run `scripts/scan-worker-profile-origins.ts` on the restored checkpoint before
release approval. Record the count of worker cases, legacy null external IDs,
external IDs that differ from the device key, and duplicate device keys. Legacy
nulls keep their current row and saved values. Investigate duplicates against
their saved case history. The migration adds the profile origin column to the
live case table and to active App Test namespaces. It copies the
existing worker key into the origin column, preserving case identities, owner,
external ID and all case property values. The live table's two indexes over the
origin are built concurrently once the migration batch commits
(`lib/case-store/fixedCaseIndexes.ts`).

After the migration, verify an existing worker case, a new one and a form that
changes either identity through signed Preview. Verify that a profile save
creates the native replacement and keeps the original record and history. Retain
the matching database checkpoint and app revision. The origin column is safe to
leave in place during application rollback before any rekeying writes. Once a form
or profile has used the new identity behavior, recover forward or restore the
matching checkpoint with writes drained. Removing the origin column would lose
the association needed to distinguish those cases from an initial Preview.

### Submitted case property values

The cutover changes stored case property declarations for active, retired and linked record types. A submitted empty update leaf now remains present. A skipped leaf preserves the previous value. A fresh Time answer stores the same bare clock that HQ indexes. The migration marks existing `Z`-suffixed values declared as Time so Preview keeps the wall clock those workers were shown. The original text remains available for recovery. Preexisting explicitly zoned Time values also carry provenance for rollback. Values with an explicit UTC offset convert to the worker’s time zone when loaded into a Time question. The migration records the same provenance on every device snapshot Nova keeps beside the live cases: each submission receipt's case changes and each live App Test's worker sessions, read against the snapshot's own stored types or else the declarations of the store its cases came from. A replay of such a receipt and a continued App Test then read those clocks as the live case does, and no reader tells a snapshot saved before the cutover from a later one. A signed opening made before the cutover uses a version the new reader refuses, so Preview asks the worker to reopen that form. Earlier rows with a missing property cannot establish whether a worker once submitted an empty leaf.

Run `scripts/scan-submitted-property-values.ts` against a restored checkpoint before approval and again during the drained cutover. Record the old and new declaration counts, tagged clocks on cases, tagged clocks in the archive, clocks in retained receipts and App Test sessions (`retained_snapshot_clocks`: before the cutover, the clocks it will tag; after it, the clocks it tagged), and values requiring the new reader. Preserve a database checkpoint and its matching application revision. Drain case and App Test writes before backfilling, and keep them drained until the new reader and writers are serving. An old writer can still emit an ambiguous clock. The Kysely migration replaces exact prior declarations in the live case schema and in existing App Test namespaces while keeping case property text intact. The scan includes those namespaces and requires read access to them. The migration batch holds the live case table locked from its first change to `cases` until it commits, so case reads of the serving revision also wait for the whole batch, including this clock tagging and the worker key copy above. Verify that the old declaration count reaches zero and the tagged clock counts, `retained_snapshot_clocks` included, agree with the drained scan before reopening writes. Verify a skipped update, a present blank, and old and new Time values with identical text through signed Preview and case search.

New signed openings use a version that the previous reader refuses. The recovery scan also checks retained submission and App Test snapshots for clocks the previous reader would misread; after the cutover an untagged Time clock in one is a new value. The reverse path removes the snapshot tags, which the previous reader does not know. The previous decoder requires its original declaration shapes. Use the migration’s reverse path only while the scan reports zero values requiring the new reader. Otherwise recover forward or restore the matching checkpoint with writes drained. A historical tagged clock does not identify which writer produced it. Use the original submission when recovering its intended spelling.

### Search indexing on already-adopted apps

An HQ app can return Search results without indexing those cases. Run
`scripts/scan-hq-search-result-mode.ts --out <private-plan>` on the restored
checkpoint and again with writers drained. The scan reads the retained source
from the original HQ app. It includes recoverable apps and retained source
from a stopped publication. An explicit Nova setting stays in place.
If HQ has already overwritten a source, the current baseline can establish
only the saved setting. A profile request to index cases needs the live
project flag to confirm the effective mode. Use Review for each active
target the scan lists and verify the result with signing enabled in Preview.

After rollout approval, apply the reviewed plan with
`scripts/migrate-hq-search-result-mode.ts --plan <private-plan> --digest
<reviewed-digest> --execute`. Each repair retains the existing HQ comparison
and records the reviewed Nova revision. Rerun the scan and verify signed
Preview, a later HQ comparison, and the next publish against an unindexed
Search. Keep the database checkpoint and its matching application revision.
To roll back after a repair has been used, recover forward or restore the
matching checkpoint with writes drained.

### Shared case keys on already-adopted apps

Run `scripts/scan-hq-keyed-case-origins.ts --out <private-plan>` on a restored
checkpoint. The scan pairs held case-ID prefixes with the same app, Project
and HQ claim, including claims a recently deleted app can recover. Inspect
the plan and repeat it after the rollout’s writer drain. The original Step 7
migration and its receipt stay in place.

The scan finishes over every app whose stored records agree with each
other. It stops only on records that contradict themselves (evidence that
names a different app or Project, a gap in an app's sequence, an ended
publication whose saved HQ source no longer matches its record), which is
no matter of what this version can read. An app whose claim needs evidence
the scan does not hold is not planned: the plan names it under
`needsEvidence` with its head sequence and what it needs, and the scan goes
on to the next app. Each
line it prints carries identifiers, counts and sequences only, never app
content, so it is safe to share. The first line is the totals
(`apps` planned, `needsEvidence`, the plan `digest`); then one line per app
that needs evidence, with `need`:

- `identity-archive`: an HQ import receipt's identities differ from today's
  and cannot be rebuilt. Export the archive for that `receiptId` as described
  below and scan again with `--identity-archive`. Beside an unreadable range
  this is asked for whenever the receipt differs from today's identities,
  even where the difference shares no case key (a form's recorded HQ id, a
  media path): Nova records no publish's compile sequence, so it cannot
  rule out a keyed case change held only inside the range.
- `checkpoint` or `original-source`: existing Preview cases depend on an HQ
  source the live database no longer holds. Connect the restored checkpoint
  as described below and scan again.
- `unreadable-history`: the claim depends on app history this version of
  Nova cannot read. `unreadable` lists each range as `from` and `through`
  sequences, with the first refused edit's sequence, its position in its
  stored batch and, when it is a plain word, the retired mutation kind.

Production's `app_changes` is permanent and keeps edits saved under earlier
mutation schemas, behind each app's later fold baselines. The scan reads
every fold baseline document and every stored edit this version can read,
and stops a segment at the first one it refuses. It never reads an old
stored shape another way. A claim that needs nothing from such a range is
planned or reported clean as usual: an HQ import receipt whose identities
are the ones held today, or whose identities the readable history rebuilds
exactly, needs nothing from it. A claim that could depend on it is reported:
a receipt the readable history cannot rebuild (`identity-archive`, with the
range), existing cases under a case-ID prefix no readable case change
accounts for (`unattributedCasePrefixes`), an HQ key whose original case
change was not found beside the range, or a published revision inside it.
A publication behind the app's latest fold baseline that no certified
comparison carries across it is read at its own revision, as far as this
version can: a revision inside an unreadable range is reported the same way.
No evidence this version reads can rebuild the documents inside such a
range, so an app reported with `unreadable-history` stays as it is: the
repair never changes it. Record its app id and ranges with the rollout.

When a later publication removed a form from a shared key, the scan reads
the same app and Project's immutable snapshots and the confirmed mutations
between them. It checks each prior form and case change against the exact
prefix from that publication. When publishing stopped or another Nova app
took over the HQ claim, the scan can recover the prefix from the ended
publication's saved HQ source. The app, revision, form namespace and case
change's position must all agree. Separate HQ targets can supply evidence
for separate groups of forms. A later publication can add members under
the same key while retaining the original membership.

An HQ edit can move a form to a different key. When the old source or
import identities prove that change, the form follows the new key and its
old Preview cases stay under the earlier key. When existing cases could
belong to either history, the scan asks for the earlier source or import
identities before applying the repair.
During HQ change review, Nova can recover a key that returns after a period
away. The immutable placement history retains the earlier namespace and
the case IDs that belonged to it. The review uses those IDs when the
restored key returns, including after a form has moved or been removed.
The reader uses the target's recorded mapping to resolve a wire prefix.
A candidate prefix that matches a locally derived Preview ID can also be
literal HQ input and follows the observed deployment identity. The mapping
retains the original scope when an app created in Nova first publishes its
derived prefix. Adding a second block to an established new key uses that
same namespace even if the original block previously used another one.
The one-time repair writes verified legacy membership to the app's
case-key history even if the original case change no longer appears in
the current document. The scan may run before the case-key history schema
is installed (a missing table holds no recorded keys); install the schema
before applying the repair, which writes there. Applying the reviewed plan
stores evidence and any adapted placements in one transaction. The app can keep using the original case
rows through subsequent HQ changes and Project moves.

If a later HQ edit removed the last ledger override, the scan can recover
the old group from a successful import receipt. It accepts reconstructed
identities only when their complete digest matches the same HQ app claim.
When the scan requests an identity archive, run
`scripts/scan-hq-keyed-case-origins.ts --export-receipt <receipt-id>
--out <private-archive>` against a restored checkpoint that still holds
those identities. It verifies the original receipt before exporting.
Pass `--identity-archive <private-archive>` to both the scan and the
repair. The same receipt must still verify during repair. Preserve the
checkpoint and private archive through the rollout.

An app can lose a shared grouping when it takes an HQ edit that removes
a form. This applies to apps brought in from HQ and to apps Nova created
in HQ. A scan reports a removed case change that can still identify
existing Preview cases when its membership needs verification. The scan
also reads the app's own retained case keys while a restored claim waits
for another app's pending HQ write. Connect the restored, independently verified pre-edit
database as `NOVA_KEY_ORIGIN_CHECKPOINT_URL` for both the scan and repair.
The checkpoint connection reads the archived source in a read-only
transaction. Its binding to the same Project, app claim and immutable Nova
revision is checked before the source supplies old case-key membership.
When an app moved Projects, the scan follows the recorded Project at each
historical revision and repairs the app in its current Project. An HQ
source refresh can keep its original fold certificate. The archive must
hold both that certificate and the verified refreshed source digest.
The source can supply only the case changes this HQ target held. A Nova
edit made after the target's last possible read does not supply evidence
for the target.

A source comparison can span a form addition, removal, a renamed
submitted data root, or a switch from an answer-based key to generated
UUIDs. Recovery matches the older key using the last revision published
to that target and the saved binding and create type. A valid generated
UUID at the old path clears the current keyed binding. An unreadable or
ambiguous binding still needs earlier evidence.

When the worker's answers determine a new case's type, the key ledger
records the empty type declaration from the saved Case Management block.
The existing case-ID derivation uses that declaration, so a case's
concrete type never changes its already-published namespace. The
schema-first rollout accepts both fixed declarations and calculated
ones. Once a publication records a calculated declaration, keep that
schema during forward recovery. A database rollback that restores the
older constraint requires restoring its matching checkpoint.


After approval, use `scripts/migrate-hq-keyed-case-origins.ts --plan
<private-plan> --digest <reviewed-digest> --execute` with the candidate’s
migration connection. The repair applies only the planned
entries. It prints each app the plan names under `needsEvidence` with
`"result": "needs-evidence"` and changes nothing for it, and a plan that
names one app both ways is refused. Each app’s original revision and HQ evidence must
still match. A retry verifies the recorded batch against the original plan;
if an unmigrated app changed, scan it again. Verify that the rescan plans no
entries, that every app it still names under `needsEvidence` is one the
reviewed plan named with the same `need` (record those with the rollout),
and that signed Preview reaches the same case from both forms.
Check that Review can still compare a later HQ edit against the existing
publication, even where an intervening Nova edit is unpublished. Keep the
pre-cutover checkpoint and matching application revision. Once workers can
submit against shared keys, use forward recovery or restore the matching
checkpoint with writes drained.

Bringing in shared Save to Case keys uses the recorded HQ case-ID prefixes and
keeps existing Preview rows under their original IDs. This needs no case-ID
migration. If Preview finds distinct cases holding the same key under former
per-block namespaces, keep a recovery copy and compare their histories, values
and incoming connections before correcting the duplicate. A conflict stops the
affected Preview submission before any case writes. Recover the intended case
before retrying. The original HQ case namespace remains in the deployment ledger.

A form that calculates a case's type writes a new Blueprint expression slot.
An undeclared result can also leave case rows without an app case-type
definition. Recover with a reader and writer that understand the slot and
preserve those rows. A rollback to an earlier application binary needs its
matching database checkpoint once an app has saved a formula, and that
checkpoint will omit later case transactions.

A form brought in from HQ can retain its direct timestamp calculation,
the native cast of a starting value, or a direct case write that uses the
calculated answer's runtime class. These use optional Blueprint settings
and require no migration of existing calculations or case rows. After an
app saves one of these settings, recover forward with a reader that
understands it. To restore an earlier binary, drain writes and restore
the matching app revision and history together. Review case transactions
made after that revision before restoring case data. Republishing the
recovery revision to HQ is a separate action that requires checking the
current HQ version.

Older baselines sorted starting-value assignment keys. Publishing pauses for an HQ review when that baseline contains more than one assignment in an action. Review compares the former Nova revision with the current HQ reading, which carries the assignments in their stored order. Applying the review records that order with the deployment's source baseline and keeps edits elsewhere in the app.

### Preview case selections

The migration job installs additive tables for saved list choices and direct-link
arguments before the application starts serving. Existing case data needs no
backfill. Nova binds each selection to a specific signed Preview run. Its rows
expire and are reclaimed independently of case rows and durable submission
receipts.

When recovering to a previous application revision, leave the additive tables
in place. Builders can reopen the list or link to start a new run. Confirm a
previous submission by its receipt before trying it as a new form entry.
