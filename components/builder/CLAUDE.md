# Builder Components

## The header is the app's, not the builder's

**`BuilderHeader` renders no header.** The band is mounted once in
`(app)/layout.tsx`, above both route groups, so crossing between the app list
and the builder cannot rebuild it — the app list and the builder are one page
wearing different menus. The builder's controls can't go up there with it
(Preview, undo/redo, the save indicator, and Publish all read stores that live
under `BuilderProvider`), so they stay in the builder's tree and PORTAL into
the band's cells, and `BuilderHeader` claims the band alongside them. Height,
insets, the mark, and the wordmark's width rule live in `components/ui`
(`AppHeader`, `AppChrome`, `headerSlots`, `headerMotion`) and nowhere else —
re-spelling any of them here is what produced two headers 8px apart with their
marks 4px apart.

Two consequences worth knowing. The account control belongs to the BAND, so the
access-mask quarantine travels as `showAccount` on the claim rather than as a
local unmount. And the builder's clusters arrive animated but leave instantly
(no `AnimatePresence`): they go when app access stops being resolved, and a
control mid-fade is still visible and still takes a click.

**`/build/new` has a second form**: `?design=<designSessionId>` reopens a
pre-app design from the Designs-in-progress list — still the app-less builder
(conversation + derived progress stage, no tree, no Preview), hydrated with
that design's session-targeted thread; a session that has since materialized
redirects to its app.

**`/build/new` claims nothing until a build starts.** No app exists there, so
the screen is still the site with a composer on it and the nav and the Project
switcher still belong; the band changes hands at the moment the
app lands, where the menus leaving, the word being drawn into the sphere, and
the tools arriving are one gesture. "No app" is `phase === Idle && appId ===
undefined`, and both halves are load-bearing: `phase` keeps the band in lockstep
with the chat's centred-to-docked morph, which reads the same value, while
`appId` excludes an EXISTING app whose blueprint happens to be empty — a build
interrupted before its first module lands reads as Idle and would otherwise
wear the site's menus inside a real build.

`build/[id]/layout.tsx` covers an EXISTING app twice over, because a hard load
has two distinct gaps. `BuilderBandClaim` claims in the first client commit,
ahead of a page that awaits an authorized snapshot and its threads. A
server-rendered `data-nova-build-open` marker plus one `:has()` rule in
`globals.css` covers the first PAINT, which no claim can reach: the band is
mounted above both route groups, so its server render is structurally
unclaimed. That claim also carries `handoff: false` — a page that opened as a
build never had the word to draw in, and the band cannot work that out for
itself.

Two builder-owned decisions ride on that band. **The mark is the exit**, which
is why the builder can hand the wordmark back: the app being built carries its
own name in the structure sidebar's app row, and a second name on the screen
makes the reader decide which one they are looking at. And **`/build/new` is the
exception**: with no app yet, the whole lockup stands there as Nova's own
presence (there is no hero logo over the chat box — the logomark breathes, and
two of them running the same wave stops reading as presence), so a build
starting is the moment the word is drawn into the sphere it will leave by.
`BuilderHeader` reads that off `phase === Idle` alone, so the collapse and the
chat's centered-to-docked morph are one gesture on one tick.

**The notice chip sits in the band beside `BuilderAccessStatus`.**
`notices/AppNoticeChip.tsx` is a ghost `Button` holding a violet `Badge` that
counts the migration notices this member has not dismissed ("1 update to
review"); it shows with the toolbar, opens nothing by itself, and renders
nothing once every notice is dismissed. The builder page loads the notices in
the same request as the authorized snapshot and `BuilderProvider` holds them in
`notices/AppNoticesContext.tsx`, together with every deployment entry the
Publishing cards read, since a card's note outlives the dialog's dismissal.
Grouping and ordering live in the pure `notices/appNoticeModel.ts`; each line
comes from `lib/notices/migrationNoticeCopy.ts`. "Got it" in
`AppNoticeDialog.tsx` dismisses for this member alone through
`dismissAppNoticeAction`, and the context drops the notice locally, because
serving code never writes one.

## Creation never navigates

Every way a receipt reaches the client (the design build's
`data-app-materialized` frame, the blank-app Server Action's return value, and
the bring-in's create route) hands it the SAME receipt (identity, the server-resolved Project capability, the exact
sequence-1 blueprint and its canonical digest, the cursor) and land it
through ONE installer, `ChatContainer.installCreatedApp`, behind the same
strict `parseAppMaterializationReceipt` boundary (the digest verifies in the
background over the shared canonical JSON text). It promotes `/build/new` to
`/build/{id}` through `pushBuilderHistory`, the builder's own History-API path,
never the Next router: a route change swaps `BuilderProvider`'s `key={buildId}`
and rebuilds every store under it, severing a live run and discarding the
document just installed to fetch state the client already holds.
A brought-in app's receipt holds one more key, `adoption`, and is admitted as a
second exact key set; `ChatContainer`'s `landCreatedAppReceipt` is the one
function both the blank path and the bring-in flow call. One creation does load
a page: an app brought in to a Project this tab is not scoped to. The receipt
is parsed as always, and then the tab loads `/build/{id}`, because there is no
run to sever and the tab's stores belong to another Project, so nothing of this
tab is worth keeping. A receipt for another Project is still never installed in
place. The flow that brings an app in is a state of `/build/new`
(`components/bring-in`), inside `ChatContainer`'s tree, so its app lands
through the same installer.

When a blank or brought-in app lands in this tab, the receipt is installed
outside history. `landCreatedAppReceipt` then starts tracking immediately.
The first edit has Undo even if the builder never opens chat or reloads.
A design build starts tracking when its run ends.

That is also why `createStarterApp` does NOT `revalidatePath("/")` the way the
app-list actions do. Those run FROM the app list and revalidating it IS their
refresh; this one runs from `/build/new`, and the router re-render carrying the
revalidation restores Next's own canonical URL, undoing the promotion. The app
list is dynamic (it reads the session), so it is fresh on arrival regardless.
The same holds for `router.refresh()`, which is why Check connection reads
`GET /api/commcare/connection` through `CommCareConnectionContext`'s
`refresh` and not through the router.

## Builder state — three sources of truth

The builder's state is split across three stores, each with a distinct lifecycle, and each reached ONLY through its named domain hooks (raw stores and selector-accepting hooks are lib-private; Biome enforces it):

- **The URL** owns *where you are* and *what's selected* — `lib/routing` parses the path into a typed `Location`. Intra-builder navigation goes through the History API (`useNavigate`), never Next's router (a router call would force a server RSC re-render on every selection change).
- **The doc store** (`lib/doc`) owns the blueprint and undo/redo. Every UI edit dispatches through `useBlueprintMutations`, which runs the commit gate — a rejected edit never reaches the store and its findings surface inline or via a toast.
- **The session store** (`lib/session`) owns ephemeral run/UI lifecycle (preview mode, sidebars, the active run's event buffer, staged uploads). None of it is undoable or persisted, and every lifecycle signal is *derived* from a few base fields — never add a shadow flag.

Under multiplayer, a fourth, non-store owner mediates persistence: the **reconciler** (`lib/collab`, mounted by `ReconcilerProvider` inside this stack for non-replay sessions). The doc store is still the display + undo source of truth, but `useAutoSave` never PUTs directly — it dispatches the human delta to the reconciler, which owns the diff base (`confirmedDoc ⊕ sentPending`), the durable stream, and 409/reload recovery. A remote peer's edit arrives as an inbound frame the reconciler folds into the store via a `beginRemoteApply` bracket; `useAutoSave`'s first gate is `remoteFrameApplyInProgress` so a server-applied change never bounces back out as a PUT. See `lib/collab/CLAUDE.md`.

## Builder performance boundaries

Large apps stay interactive by keeping each source of truth projected at the
smallest consumer. URL hooks in `lib/routing` share one parsed location per
path/topology snapshot and expose primitive module/form/field projections;
layout, presence, providers, and tree rows must not subscribe to a complete
`Location` when an event-time read or one identity answers the question. Doc
hooks likewise select stable entity/ordering references, and cross-cutting
providers put their changing context value behind a memoized leaf boundary so
a resource refresh does not reconcile the Builder merely because its provider
function rendered.

The initial Builder graph contains the persistent shell and the screen named by
the route, not every possible workspace. Chat, inspector bodies, Project data,
case-list authoring, and uncommon Preview screens load at their owning boundary;
their lightweight external-store/provider ancestry is stable from the first
render and the heavy controller stays mounted after first use so drafts and
scroll state survive. Do not move those imports back into `BuilderProvider` or
replace a lazy boundary in a way that remounts its children. Large forms begin
summarized and expand explicitly, while the virtual form list owns the mounted
row window. Preview keeps visited screens through `Activity`, but its engine
only rebuilds for changes that affect the active form runtime; metadata-only
document snapshots are queued into the existing runtime so submission still
uses the exact current document.

Every user-visible performance change is checked with
`npm run profile:react` against the production-shaped large fixture. Preserve
semantic waits and compare component commits together with browser event
processing and CPU traces: development wall time includes profiling overhead,
animations, and scheduled frames, so it is not an interaction budget by
itself. A new broad document, route, or context subscription on a persistent
Builder ancestor needs evidence that no narrower projection can express it.

Preview's XPath evaluator is a separately built public Worker so its OpenJDK
runtime never enters the Builder's main-realm route graph. Its request URL and
message handshake both carry `NEXT_PUBLIC_NOVA_BUILD_ID`; if a rolling deploy
serves an already-open Builder a Worker from another build, the host retires
the request and hard-reloads onto one coherent client instead of waiting for a
timeout or mixing protocol implementations.

## Worker-content language lens

`BuilderLocalizationProvider` is the one Builder/Preview projection from the
canonical source document to the selected worker language. The selection is
owned by the `lang` URL query parameter, falls back to the app default, and is
preserved by every History-API navigation. Structure rows, canvases, case-list
authoring, and running Preview consume the provider's localized projections;
they never walk `doc.localization` or implement fallback independently. The
provider owns URL/context selection; document projections and snapshot caches
live behind the named hooks in `lib/doc/hooks/useLocalization`. The Languages
workspace consumes `useLocalizationWorkspace` for its immutable inventory.
`useField` / `useModule` / `useForm` return that projection, which has already
chosen one file per media role, so an editor of one language's own files
(`media/FieldLanguageMedia.tsx`, `media/useNavigationFileLens.ts`'s callers)
reads the stored entity (`useStoredField` / `useStoredModule` /
`useStoredForm`) to tell a language's own file from an inherited one. A write
that replaces a whole carrier the projection shows (the inspector's choices
write, `OptionsEditor` through `withStoredOptionMedia`; the case list menu
entry, `CaseListMenuItemSection` through `caseListMenuItemWithSlot`) starts
from the stored entity's files, never the projection's, or it drops every
language's own files and makes the shown language's file the shared one.

A language renders only through the registry derivation helpers (endonym,
English qualified name, direction); no ISO code appears in any Builder
surface, with the `?lang=` URL value as the one technical exception. The
add and change dialogs disclose in order: Language (search by name through
the lazily loaded registry chunk), then Writing system (a required Select,
rendered only when the language has more than one customary writing system,
with no default), then Regional conventions (always skippable; the general
option is first). There is no free-code entry anywhere: the registry is the
selectable world, and a typed Set 3 code resolves through search like any
other query.

The global header selector stays visible while a target is active. App setup's
Languages workspace is the authoritative source/target review surface: it owns
catalog management, copy-from-an-existing-language, status filtering, coverage
diagnostics, translation editing, and navigation to each unit's owning Builder
screen. Its search covers both source and selected-target text;
the structure tree likewise filters and highlights the localized labels it
actually renders. Source and target comparison panes each use their language's
own text direction. Ordinary Builder edits to worker-facing text write the
selected target overlay; structural IDs and authoring-only metadata always edit
their canonical slots. Preview applies the selected language's text direction
only to worker content, never to Nova's authoring chrome.

A question's or choice's translation is edited in the Languages row with
`RefLabelInput` chips under the unit's form scope, as a draft
(`savesOnCommit={false}`) the row's Save button commits. Its answers may differ
from the source's: the save stores the entry with `valueMode:
"independent-values"` (`authoredTranslationValueMode`), so Save is never
disabled for a reference difference, and Mark as reviewed on an out-of-date
ordinary entry whose references its source has since changed saves it the same
way (`translationReviewModel.ts`). The token editor (`ProtectedProseEditor`,
`protectedProse.ts`) remains only for a case property option's label, where
Save is disabled against the currently visible invalid protected-token text.
Missing units may save an explicit source-identical reviewed value. Inline target editors return the commit outcome: a refusal keeps
the draft mounted and shows the finding instead of closing and losing the edit.
`protectedProse.ts` owns token serialization and draft validity, with reference
equality based on canonical identity rather than object-key order. Its tests
exercise that production model without a DOM. `languageSelectorRows.ts` owns
label/qualifier derivation. The real language journey in
`e2e/tests/app/localization.spec.ts` covers the picker, saves, URL/reload lens,
Preview answer preservation, and draft/copy-source reconciliation across tabs.

## View-only members (read-only builder)

A Project **viewer** (the `view`-only role) opens the builder read-only. The build page resolves one atomic `{projectId, role, canEdit, baseSeq}` snapshot; `/build/new` resolves the same tuple from the active Project with `baseSeq: 0` while its in-memory store and reconciler remain dormant. Both creation paths carry that captured `projectId` back as `expectedProjectId` and authorize it directly, so another tab changing the session's active Project cannot redirect the pending build. Chat creation returns the complete server-derived tuple plus the exact sequence-1 canonical starter blueprint and its module/form/field UUIDs. The client strictly validates that receipt, installs its blueprint under a remote-apply bracket, and only then activates multiplayer against that same confirmed base; it never reconstructs a starter or promotes a persisted empty app. The session store owns its mutable capability tuple (`useCanEdit()` / `useAccessPhase()`), and `BlueprintEditableBridge` reacts to it through `BlueprintEditableContext`. Three layers make it airtight without per-control paranoia:

1. **Data backstop (the choke point).** `useBlueprintMutations` and `useUndoRedo` all read `BlueprintEditableContext` through the one `lib/doc/builderWriteAdmission.ts` — when `false`, every gated dispatch and undo/redo no-ops with a "view-only access" message, so no canvas affordance can mutate the doc even if its control wasn't hidden. `useAutoSave` and the reconciler both refuse to PUT when `!canEdit`.
2. **Affordances hide.** The chat composer (the SA is the edit mechanism) hides like replay; `BuilderHeader` swaps the edit cluster (save indicator, undo/redo) for a "View only" badge and the structure sidebar's app-settings gear (`AppSettingsButton`, in its app row) renders nothing; the app-tree "+" insertion strips, `TreeRowDelete`, inline `EditableTitle`/`TextEditable`, form-row drag, and the field-inspector destructive controls all gate on `useCanEdit()`. Preview + local Export stay (a viewer may preview and download), but HQ upload and media upload/delete/attach/replace/remove do not. Event handlers re-read the matching live capability: `projectCanEdit` for Project files and data, effective `canEdit` for blueprint changes. Both require current access and retain their captured Project scope, so stale controls cannot authorize a write. The account file manager stays browse/preview-capable for viewers.
3. **Server enforcement is the authority.** Every write path (`PUT /api/apps/[id]`, `/api/chat`, MCP) independently re-gates at `edit`, so the UI flag is a UX nicety, never the security boundary.

The same effective capability enforces the initial-build boundary for an
editor. After design materialization, `projectCanEdit` keeps chat and Project
file operations available but
`canEdit` stays false while `buildUnfinished` is true: the committed app tree
fills in read-only around the central progress card, and no human autosave can
race Nova's remaining slices. The chat picker and account Files manager permit
uploads, unreferenced-file deletion, and extraction under Project edit authority.
Chat can attach an uploaded or existing file to a typed answer while the app is
locked; selecting media into the blueprint still requires app authoring authority.
Project data controls also use Project authority without changing when their
workspace mounts or relaxing admin/owner requirements for destructive operations.
Whole-build completion releases the app authoring lock. After a
settled interruption with committed work, the app tree remains inspectable but
locked: no partial-plan transition can mark it complete or unlock authoring. A
viewer sees the same stopped state without controls. Provider, transport,
transaction, and lost-response recovery resume the exact attempt. A recoverable
turn that has already sealed its stream exposes one **Resume build** action;
the durable incomplete stage restores that action after a cold reload. An error
app with a nonterminal orchestration head also projects incomplete, closing the
window where an infrastructure fault settled the app before it could append a
failure event. It is
editor-only, submits no new message, and carries only the redrive capability,
which makes a fresh exact-build claim without redesigning the frozen plan. A
deterministic failed plan/slice exposes no retry control and cannot be reopened
by another chat turn. A completed app's original design-backed
conversation remains ordinary editable history: its retained design-session
identity does not re-arm the lock after `buildUnfinished` is released.

## Publishing

**The dialog publishes; App setup's Publishing section manages.** The one
publish flow — destination select, project-space compatibility check, the publish
itself, and the landed outcome — lives in `PublishDialog`. Everything a
publish leaves behind — the full record per project space, Check status,
workers, setup notes, and publishing again — lives in the Publishing
section (§ App setup — Publishing below). The two share one record fold
and one state-label table, the pure model in
`app-setup/publishingSectionModel.ts`, so they cannot disagree about what
a target holds.

The Publish dialog owns a synchronous shell and a recoverable lazy body
(`PublishDialog` / `PublishDialogBody`). Its import must never suspend the Builder:
React hides suspended trees and disconnects their layout effects, which also
interrupts Preview's motion-owned layout. The inspector and Publish share
`lib/ui/recoverableLazyModule`; loading and retry stay inside each surface.
The shell keeps its heading, dismissal and dimensions through loading and error.
Destination selection precedes a separate review step; required decisions and
consequences remain visible, supporting explanations expand through Details,
and published destinations expand separately. The body scrolls between fixed
header and footer. Step navigation focuses the persistent heading in the same layout commit, before
the dialog recovers focus from the removed step button.
Deployment records, compatibility checks, uploads and downloads wait for the
reconciler's human save barrier before reading the server document. The dialog
reads records again when the saved app changes. Direct upload waits for that
read so the review reflects the lookup details the app can send. If Upload
finds a local edit whose stream echo has yet to arrive, it refreshes the
review first. Closing, scope changes and connection changes retire outstanding
results. Destination changes also expire consent. A connection refresh that
removes a space follows that same path.

A publish returns a durable deployment record, and `DeploymentStatus` renders
it: the progress states as a ladder with only the reached
ones filled, each rung stating its own condition in text so nothing is conveyed
by fill alone, and the pending reason printed beside a rung that has not been
reached. `incomplete` draws as a refusal rather than a rung, with the failure
and the phase a retry resumes at. **Never call an uploaded app released, live,
or ready for workers** — Nova cannot make a version or release one, so those
rungs are watched rather than performed, and Check status is what advances
them. Anything an earlier publish left behind on CommCare HQ is named on the
same card. `DeploymentStatus` takes the Workers panel as a composed
`workers?: ReactNode` slot: the Publishing section fills it, every other
surface (the dialog) passes nothing, which is what makes the
one-credential-surface rule structural rather than a convention.

The dialog reads the records when it opens, before a publish creates one.
They drive target-aware copy: the form says whether the selected project space
gets an in-place update, a fresh app, or the empty app an earlier try made
(`nextPublishAction`, the same predicate the publish applies), claims neither
while the records are still loading or unavailable, and the landed hero says
which happened. Published destinations expands compact per-target rows
(`compactTargetRows` in the model: domain, status label, an amber stopped-partway
note, an update-vs-fresh line) with an "Open Publishing" affordance, never a
second set of full cards.
Record identity is `(server, domain)` on every one of these reads: a key
reaches exactly one CommCare HQ installation, so a row whose record lives on
another says so instead of claiming what publishing again would do, and the
form's update-vs-create blurb consults `nextPublishAction` only for records
on the connection's own server.
The dialog keeps ONE copy per target: the open-time read
seeds a store, and the publish response and every Check status upsert into it,
so the landed hero and the rows can never show the same project space with
disagreeing contents, and a fresh deployment survives the status resets a
destination-select change causes. Every dialog upsert also bumps the session
store's `deploymentRecordsRevision`, which is what tells a mounted Publishing
section to reload its own records. A refusal renders the ATTEMPT's own failure
(`refusal` on the response) beside the shared record; the record itself
carries a failure only while genuinely `incomplete`. One refusal is answerable
from the dialog: a lookup table on the project space that Nova did not create
arrives as `refusal.resourceConflicts`, and each one gets its own UNTICKED
checkbox. A "use the existing tables" shortcut would be one click from
overwriting a table that merely shares a name, which is the failure the refusal
exists to prevent. Ticking is per attempt and never remembered — it clears on a
dialog reopen, destination or connected-server change, and on a landed publish, because the ledger remembers the
decision from then on. `RemoteChangeChoice` stands beside `ResourceConflictChoice` in
`PublishDialog.tsx`: where a publish stops on `hq_changed` it lists every
change made in CommCare HQ since Nova's last push and offers to discard them,
bound to the digest of the list the person saw. Where the app itself changed
and its list of changes is drawn, an admin or owner is also offered Stop
publishing here (`StopPublishingDialog`), and an editor is told who can. The
dialog's target names the HQ app the person is deciding over
(`StopPublishingTarget.hqAppId`): from a card, the HQ app its record holds;
from the refusal, the HQ app its app change names (`identity`), so neither
waits on the records being read; the stop ends that app's mapping or
nothing; where the app publishes to another HQ app by then, the server's
sentence says so and the surface reads its records again. The dialog holds
the target it opened with until it closes, so records read again under it
never move the HQ app a second press names; opening it again names the one
the surface shows then. For
an app brought in and not yet published, the review step states what the
first publish changes (`FirstPublishLines`), from `DeploymentView.firstPublish`.
Where a refusal carries
`refusal.placementMoves`, `PlacementMoveChoice` offers to move those Save to
Case changes to CommCare HQ's Case Management settings with one unticked
**Move them and publish**, bound to the offer's digest; it and the Save to
Case row's **This project space has it** answer one question, so ticking one
unticks the other (`publishOutcome.ts::withAcceptedMoves`, `withConfirmation`),
and the answer clears after every response. `publishOutcome` carries
`remoteChanges`, `placementMoves`, `placements` and, on the landed arm,
`appPreviewNote`. A viewer sees the ladder
without the button (`canRefresh`), because checking writes what it observed;
the button is also withheld when the record is one checking cannot answer.

**Changes made in CommCare HQ are one panel with two homes.**
`HqChangesPanel` reads a review of what changed in CommCare HQ since Nova's
last publish, bring-in or bring-in of changes, and offers the ways on: bring
the changes in, use CommCare HQ's version (removing what changed in Nova, which
its second list names), publish over them, or stop publishing here. It is
drawn in the publish dialog, where `RemoteChangeChoice` gives it the app's item
when the app's change has `canBringIn`, and in the Publishing card's
`HqChangesDialog`, opened by the card's See what changed after Refresh from
CommCare HQ answers `changed-in-hq` and by the header's See what changed in
CommCare HQ. Every state, choice and word is the pure
`hqChangesPanelModel.ts`'s, from `lib/publish/hqChangesCopy.ts`; the
component sends the request `nextRequest` names (`hqChangesClient.ts`, the
`/api/commcare/changes` routes' stage streams) and draws `panelView`. A table's
answer is held with the review entry it was given against (`answeredTables`),
and a review that comes back keeps it only where that table's entry is the same
(`lib/deployment/reading/projectData/reviewTypes.ts::keptTableChoices`, which
the bring-in's `carryAnswers` shares), so a table whose apps, columns or offers
moved is asked again. While the
review loads, and in its own choices, the panel is the item's controls, so the
item's parts, its Publish over this and the stop block are drawn only under an
account or a stop (`drawsItem`); a review with nothing to bring in but a read to
record sends that bring-in once. Recording an unchanged app clears only
the app's item and consent. The dialog keeps every table and place visible
with its own choice and waits for **Publish over these changes**. A plain
**Upload** sends no consent to overwrite changes. The dialog can retry
automatically when the app was the only item, the saved app still matches
and there are no new changes to review. A peer edit calls for a fresh
review. When a Stop response is lost, the next current read refreshes the
Publishing card even if a peer edit superseded the first read. It settles
the dialog only while the same operation is still current.

Formula completions and rename sources include properties known only by
their restored names. Starting values, native columns, map and order
sources, simple Search fields, related record IDs, choices and write
pickers keep the authored property grammar. A formula completion inserts a quoted
property reference when the name falls outside the hashtag alphabet.

A published take held by a case-property rename shows the recorded moves in
place of the bring-in action, including when the list of changes removed in
Nova is empty. A reused name can have different recorded origins: the panel
asks the person to check the current properties and saved values in that case.
The card's publish over closes its dialog and opens the Publish dialog through
`requestPublishDialog`'s `discard`, which the dialog sends and states under
the plan line with **Publish over these changes** as its button. Under the
answers whose sentence names publishing over and stopping as the ways on (an
account of what Nova can't hold, a held change, and a review unavailable as
`base-too-large` or `nova-defect`, `bodyNamesWaysOn`) the card has no item to
stand in for them, so the panel draws the two itself (`panelView`'s `waysOn`): Publish over CommCare HQ's changes opens the
Publish dialog on the project space, where the publish stops on the change
with its own Publish over this, and Stop publishing here (or the editor's
line). Before it sends a bring-in the panel registers the batch id
(`lib/deployment/hqChanges/batchId.ts`) with the reconciler, so the reload its
own commit forces shows no notice in this tab. That reload still closes every
dialog of the tab (the access gate masks the builder, quarantines floating
layers and the header's controls unmount), so the answer is held in the
session (`hqChangesBroughtIn`): the panel holds it when its bring-in answers
after it is gone (`hqChangesRequester.ts`'s `answeredAfterStop`) or when it
leaves during the reload showing the changes are in, and the Publish dialog
when the reload closes it on its destination step. Once access is resolved
again, `PublishPanel` opens the Publish dialog on that step and
`HqChangesDialog.tsx::HqChangesBroughtInHost` (mounted with the header's
controls) draws the card's dialog on its status line from the held answer
until the person closes it; a close while access is not resolved is the
reload's and keeps it. On the card, a review whose changes remove nothing in
Nova draws Publish over CommCare HQ's changes only after a bring-in the
commit gate refused, whose sentence names publishing over. The panel's requests go
through `hqChangesRequester.ts`, a start/stop pair built once per panel, so a
replayed mount (Strict Mode) sends its aborted review again; a bring-in is
never stopped. A route that refuses before its stream (no edit access, an
ended session, a body it can't read) is said as what it is
(`hqChangesClient.ts`), never as a lost connection. A card whose project
space the check when the builder opens found changed says so and offers See
what changed without a Refresh first, so the header's button lands on a card
that answers it.

**The check when the builder opens never holds the builder.** `HqChangesCheck`
(mounted in `BuilderProvider` beside `LocationRecoveryEffect`) renders nothing
and is a Route Handler's `fetch` to `/api/commcare/changes/check`, never a
Server Action, since a tab's Server Actions run one at a time and the builder's
deployment reads are Server Actions. Its one effect starts once the builder is
`Ready` or `Completed` for a member who can edit, so the builder is drawn
first, and aborts on cleanup. Its one output is the session's
`hqChangedTargets`, which has no "checking" value, so no component can wait on
it, and every failure is dropped without a word. The field loses a project
space when its panel answers, a publish lands there or publishing there stops,
and empties on a reload whose reason is `hq-changes`.

`DeploymentWorkers` sits inside each record's card in the Publishing section
and is the ONE place a worker's password is ever shown. Every call's answer —
the accounts made, their once-shown passwords, the latest refusal — is held in
the builder session per target (`provisioningOutcomes`, folded by
`foldProvisioningOutcome`), never in the panel: the panel unmounts on an
ordinary App setup section switch, and the docs promise a password stays until
the person leaves the page. Passwords render above any refusal the
same call carried, because a call that stopped partway still made real accounts
and Nova stores no copy of their passwords. The panel stays quiet until the app
is on that project space, since the places a persona stands in only exist there
after a publish. A username already in use gets the same untickable-by-default
treatment a lookup table does, for the same reason: a shared name is not
evidence of ownership, and here it is somebody's account. A refusal naming
levels of managed places nobody confirmed takes workers
(`worker_levels_unconfirmed`, the refusal's `levels`) renders one unticked
checkbox per level on the first attempt. On a later refusal, the panel keeps
ticks for the levels the refusal still names. The next call sends all ticked
codes as `confirmWorkerLevels`. Withdrawing a worker-level confirmation asks
again when making workers at that level. The dialog's landed
hero points at it with "Make workers in App setup" instead of mounting a
second panel.

`PublishPanel` owns one `PublishDialog` with a single destination selector for
direct CommCare HQ upload, a CommCare HQ app file, or a mobile app file. The
selector's supporting line explains the current option; only its fields and
action change below, while shared prerequisite information keeps one stable
place in the dialog. The panel is memo-isolated in the header band and takes
no props: connection state comes from `CommCareConnectionContext` (provided in
`BuilderLayout`, shared with the Publishing section), and the section's
"Publish again" reaches it through the session store's one-shot
`publishDialogRequest` — the panel consumes the request, clears it, and opens
the dialog preseeded to that target (`preseededDomainSelection`). Opening
Publishing from the dialog navigates with `pushBuilderHistory` directly, never
`useNavigate`, whose `useLocation` subscription would re-render this
memo-isolated pair on every selection change and doc edit.
Show project-space compatibility before the action, never for the first time
after the user commits. File options have no selected project space, so they
show which app capabilities need support and say Nova has not checked the
destination. Direct HQ upload checks the selected project space on open, on a
destination change, and on **Check again**. A required capability that is
missing or could not be checked disables direct upload and offers that retry;
the large-Search performance advisory never disables it. The server repeats
the authoritative check before any remote write, so a stale browser result can
never publish into an incompatible target. Its compatibility report replaces
the earlier browser result: a newly blocked target disables Upload and stays
blocked until **Check again** returns a fresh ready report. Viewers may use the
file options but never receive the direct HQ option. The dialog consumes the
shared semantic report from `lib/publish/projectSpaceCompatibility.ts`; do not
re-detect app features, copy the probe's flag table or the manifest's gate
entries into React, or expose literal HQ setting names. Every blocked notice names the target project space and links
to the public project-space compatibility guide in a new tab.

Access is live, not mount-captured. Any reload/gap/typed write-authority response
immediately pauses editing, masks the Project workspace, clears registered
Project-scoped client state, and fetches blueprint + access + cursor atomically.
Pending edits remain in the reconciler: an Editor snapshot resumes them, a
Viewer snapshot keeps them displayed but paused, and only confirmed loss of
`view` shows the access-removed boundary. Reconnect is neutral/polite rather
than an error modal. A receiver-version rejection performs one session-latched
hard refresh; a repeated rejection has its own “Nova needs to refresh” page and
explicit 44px Refresh action, never false access-loss copy or a reload loop.
The synchronous boundary also retires case/media request continuations and
decoded media elements, strips Project attachment refs from the retained chat
projection, blocks that thread until its destination-authorized transcript is
hydrated, removes scoped toasts/actions, and quarantines body portals from the
source generation. Header controls whose floating surfaces portal outside the
mask (including the account menu) are unmounted until access is authorized, so
there is no visible trigger for a deliberately quarantined popup. App-owned
chat text and unsent composer drafts stay mounted;
if the boundary stopped an optimistic user turn before persistence, only its
absent trailing text/id is folded after the authoritative transcript (fresh
objects, with no source metadata or tool parts). An authoritative thread-read
failure remains blocked behind a durable reload action rather than risking a
stripped transcript write-back.

The running form's attachment lane fences the same transition at the form
owner, not per mounted field: `FormScreen` synchronously installs
`{ appId, entryKey, formUuid, projectId, actorUserId, ownerId, scopeEpoch,
accessPhase, canEdit }` for the current entry, and every queued
upload/retarget/clear carries the exact stable slot key and checks those live
coordinates before and after awaited work. Missing authority is read-only, not
an implicit test mode. A changed tuple aborts its network continuations but
keeps the entry's stable slot, draft, diagnostic, and Submit blocker. Dirty
signature ink is generation-tagged and re-encodes exactly once if the same
entry regains editor authority; it is never silently discarded during an
access refresh.

## Edit vs preview mode

Edit is a frozen, stateless view: inputs empty, validation suppressed, submit bar hidden, and ALL fields render regardless of relevant conditions (hidden ones as compact cards) so the full structure stays editable. Preview is a persistent sandbox: values survive round-trips through edit; validation resets on exit; blueprint mutations recreate the engine but restore only user-touched values, so edited defaults show immediately.

## App setup — Users & personas

`app-setup/` edits the three flat user collections. Text whose intermediate
state can be invalid — worker-information labels and saved keys, accepted-value
lists, role names, and persona names — drafts locally through
`DraftCommitField.tsx`. Names and keys commit on blur or Enter; newline lists
commit on blur, Apply, or Command/Ctrl+Enter. Only a passing normalized value
saves, and Escape restores the committed value. A refusal stays visible beside the
draft, including when a multiplayer peer changed the same value while the local
draft was open, so typing never loses characters or silently clobbers the peer.
The three Users collections read `builderWriteAdmission` before enabling Add,
row inputs, value selectors, persona assignments, and removal. While Project
lookup definitions load or fail, one workspace notice explains the pause and
its retry uses the catalog provider. Permission visibility remains separate:
viewers still read the rows, and disclosures, pagination, cancellation, and
local drafts remain available through a catalog pause.
Selection controls remain immediate because every offered choice is valid by
construction. Add focuses the new entity's name, successful removal returns
focus to the section's Add action, and the required switch uses the full row as
its label target. `AppSetupWorkspace` is an `@container`; keep subsection
responsiveness scoped to the workspace rather than the viewport. Persona values
have three real states and no magic-string sentinel: absent inherits the role's
value (or means no authored value when there is no role value), `""` is an
explicit blank override, and a nonempty string is explicit. Select controls use
private numeric item identities so authored values such as `__none__` remain
ordinary choices. Each value edit dispatches its own semantic mutation rather
than replacing the whole role/persona value bag. XPath and predicate pickers
bind custom worker information by UUID and display its current saved name; a
rename updates chips and completions live without rewriting the AST. Predicate
source menus keep **Worker information** (UUID catalog only) separate from
**Other user field** (explicit raw built-in/external name); typing a custom
slug in the raw source never upgrades it to identity, and a missing custom UUID
stays visible as an unavailable reference rather than exposing the identifier.
Built-in worker fields remain name-backed and admit XML-safe hyphens after
their first character. A raw name that is not built in is refused at commit
(`undeclared-worker-field`, with the inline presentation "Add this as worker
information in App setup, then choose it here"; a declared slug typed there is
`worker-property-read-by-name`, "Choose this worker information from the
list"), and the source family's admission probe names a built-in key so the
family itself stays offered (`termEditorModel.ts::buildTermAdmissionProbe`). Removing custom worker
information first queries the shared reference index: while a condition or
calculation reads it, the subsection lists the owning settings and offers no
destructive action; once unreferenced, one gated batch clears its role/persona
values and removes it. Entry disclosures stay mounted while collapsed, so
invalid/refused name, key, and accepted-value drafts plus their explanations
survive both collapse and switching between rows; Base UI retains the hidden
panel's focus/inert semantics. Persona removal remains
disabled until the owner-wide retained-case count succeeds; the confirmation
states that rows of current or retired case types remain stored under that
persona and may still appear in unfiltered data views, without implying
deletion or reassignment. Preview identity and expression-source menus expose
ordinary mutually exclusive choices as checked radio-menu items; color is only
a secondary cue, not the selected-state contract.

`PreviewIdentityMenu` and `PreviewSetupNotice` read the shared domain
`workerReadiness` projection through a narrow doc subscription. The entry notice
explains the member/worker distinction and missing saved place assignments;
it links to identity setup and recorded disposable journeys. This is authored
configuration guidance, not a new access gate or deployment-readiness verdict.
Role conditions, real records and saved assignments remain the runtime's inputs.
The notice is a labeled region, not a blocking alert, and its actions wrap on
compact screens. Opening identity setup leaves Preview before navigation, so the
authoring controls are visible. Under 640px, the Preview and worker-language
controls retain their accessible names and 44px targets while showing icons; the
identity control keeps a truncated worker name. This fits the shared header
between its home and account controls at 320px. The platform choice is a group in the identity menu, so the band still fits at 320px: **Runs on** lists Web Apps and Android above **Running as**, a platform the app does not declare shown disabled with the reason (`This app runs only on Android`), and the trigger's icon is the platform's glyph. Choosing the other platform returns to app entry and keeps the worker's claims. Under **Running as**, **Release 3 claimed cases** (`Release 1 claimed case` for one) shows while the running worker holds claims, counted by `countClaimedCasesAction` each time the menu opens; choosing it calls `releaseClaimedCasesAction`, invalidates every effective case type and says in a toast that their device no longer holds them. It is builder chrome, never simulated-app UI. A recorded journey never changes the live Preview identity. **Preview search and map settings** in the same menu opens `PreviewSearchSettingsDialog`: the destination to preview searches against and, in `PreviewSearchSettingsForm`, the Project's revisioned settings there (time zone, maximum results, the Web Apps record map, property matching rules), editable by an editor and read-only for a viewer. `PreviewSearchConfigurationProvider` (inside `BuilderProvider`) holds the catalog the stream's `preview-search-settings` frames deliver through `subscribePreviewSearchSettings`, only while access is authorized and for the session's Project, plus the destination chosen for this app and scope epoch, and resolves the facts Preview's search plays (`resolvePreviewSearchFacts`). A save names the revision the form started from; when a teammate's save lands first, the form keeps the draft and offers **Keep my edits** (each changed setting carried onto the newer revision, `searchSettingsEdit.ts::rebasePreviewSearchValues`) or **Use latest settings**.

## App setup — Organization

`app-setup/OrganizationSection.tsx` presents one authoring concept over two
stores: levels and place-information fields are flat Blueprint collections;
places are an app-scoped, revisioned Postgres tree read through
`useOrganization`, which subscribes to the production organization client.
That client owns the write queue and read lifetime, and keeps already-requested
saves bound to their original app after navigation. The store snapshot is the
only source for place rows. Level
and property edits use the ordinary mutation gate; every place write flushes
pending blueprint changes first and then carries the latest organization
revision. Persona assignment offers only live places whose level holds workers,
stores main place first, and never invents a reassignment for cases. Archive
confirmation is server-described: subtree, displaced personas, owned cases,
and any fixed-place or next-level owner rules the tentative archive would
break. Such an owner-rule blocker disables the gesture until its form rule
changes. Place rows own edits to their external ID, parent, and custom values;
creating a place collects the same level-applicable values, and required values
keep its Add action disabled. Each custom-value save sends one `valuePatch`
entry, then rebases the complete local value bag from the authoritative returned
row, so keeping a draft cannot overwrite a peer's edit to an unrelated
property. The actual `placeDraft` state owner keeps scalar clocks, the accepted-row
chain, custom-value drafts, and explicit peer recovery outside React. Its
requests pass through the real serialized organization client. Changing back
to the original level can still leave a different value bag; that remains
protected and offers Apply place information. `placeTreePage` follows the open
identity in the same projection that chooses rendered rows, so a peer reorder
does not briefly remove the draft owner.
Property controls author the required and accepted-values contracts
and preflight every existing place so a catalog change cannot create a
cross-store state the server would refuse.

Where the app's places are a copy CommCare HQ manages, the organization read
says so (`OrganizationView.hq`, from the client's last complete read).
`ManagedPlacesBanner` says where they live and when the copy was refreshed,
offers Refresh from CommCare HQ and Open in CommCare HQ (the address and
whether this viewer is connected there come from
`readManagedPlacesViewAction`), invites a member with no connection on that
server to connect in place of Refresh, and keeps what a refresh pressed in
this tab answered (the places kept for a persona, an owner rule or an
automation) until the tab's next refresh or reload. Places offers no add, edit, move or archive
control while they are managed; Levels stays editable and states above them
what Nova assumed; Personas, with none yet, says a persona is how Preview
shows those places. The builder's prechecks count the places the commit
counts: archived ones too where Nova manages the places, live ones only in
a managed copy, where an archived row is a place CommCare HQ no longer lists
(`organizationUi.ts::placeBlocksChange`, `levelOccupancy`). A level removal,
a level change or a place information change those places block is refused
before any commit with the sentence that sends the author to CommCare HQ and
Refresh, or, for a place CommCare HQ no longer has, to what uses it
(`levelRemovalRefusal`, `organizationLevelPatchIssue` given the snapshot's
`managedPlacesContext`, `placeInformationChangeRefusal`), never one telling
them to move a place Nova can't move. The control and the answer's lines are
`organizationUi.ts`'s, pure and tested.

## App setup: Automations

`app-setup/AutomationsSection.tsx` edits the Blueprint's canonical automation
union. `automationEditorModel.ts` owns the draft transitions, recipient admission, reminder parsing, and date/schedule/reference projections used by the editor. A new rule is born as one complete valid object with caller-minted UUIDs;
editing works on a local complete copy and saves through
`replaceAutomation`, which derives the shared item-granular mutation grammar.
An open editor fingerprints the authoritative automation: if a peer changes or
removes it, Save and Remove both refuse with a visible conflict and keep the
person's local work for comparison. A changed rule tells the author to close
and reopen it to review the newer version; a removed rule says to close the
editor and never offers a nonexistent rule to reopen. The portalized dialog establishes its own
container for every `@md` layout; App setup's outer container does not cross the
portal boundary. Gate findings stay in persistent footer chrome while the body
scrolls, and the responsible control or repeated-row fieldset carries
`aria-invalid` plus its described error; the footer remains the sole alert so a
refusal is announced once. Exact top-level paths include server-modified days,
default language, restart property, and stop-date property. Empty recipient
and schedule-event arrays retain named group fieldsets after their last row
disappears, so those collection-level refusals also have a stable local anchor
without duplicating descendant-row errors. Comma-separated reminder intervals keep their
in-progress text locally while focused, report invalid text into that same
refusal path, and project only positive whole-minute lists into the canonical
automation; blur or Enter canonicalizes a valid list. Automation removal uses
an explicit inline confirmation: opening moves focus into the alert, Cancel
restores the newly rendered Remove trigger, and successful removal returns to
the section's Add action. Invalid reminder text survives blur and Save with its
refusal so the author can correct what is visibly wrong; it never snaps back to
an older valid list while leaving a stale error. Viewers receive the same expanded readable rule,
current-match information, and generated setup guide with every mutating
control absent or disabled; **View full definition** opens the complete editor
projection with its controls disabled, never a reduced summary that hides
recipients, changes, schedules, filters, or content.
The empty state is permission-aware: editors get the Add instruction and
viewers are told that a Project editor can add the first rule. In a new-rule
editor, changing the automation kind preserves the root UUID, custom name,
case type, match operator, setup-only instructions, and criteria valid for the
new kind; it resets kind-specific settings and says so beside the control.
The setup guide and case count share one authoritative refresh, but the count
is optional: a case-query failure stays local to the matching result and never
withholds the regenerated manual HQ guide. A resolved Server Action refusal
clears any prior count, guide, and copy receipt because the authoritative
snapshot was not granted. A rejected Server Action transport stays in the
section's retryable alert and retains the prior count and guide because it
returned no authoritative verdict. Only the latest still-mounted refresh may
replace that state or clear pending.
Because a disabled native button loses focus in real browsers, completion
restores the refresh trigger only when it started focused and focus did not move
to another control while the request was pending.
Place-backed conditions and recipients distinguish the first load, an initial
failure, a failed refresh, an in-flight refresh, and a genuinely empty live
place catalog. The editor names the state and offers the organization reload
action where it can help; adding or changing a place reference stays paused
until the catalog is authoritative. A retry's in-flight state takes precedence
over its retained prior warning. A saved reference whose place cannot be
resolved remains readable as **Saved place unavailable**, never as a raw UUID.
A place loading or refreshing notice owns one `role="status"`; its spinner is
decorative so the notice never nests a second live region. Nested automation
rows use the warm `nova-deep` well, the default `nova-border` hairline, and the
12px card radius rather than black overlays, white borders, or compact radii.

The section is structured vocabulary, never raw CommCare JSON: kind-specific
property criteria, one UUID-backed location criterion, the case-update-only closed-parent filter, explicit setup-only
instructions, typed update targets/values, recipients, content, schedules, and
worker-information filters. Forms, worker properties, organization levels, and
places resolve through current UUID-backed catalogs. HQ-only conditions choose
the structural UCR or registered-custom family and retain an exact setup note,
while case-update
server-modified age is a separate structured field; all are visibly omitted
from the case count. A count is read-only over real open case rows; the persistent note
states that Preview never updates cases, sends messages, advances schedules, or
installs anything in HQ. The regenerated guide names the exact HTML route,
privilege, cadence, cap, omissions, and unsupported historical IVR/callback
activation. A rule with any host-scoped condition, update target, update
source, or message reference has one guide caveat stating that every triggering
case needs exactly one live extension at runtime. Retained extra extension
indices make the case count unavailable, and HQ does not define which extension
it chooses as the host. Copy acts on the derived text only.
Regenerating a changed guide remounts its copy receipt so **Copied** can never
describe bytes from the prior guide.
An alert using a registered custom recipient or custom content handler also
names HQ's system-administrator save requirement; registration alone is not
presented as sufficient for a project administrator.
Content-specific caveats are equally exact: SMS Survey names Inbound SMS access,
and Connect names project-space support plus the requirement that every runtime
recipient resolve to a CommCare mobile worker with an active PersonalID link.

The HQ route is emitted as an actionable template (`/a/<domain>/data/edit/automatic_updates/`
or `/a/<domain>/messaging/conditional/`) beside its breadcrumb. The deprecated
run-on-save flag is never offered on a rule because HQ owns it as a project-wide
switch. Survey content resolves its UUID to the current published
app > module > form path that HQ's picker displays; Nova UUIDs never masquerade
as HQ form identifiers, and the Builder uses that full path to disambiguate
same-named forms while persisting only the UUID. The required default-language control projects an empty
Nova value to **Project Default**, while an explicit code carries the target
project-language configuration prerequisite. Worker/group recipient IDs begin
empty with instructional placeholder copy and cannot commit blank or padded.
Every text control composes the shared `Field` stack and carries the repo's
noncredential input attributes. Dates use `DatePicker`, clock times use `TimeField` plus
the canonical clock parser, and Weekly/Monthly event days use closed choices
that exclude siblings and disable Add when exhausted. Removing any repeated
criterion, setup instruction, update, recipient, recipient filter, or event
hands focus to the next or previous enabled row action, then its Add action.
Nested creation controls use verb-first **Add ...** labels, and an exhausted or
unavailable control replaces that label with the exact reason it is disabled.
The switch label and helper copy take the shared disabled opacity only once,
including when an ancestor fieldset disables the editor.

Message subjects/bodies use the structural template editor. Literal controls
never parse token-looking text; projection doubles literal braces for HQ's
Python Formatter. **Case property reference** inserts an explicit scope plus
`(caseType, property)` identity part, while **Owner or recipient reference**
inserts a closed context/property part. Removal canonicalizes adjacent literal runs, and Save
refuses blank parts or unresolved properties. Registered custom IDs and HQ-only
instructions start empty with descriptive placeholders. Every authored select
passes `wrapValue`/`wrap`, so long place names and published
`app > module > form` paths remain distinguishable in the narrow dialog.

The editor makes the HQ form's cardinality and compatibility rules impossible
to author: case updates expose value/date conditions on case, parent, or host
properties plus at most one standard closed-parent condition; alerts expose
direct-case value/regex conditions and no date, closed-parent, or
server-modified condition. Both offer at most one live-place location
condition and an explicit descendant flag. The guide states that HQ accepts
and executes that form payload while its current visible editors hide the picker.
It also allows no web-user recipient or incompatible case-relative/email/case-group recipient
with Connect content, and no timed reset property unless the start is the rule
trigger. Singleton recipient choices disable once used; list recipients exclude
already-selected concrete targets. Descendant and location-level controls exist
only under a location recipient and clear atomically when that dependency goes
away. Each worker-property filter can be added once. Its accepted values are
individual literal/case-property rows: literal inputs preserve empty and exact
whitespace, case-property rows resolve custom properties by identity, and the
guide announces when the resulting exact JSON needs an HQ system administrator.
HQ filters only contacts that resolve to user accounts, so adding a filter
disables the case, parent/child-case, case-email, case-group, and registered
custom recipient choices; with any such recipient already selected, adding a
filter is disabled and the visible note explains the runtime scope. A
case-property filter value says that every triggering case must contain the
property because HQ's direct lookup raises if it is missing.
Closed-parent exposes no custom index or relationship. Exact HQ
literal inputs start nonblank, and switching dependent schedule choices clears
values the new form cannot save.

Property inputs always show Nova names. Setup guidance projects supported
standard names to the HQ model fields; status and dynamic-only standard values
refuse visibly. Email exposes one schedule-wide target form: plain text with the
Rich text emails prerequisite off, or rich HTML with it on. Switching the form
changes every email event atomically, renders only that body's editor, and
states that HQ sanitizes rich HTML and derives plaintext.

The timed editor projects the canonical runtime encoding into one selectable HQ
form (Custom Daily, Weekly, or Monthly). Content type and timing mode are schedule-wide; shared
Weekly/Monthly timing and content edits fan out to every event. Human day fields
use HQ's one-based Custom Daily values and exact Monthly day set. Weekly labels
project the stored offset through the schedule start weekday; changing the
start remaps and re-sorts offsets so the selected absolute weekdays stay fixed.
Case-property timing explains that, after trimming, a runtime value must begin
with `H:MM` or `HH:MM` and parse completely. It names accepted AM/PM and seconds
suffixes plus HQ's 12:00 PM fallback for blank, nonmatching, or unparseable
case data.
Dependent
survey controls clear and disable the same way HQ's form does, while the domain
gate remains the final cross-field authority.

Save and Remove pass the editor's opening fingerprint to the hook. The hook
compares it with the authoritative record in the same synchronous call that
derives and applies the granular mutations; a peer edit between render and
click is therefore refused instead of being overwritten or deleted.

Responsive behavior is owned by the App setup container. The list and editor
must remain usable at the 320px dock layout, and all repeated rows keep explicit
labels, remove names, keyboard focus, and visible refusal text. Add focuses the
new rule, successful removal returns focus to Add, and no meaning relies on
color alone.

## App setup — Publishing

`app-setup/PublishingSection.tsx` is the durable home of what publishing
leaves behind; the Publish dialog remains the only place a publish starts
(§ Publishing above holds the split). The section reads
`readDeploymentsAction` (a `view` read, so viewers see it) through
`usePublishingRecords`, whose one generation-guarded store per app
(`publishingRecordsStore.ts`) every mounted reader shares (the section and
each Connect ID field's published note, `useAppPublishedAnywhere`, which shows
the note when a failed load leaves no record to rule publishing out) — reading
once per `deploymentRecordsRevision`, which the dialog bumps, so a publish made
while the section is mounted reaches it — and renders one full `DeploymentStatus` card
per project space the app has reached, with the list of what stays as it is in
CommCare HQ with its date and Refresh from CommCare HQ (`keptListModel.ts`),
composing `DeploymentWorkers` into the
card's `workers` slot — the panel's one mount in the product. A card says
where a brought-in app came from, offers Stop publishing here to a member who
may delete, and draws an ended deployment from `deploymentEnding`, never from
the state: no ladder, no Check status, a link to the HQ app it stopped at
unless another Nova app publishes to that app now (`endedCardOf`), and a
Workers panel only for the passwords the page still holds there, with no way
to make a worker. A stop's answer is read after the ending landed, Preview's
whole answer with it, so it never reports a stop that landed as one that
failed; a stop that answers anything else, or whose answer is lost, reads the
records again (`StopPublishingDialog`'s `onRecordsStale`). Every state is
explicit: loading, a `role="alert"` load failure with Try again, a
`role="status"` refreshing line and a stale warning when a reload is pending
or has failed while held records still
render, a permission-aware empty state pointing at the header's Publish
button, and a not-configured aside linking to Settings when no CommCare HQ
connection exists (connection state comes from `CommCareConnectionContext`,
the same source the dialog uses).

"Publish again" renders under a card when the record's target is reachable
through the current connection (`publishAgainDomain`, which compares the
connection's server before the domain name — a key reaches exactly one
CommCare HQ installation); it never mounts a
second publish form — it writes the session store's one-shot
`publishDialogRequest`, which `PublishPanel` consumes to open the one dialog
preseeded to that domain. Check status is gated exactly as in the dialog
(`canEdit` and `checkStatusOffered`: an observable record with a live mapping
another Nova app has not taken); a refresh, a stop or a provisioning
result upserts the store under a fresh generation — superseding any load in
flight, whose stale answer is then ignored — and a refresh or a stop also applies its
`preview` answer through `useApplyPreviewDeploymentAnswer` (the dialog
applies a publish's too; an answer the server could not read changes
nothing). All derivations — the record fold,
the generation guard, compact rows, retry eligibility, preseeding, where an
app came from, the ended card, what a stop offers and answers — live in
the pure `publishingSectionModel.ts` and are unit-tested there, never in the
component.

## Preview mode

The running form and its authoring-test observations share the ordered worker
presentation rules in `lib/preview/engine/formPresentation.ts`. Automatic repeats
with only hidden calculations and no title or media have no visible shell.
Their calculations and submission effects remain active. Empty automatic
iterations add no instance headers; worker-added entries keep their controls.
`useVisibleFieldOrder` and `useVisibleRepeatInstances` preserve authored order
and concrete-instance relevance without publishing value-only changes.

One global Preview toggle (centered in the BuilderHeader — directly above the canvas for reach; `P`, Escape exits) flips the whole canvas to the running app. Breadcrumbs live in the canvas column's own strip so a long trail can never collide with the centered toggle. Their invisible natural-width measurement stays inside an inert clipping parent so a collapsed trail cannot add horizontal page overflow. **The mode flip is one layout commit choreographed by transforms** — centered (max-width) content can't track a sliding sidebar edge through layout (it stays pinned until the column narrows past the frame, then rushes), so the flip commits the final layout in a single render and everything that travels does so on the shared `SIDEBAR_TRANSITION`: **both flanks are the same shape — an in-flow SPACER that owns the layout width plus an absolute dock that slides via `x`**. Neither the app-tree panel nor the never-unmounted chat panel unmounts on a preview flip (unmounting the tree reset its scroll + expand + search; unmounting chat would sever the live run), so the preview flip is a transform + a spacer-width snap, never a remount. `AnimatePresence` still carries each flank's COARSE enter/exit slide (app open/close, the handset dock swap) — not the preview flip. The collapsed chat rail is a separate `AnimatePresence` element. Every centered surface is a `ContentFrame` gliding a delta computed from the column geometry (`ModeFlipGlideProvider`) — computed, not FLIP-measured, because Activity-swapped frames have no "before" box yet must stay edge-locked with the breadcrumbs. **New centered canvas surfaces must use ContentFrame** or they'll snap while everything else glides. Manual sidebar toggles keep the plain width tween. There is no per-surface preview affordance and no cursor-mode pill. Entering stashes open-state and closes both sidebars atomically (`setPreviewing`), so leaving restores the layout; keep the early return on no-op toggles — without it, entering preview twice overwrites the stash with `{ false, false }`. That close only selects the panel's CONTENT, it never unmounts it: the app-tree panel renders against the EFFECTIVE open-state (`structureStashed ?? structureOpen`), so an open tree stays the mounted `StructureSidebar` (scroll intact) as it slides off rather than swapping to the rail. The layout widths collapse off the `previewing` flag alone, so hiding the flanks never depends on that close.

Below the narrow builder breakpoint, both 56px destination rails remain in flow and the expanded structure/chat/properties surface opens as a contained shadcn/Base UI modal drawer over a scrim. Under 560px, the rails become a labeled 56px bottom panel dock so a 320px handset gives the canvas its full width; the same drawers remain one tap away and reserve the dock's vertical space instead of covering authored controls. Base UI owns initial focus, focus containment, document inertness, outside/Escape dismissal, and focus return to the retained rail or dock trigger; do not recreate those behaviors with listeners or a decorative overlay. The chat drawer uses `keepMounted` because its stream, draft, and attachments must survive every open/close and viewport transition. Docked or centered, that drawer is held open as a panel of the page, so it cancels every close request and lets the key go on (`BuilderContentArea`'s `onOpenChange`: `cancel()`, `allowPropagation()`): an open Base UI drawer otherwise takes Escape before the builder's own shortcuts, which leave alone a key a floating element took (`lib/ui/CLAUDE.md`).

The persistent right drawer animates its full `transform` so Base UI can observe
the exit through `element.getAnimations()` before applying `hidden`. Motion's
independent `x` animation does not participate in that browser lifecycle. A
viewport change keeps the same popup element, and reopening retained properties
must bring its controls back on screen.

## Flipbook (edit ↔ live) invariants

- Scroll sync captures the topmost visible field BEFORE the mode change and corrects `scrollTop` in a layout effect after; the anchor must be React state (the effect depends on it). If the anchor is hidden in the new mode, search outward from its index backward first. A ResizeObserver re-corrects during the ~200ms sidebar animation, then clears after 250ms. A row the running platform draws differently (help behind its button, Android's group header, choice media on Web Apps) keeps the anchor field; rows after it may move.
- **Two scroll containers carry `data-preview-scroll-container`**: the always-present outer (`PreviewShell`) is the live scroller; `VirtualFormList` adds its own inner one in edit mode. `document.querySelector` (BuilderLayout's capture + DOM-nudge restore) returns the outer — which IS the live scroller, so that restore only handles landing on LIVE. Landing on EDIT can't go through it: the edit canvas is a virtualized list that is destroyed on every flip, with off-screen rows not in the DOM. So the edit canvas restores through the virtualizer's OWN scroll-restoration API: on unmount `VirtualFormList` saves `{ offset: virtualizer.scrollOffset, measurements: [...virtualizer.measurementsCache] }` per form (`editScrollByForm` in the session store), and the next mount replays them as `initialOffset` + `initialMeasurementsCache`. Both are load-bearing: `initialOffset` (not an after-mount `scrollToIndex`/`scrollTop=`) because the virtualizer applies it in a layout effect on EVERY mount via `getScrollOffset()`, so it survives mount-wiring re-runs, the foreground mode-flip relayout, and a backgrounded tab — whereas an after-mount nudge gets stomped back to 0 by the virtualizer's own `_willUpdate → _scrollToOffset(getScrollOffset())` while the observed offset is still 0; and `initialMeasurementsCache` because without the real row heights the fresh list re-measures from estimates and the content drifts ~half a row per flip. Save reads the VIRTUALIZER's state, never `el.scrollTop` — the passive cleanup runs after React detaches the node, where `scrollTop` is 0. (An after-mount nudge and an `initialOffset`-only restore that reads `el.scrollTop` both pass in a backgrounded tab and snap to top or drift in a foreground one; verify scroll work in a FOREGROUND browser, e.g. Playwright, because a backgrounded tab pauses rAF and hides these.)
- Both renderers must land every row at identical X/Y — scroll sync can't rescue genuinely different layouts. Group/repeat collapse state lives in `FormLayoutContext` (mounted once per form), never in the virtual list, which unmounts on mode switch. Rows pad right with `depthPadding(depth)` (not `depthPadding(0)`), and live-mode labels wrap in `px-[5px] py-[5px]` to match edit mode's idle wrapper — without it every labelled row is 10px shorter live and the flipbook drifts.
- Group and repeat headers share `CONTAINER_HEADER_STYLES`: a 44px collapse target beside the authored title, with repeat type/count metadata on a separate full-width row. Metadata never competes for the title's remaining width. Keep this geometry in `GroupOpenRow`, `GroupField`, and `RepeatField`, including idle placeholder padding; do not shrink the edit toggle or move metadata beside the title at wider widths.

## ProseMirror trailingBreak — CSS fix, not DOM

prosemirror-view hardcodes a `<br class="ProseMirror-trailingBreak">` per block. Hide it only where it adds phantom height: `.tiptap .ProseMirror-trailingBreak:not(:only-child)` (sole-child breaks must stay for cursor positioning) and `.tiptap:has(> :not(p)) > p:last-child > .ProseMirror-trailingBreak:only-child` (the structural paragraph after block elements). Preview markdown sets `white-space: break-spaces` + `position: relative` globally to match ProseMirror, so mode switches don't reflow. TipTap 3's class is `tiptap`, not `ProseMirror`.

Preview engine readiness gates running-form interactions only. The edit canvas
stays interactive while the engine initializes or rebuilds; Project access and
build readiness remain the authoring gates. Runtime work must never mark an
inline editor inert during its initial focus.

## Scroll, selection, navigation

- Scroll-to-selection is a rAF loop, not native smooth — panel mount/unmount layout shifts make the browser abandon native `scrollTo` mid-flight. Cross-screen navigation scrolls `"instant"`.
- Clicking empty space never deselects (it would constantly dismiss the inspector).
- Selection is a URL replace; scroll is a separate pending-target request the selected field's wrapper consumes. Undo/redo scrolls directly — never through the pending mechanism.
- The edit guard (XPath editor with unsaved invalid content) blocks navigation two-strike: first attempt warns, second lets through, any keystroke resets. While an XPath editor is mounted, a clean draft follows the incoming projection. A dirty draft rebases (`xpathDraftReconciliation.ts::reconcileXPathDraft`) only when the stored tree is unchanged (the base and incoming texts print one `Expression` under the old and the new document) and the draft parses under the old document's scope. Each leaf of the draft whose identity prints differently in the new document is then respelled at its span: a field rename or move in every spelling, relative included, a worker-property slug, a Search answer, a data table or column, a choice's value, a datum id that follows the menu's shape. A leaf whose identity the new document lacks, a draft that does not parse, and any change to the stored tree fail closed. The editor reconciles on every document or lookup change (`useExpressionScopeRevision`), so a rename of something only the draft reads is respelled too; each reconciliation hands the next its reading of a parsed draft (`XPathDraftReading`), so a change elsewhere in the document never re-parses the draft and never conflicts. The idle display refreshes its chips on the same revision, so a relabel (same printed text) still shows the new label. If the local and remote edits replace the same text, the controlled CodeMirror value preserves the local draft and refuses save until Escape reloads the shared projection; later external projections update only the shared base and cannot clear that conflict. An external value prop never blindly overwrites focused work.
- Field uuid is the stable UI identity (survives renames); the path is only for mutation calls.

## Drag-and-drop

`pragmatic-drag-and-drop` + TanStack Virtual. Not `@dnd-kit/react`: its sorting plugin physically moves DOM nodes during drag, fighting the virtualizer's absolute layout, and its `position: fixed` overlay breaks under `contain: strict` — pragmatic DnD's browser-managed preview is immune to both.

- During drag, the hovered insertion row is REPLACED by a taller placeholder row (row count stays constant; one slot remeasures). When the cursor is over dead space, the last valid position is preserved — clearing it collapses the gap and flickers.
- At drop time the cursor is over the placeholder, so drop targets carry no useful data: the monitor stashes the resolved position from `onDrag` in a ref that `onDrop` reads. The placeholder registers as a drop target so the native drop is accepted (no snap-back).
- One monitor owns the mutation; row components never mutate. Drop-target payloads are a discriminated union in `dragData.ts` — add new kinds there so the monitor stays one switch.
- The cycle guard (`isUuidInSubtree`) runs in every `canDrop` AND defensively in `onDrop`, reading the doc store imperatively.
- The custom native drag preview renders into a library-owned offscreen container so the source element keeps its size — otherwise the virtualizer's ResizeObserver collapses adjacent rows mid-drag.

## Sections (pages)

A `section` is a page of the form: a root-only container whose questions render at depth 0 (a page is a break, not an indent). The edit canvas draws it as a `section-header` row (`virtual/rows/SectionHeaderRow.tsx`) over the shared `sections/SectionHeading.tsx` box, kicker "Section k of n" plus the inline-editable title, at the fixed `SECTION_HEADER_HEIGHT_PX`; the page has no close row, the next heading or the end of the form is the break, and an empty page shows the `empty-container` row in its `section` variant. Four rules bind every section gesture on the canvas:

- **Every gesture is a planner, applied through `applyFormSectionPlan`.** The insertion gap's picker asks `sectionGestureItems(doc, parentUuid, atIndex)` what the gap can do: the root of a sectioned form offers ONLY a new page (its "+" reads "Add a section"), a sectionless root offers the kinds plus "Split into sections here", a page offers the kinds plus "Split section here" (or "New section after this one" at its end), a group offers no page gesture. A page is never a flat kind in the menu, because its place is planned, not guessed. The rail's `SectionInspectorBody` applies `mergeWithPrevious` / `removeSectionKeepingQuestions` (naming where the questions go) the same way; the page's id and Move up / Move down ride the shared `FieldIdentitySection`.
- **Drag reads the one placement verdict.** `useRowDnd.canDrop` asks `fieldPlacementVerdict` for each of a row's landings (`landingContainerUuids`: a header lists its parent for the top edge and itself for the bottom), and `useDragIntent` re-asks with the resolved edge, so the placeholder never opens on a landing the gate refuses: a question at the root of a paged form, a page anywhere but the root, an add-entries repeat on a page, an add-entries repeat inside a group shown on one screen. `drop-section-header` is a `dragData.ts` kind with the same top/bottom split a group header has; `draggedRowSpan` (`dropNoOp.ts`) is what makes "dropped next to itself" a cancel for a page, whose span runs to its trailing gap.
- **Flipbook parity is the heading box plus the page.** Edit and preview render the same `SectionHeading` at the same height, so rows below land at the same Y; and the session's `activeSectionByForm` carries WHICH page is open across the flip: `VirtualFormList` records the first visible row's page on unmount and opens on the pager's page through `initialOffset` (`sectionScroll.ts::initialEditOffset`, never an after-mount scroll), and Preview writes the same slot: the Android pager on every page turn (and reads it), Web Apps' one screen as the author scrolls (`useScrolledSection`, the section whose heading is at or above the scroller's top).
- **The keyboard and the rail cross pages, never to the root.** `getCrossLevelFieldMoveTargets` gives a page's first / last question "Move to previous section" / "Move to next section" (`crossLevelMoveLabel`); a page itself reorders with plain arrows and has no Shift moves.

## Field wrapper is `div[role=button]`, not `<button>`

Children contain nested interactive elements; HTML forbids interactive content inside `<button>` and SSR parsers mangle the tree. Do not "fix" this. The wrapper sets `pointer-events-none` on children; text-editable zones punch back through via CSS, and the capture-phase click handler selects without stopping propagation for text targets so inline editing also activates.

## Undo / redo

The action runs gate → apply the recorded step → `flushSync` → focus hint → scroll → flash (it does NOT touch the URL — the selection stays put). `flushSync` is required (DOM nodes created by the undo must exist before focus queries); do not replace with rAF. The scroll brings the canvas field ROW into view; the flash lands on the edited property's editor in the rail. Focus restoration consumes a focus-hint string written by a delegated onFocus handler; never query `document.activeElement` (blur has already moved focus). Undo records no step during hydration or an agent write — the empty→populated transition must not enter history, and a whole run is one undoable unit. Do not remove the bracket calls.

## Field editor

Registry-driven: Zod schemas + kind metadata in `lib/domain/fields/<kind>.ts`, editor schemas keyed by `FieldKind` in `editor/fieldEditorSchemas.ts`. Adding a property = one schema entry; adding a kind = one domain file + registry entries. Move targets and first/last flags compute inline in the render body, not `useMemo` — reorder produces new Immer references without changing selection, so memoizing on selection misses it.

Optional expression entries use slot presence: `xpathEntry` and `defaultValueEntry` render an active row whenever the value is not `undefined`. A blank literal default and explicit true or false conditions remain authored expressions and stay visible for editing.

**Identity moves are stated before they commit.** `useBlueprintMutations`, its reviews and the history step run `withIdentityMoves`; a batch that moves where CommCare HQ keeps published answers opens `IdentityMoveDialog` and commits only on Make the change; an undo or a redo carries only the hold changes the kernel admits, restoring a recorded hold or moving one its content strands (`applyHistoryStep` over `recordedHolds`); a publish-placement conflict reopens the dialog with its own lead (`placementConflictReplay.ts::replayAfterPlacementConflict`, which plans the refused edits again over the reloaded document and offers them as one new edit, with **Leave it** to drop them).

A group's Show on one screen switch writes fieldList; a repeat's Rows editor (RepeatRowsEditor) chooses how rows come, refuses a count that isn't a whole number with Use a whole number, and states a query repeat's placement; Format text on a label or a choice writes plainLabel and on a help text plainHelp; a form's Format text in this form writes plainText. A Text question's Number keypad switch writes keypad, and the reference picker inserts a calculated value, in `ProseValuePopover` over the text's prose slot (`proseSlot` on `RefLabelInput`, `InlineTextEditor` and `TextEditable`), and a value draws as `lib/references/ValueChip.tsx`. The switch is `editor/fields/FieldListEditor.tsx`, always shown: on writes `fieldList: true`, off `fieldList: null`, and a group that holds a repeat whose rows workers add, at any depth, has it off with its reason (`lib/doc/hooks/useHoldsUserRepeat.ts`, the gate's `FIELD_LIST_USER_REPEAT`). The Rows editor is mounted on `repeat_mode` and offers **Workers add rows**, **A set number of rows** and **One row per case found**, each one `updateField` carrying the new mode and only its slot (`repeatRowsModel.ts` builds every write), a choice the repeat's place can't take disabled with why; **Use a whole number** is a lint action on the checker's whole-number finding (`XPathField`'s `lintActions`, over `lib/codemirror/xpath-lint.ts`) that commits the stored count inside an `int(...)` call node through the same gate, never a text edit, and the query mode's lines come from `queryRepeatPlacementLines`, with the held suffix where a publish keeps the placement. A label's **Format text** is a toggle in its inline editor's toolbar (`TextEditable`'s `formatText`, built by `components/preview/form/useLabelFormatText.ts`), a choice's is a check item in the row's `More for <choice>` menu in `OptionsEditor.tsx`, and a help text's is a switch in its editor's label row (`editor/fields/TextEditor.tsx`, built by `components/preview/form/useHelpFormatText.ts`); each is read-only under a worker language other than the source (Formatting follows the source text), and turning it off on a text that holds formatting asks first (`components/preview/form/formatText.ts`). A hint and a validation message have no such setting. The form's **Format text in this form** is a `ToggleRow` in form settings (`detail/formSettings/FormAppearanceSection.tsx`), asking first where some label, choice or help text of the form uses formatting (`lib/doc/hooks/useFormSwitchedTexts.ts`); while it is off, each text's toggle shows off and disabled with "Text formatting is off for this whole form", and its own setting is kept for when the switch goes back on.

**A preload is the field's default, and the Saves to row offers it.** On a writer of a one-case loading form's own case, the row says Opens with the case's current value. with Start blank instead, or Starts blank, and saving it blank clears the case's value. with Open with the case's current value, each one `updateField` of `default_value`; a question that can't open on what its property can hold (a whole-number question on a decimal property, a choice question on one holding other text: `lib/domain/startingValueFit.ts`) gets the starting-blank line with the reason and no action (`lib/domain/casePreload.ts::fieldPreload`, `saveOffersPreload`, the rule the planner reads through `writerOffersPreload`; the row's pure state is `editor/fields/caseWriteRowModel.ts`). The default-value entry shows a preload as its card like any other default, so the rail and the running form read the same slot. Entry `visible` predicates receive `(field, context)`, where `context` is the `FieldEditorContext` (`{module, form}` or `null`) that `FieldEditorPanel` reads ONCE from `useSelectedFormContext()` and threads through `sectionHasContent` / `partitionEditorEntries` / `useSectionActivation` / `FieldEditorSection` (optional prop, `null` by default so a fixture mounting one section compiles). A context-forced entry is an active row, never a pill.

**A hidden field's Starting value, Calculation and Answer type are three independent entries.** `editor/fieldEditorSchemas.ts::hiddenFieldEditorSchema` mounts `default_value` as **Starting value** (an `XPathEditor`; it runs once, when the form opens or its repeat row is added), `calculate` as **Calculation** (`editor/fields/HiddenValueEditor.tsx`: an `XPathEditor` with a hint under it, either the sentence `lib/domain/casePreload.ts::hiddenWriterBlankNote` gives the builder and the tools alike for a writer that saves blank, read through `useHiddenWriterBlankNote`, or that the calculation updates when an answer it uses changes and when a worker resumes the form), and `answerType` as **Answer type** (`editor/fields/HiddenAnswerTypeEditor.tsx`, Automatic writes `answerType: null`). Each entry writes only its own slot through one `inline.updateField(uuid, "hidden", patch)`, so a change to one leaves the others as they were and a field may hold a starting value and a calculation at once; the gate's `HIDDEN_ANSWER_CALCULATION` / `HIDDEN_BOOLEAN_STARTING_ANSWER` refuse only a value the chosen answer type can't hold (a date calculation under a yes or no type, a starting value under a yes or no type). A hidden field with nothing authored holds neither slot, and a preloaded writer's preload is its `default_value`, shown as that entry's card. `data-field-id` is the slot key (`default_value`, `calculate`, `answerType`). A query repeat's Rows editor also holds **Choose the rows** (`RepeatRowsEditor`'s `rowTiming` select: Automatic writes `rowTiming: null`, When the form opens `on-open`, As answers change `as-answers-change`), whose effect on a published placement the gate states or refuses (`QUERY_REPEAT_TIMING_MOVE`, `QUERY_REPEAT_MODEL_ITERATION_SHAPE`).

**The editor docks in the right-rail inspector** (the shared `InspectorPanel` chrome + `builder/inspector/` bodies the case-list workspace also feeds), not an inline drawer. The rail renders it directly from the URL selection (`useActiveInspector`, § Inspector rail) whenever a field is selected — no claim, no portal, no owning surface injecting it, so it never unmounts across a preview flip. `FieldInspectorBody` composes the `FieldIdentitySection` (id + move/convert/duplicate menu), the registry-driven `FieldEditorPanel`, and a bottom `RemoveRow` delete (removal is always the body's last row). Selecting a field shows ONLY its canvas selection ring — nothing expands beneath it — so edit and preview render 1:1 (hidden fields, compact cards in edit and absent in preview, are the documented exception). Label/hint stay inline-editable in the canvas (`TextEditable`, height-neutral); the rail holds id, binding, logic, appearance. Undo/redo flashes the changed property by tagging the body with `data-field-inspector={uuid}` (`lib/routing/domQueries.ts::findFieldElement`).

**The options editor keeps a select's stored values inside the wire's grammar as they are typed.** `editor/fields/OptionsEditor.tsx`'s value box runs `sanitizeSelectOptionValue` on every keystroke (a space becomes `_`) and puts the caret back where the typing was whenever the sanitizer changed the text, since React's reassignment of a controlled input parks it at the end. A row Nova minted (`mintSelectOptionPlaceholder`: `option_N` / "Option N") has a value nobody chose, so the first real label it is given also names the value (`suggestSelectOptionValue`, suffixed past siblings); once either side has been hand-edited, the two are independent and a later label change never rewrites the value. A value an earlier choice already holds is refused beneath its row (`optionsDraftModel.ts::optionValueRefusal`, the comparison `SELECT_OPTION_VALUE_DUPLICATE` makes), offering a suffixed value no choice holds. A value box emptied at commit is filled from its label (`repairSelectOptionValue`) rather than landing a choice that saves nothing, and the adapter shows EVERY gate message beneath the rows, because the gate judges the whole document and the first finding is as likely to be about another field as about this edit.

**Convert Type asks before it can set saved data aside.** The convert submenu routes through `FieldIdentitySection.requestConvert`: it consults the SAME `planKindConversion` the dispatch will build, and a plan carrying `dataLossRisk` (a case-bound flip whose per-row cast can fail — `castCanFail`) detours to `ConvertImpactDialog` instead of dispatching. The dialog opens immediately in a checking state and fetches `conversionImpactAction` (the store's own cast over the store's own population, held cases included, so its numbers are the migration's numbers); zero uncastable values auto-dispatches (nothing to consent to — the checking state is the only trace), a non-empty count states "N of M saved values … can't become <type>", shows the sample values, and puts the consequence in the destructive action's own label ("Convert and hold N cases"). Cancel changes nothing; consent lives in the dialog, never on the mutations, so undo/replay re-run the migration unconditionally and Data to review stays the recovery path. Total flips and non-case-bound conversions dispatch directly with no check — and so does a retype reached without a convert gesture (retargeting a binding onto an undeclared property holding rows of another type): that path has no conversion to ask about, so write-time detection parks + holds and the conversion toast reports it. A target kind a platform the app runs on can't run stays in the submenu, disabled with that platform's picker line (`platformPickerLine(platformRefusal(featureForFieldKind(kind), platforms))`). Above Convert type, a date-and-time question offers **Ask for the date and the time separately** on every declaration (`useBlueprintMutations().splitDatetimeQuestion`, one gated batch and one undo step over `lib/doc/datetimeSplit.ts::planDatetimeSplit`): the date and time questions are inserted before it and it becomes the Hidden Value joining them, so every reader keeps reading one date and time.

**The insertion menu offers every kind by where the app runs.** `components/preview/form/FieldTypePicker.tsx` shows a kind a platform the app runs on can't run (today Date/Time where Web Apps is declared) disabled with that platform's picker line on a second line, as a page gesture shows its reason, never hidden. Where Web Apps is declared, **Date and time (as two questions)** follows it and inserts the split shape in one batch (`addDatetimeAsTwoQuestions`: the date-and-time question added and split together, so the gate sees no date-and-time question), selecting the date question. Under Input, **Phone number** follows Text and inserts a Text question holding `keypad: "numbers"` (`newFieldDefaults.ts::newPhoneNumber`, id `new_phone_number`), the one stored thing the Text inspector's **Number keypad** switch (`editor/fields/KeypadEditor.tsx`, always shown) turns on with `keypad: "numbers"` and off with `keypad: null`.

## Adding modules & forms (app tree)

The structure tree mirrors Nova's one-tier menu hierarchy as nested semantic
lists: root modules own their forms and, when present, one child-module list;
each child module owns its own forms. A form is rendered exactly once under its
owning module. Expansion, search ancestry, post-move focus, and row identity are
keyed by UUID, never by an array index or visual path, so a reorder or reparent
does not collapse or select a different entity. The compact rail qualifies child
modules and their forms with the parent-menu path while keeping the child
module's case-list entry distinct from any parent case list.

Root insertion says **Add module**; insertion inside a root module says **Add
submenu**. Both create at an explicit stable sibling anchor. Module settings and
the row action menu use the same placement planner for top-level or child
placement and sibling moves. Reordering is action-based, not drag-and-drop;
search disables those order actions until the full sibling group is visible.
A root that still owns child modules cannot become a child. All mutation
triggers retain 44px targets, return focus to the moved module's action button,
and are absent for viewers or while editing is locked. Rows retained only for
an exit animation are excluded from the post-placement focus target, so
reparenting restores the live row.

The structure tree has the same hover-reveal insertion affordance the form canvas uses (`appTree/insertion/`), between modules and between a module's forms — literally the same reveal gating, shared through the insertion-intent model (`lib/ui/insertionIntent.ts`, pure and unit-tested; DOM/React binding in `lib/ui/hooks/useInsertionZone.tsx`). The tree's insertion surfaces name themselves: the strip opens to a labeled "+ Form", "+ Module", or "+ Submenu" pill (no tooltip — naming an affordance through a tooltip means naming it while it's invisible), with form and submenu strips indented to their owning module. Each surface mounts one `InsertionIntentProvider` (AppTree for the tree, VirtualFormList for the form canvas); zones register geometrically and the model opens a gap only on dwell-intent — a decelerating (aiming) pointer opens on arrival, constant-speed passes and sweeps never open, a flick that stops on a gap opens after a settle beat. The reveal expands the gap and pushes neighboring rows apart (shared visuals in `components/ui/insertionReveal.ts`); layout moving under the pointer is safe because containment is geometric and the binding re-measures rects through the reveal animation — never DOM hover state. Because the app is valid by construction, creation can't make an empty shell — each "+" dispatches an ATOMIC born-valid scaffold (`lib/doc/scaffolds.ts`, the UI twin of the SA's `createModule`/`createForm`) committed as ONE gated batch through `useBlueprintMutations` (`createCaseListModule` / `createSurveyModule` / `createForm`), then navigates to the new entity (renamed inline on its screen). A case-list module is born as a viewer, with the case list in its menu (`caseListMenuItem`): born with a case list menu entry and no form, its case type declared in the catalog and a `Name` column (a name-only registration form is valid wire, so there's no reason to force one; see `lib/doc/CLAUDE.md` § scaffolds); adding a form keeps its case list entry beside the form. A module with the case list in its menu and neither forms nor children IS its Results screen; with forms, the module screen holds them and the case list is a separate Results entry. A bare case list (`moduleIsBareCaseList` with no child menus) IS its case list, so creating one (and clicking its tree module row, its home-screen tile, or landing on its module URL) opens the case-list config directly. Once it owns child menus, the module row and compact rail open its module screen so those destinations remain reachable, while its separate Cases row still opens Results (see § Case-list workspace). A survey module is born WITH one survey form (a formless, case-list-less module is a hard CommCare build error — `NO_FORMS_OR_CASE_LIST`, regardless of case type — so a bare module isn't valid). The add-form menu offers every form type but DISABLES the case-managing ones with a reason on a module that has no case type — the same disabled-with-reason rule the case-list pickers follow. The add-module popover (`appTree/insertion/AddModulePopover.tsx`) offers a third archetype, **Forms from another menu**, wherever `useListedFormSources` finds a menu whose forms this placement can list; choosing a source commits `createListedFormMenu` in one batch, which also brings a submenu for each of the source's submenus. `shared/CaseTypePicker.tsx` (existing types + validated create-new + clear) is reused by both the add-module popover and the module-settings Case Type section; its create-new name is gated inline by `lib/doc/identifierVerdicts.ts::caseTypeNameVerdict`. Clearing from module settings is confirmed before mutation; the everyday helper stays brief, while clear consequences and gate rejections live in that confirmation state (and a formless module explains why clearing is unavailable instead of offering a dead action).

Each module/form row carries a two-step inline delete (`appTree/TreeRowDelete.tsx`, revealed on row hover): the first click arms a rose "Delete?" confirm, the second commits — no dialog, mirroring the app-card double-delete. It routes through the gated `removeModule` / `removeForm`, so the removal (and a module's cascaded forms/fields + any retired case-type record) is ONE undoable batch; deleting the open entity falls back to the app home / parent module. Under a menu that lists another menu's forms the tree works differently: a form row's delete becomes **Hide form in this menu** (`setFormListed(..., false)`), since the form belongs to its source menu; the menu offers no "+ Form" or "+ Submenu" strips; and a submenu it carries for its source's submenu shows no delete, because it leaves only with the source's submenu (the gate's refusal names that and hiding its forms).

## Settings popovers

Module/form/app media each clears through its dedicated null-carrying mutation. Case-list appearance slots use `setCaseListMeta`; column content, visibility, sort, and Results/Details order use their granular column planners; Search settings use `caseSearchConfigOperation` plus the exact semantic `caseSearchConfigPatch` on `updateModule`. Do not write wholesale `caseListConfig` or `caseSearchConfig` snapshots for ordinary editor gestures: each independently-owned setting has one final mutation payload so a stale editor cannot clobber a fresh peer edit.

App settings exposes independent learning and delivery switches. Either role may precede its first activity. The form editor places each Connect activity among the questions, inside its group or repeat. A learning module takes a whole number of hours, including zero. Removing a role that an activity still needs shows the gate’s finding beside the switches. The role change preserves every form and activity.

The App Settings panel carries a conditional **data-sources row** (`appSettings/AppDataSourcesSection.tsx`): when the app reads case properties no form in it writes (`lib/doc/unwrittenProperties.ts`, via `useUnwrittenPropertyCards`), the row states the count and opens `UnwrittenPropertiesDialog` — an informational list (property, case type, where it's read), deliberately neutral chrome with no semantic color and no action, because a no-writer read is a normal state (viewer apps, staged sample data), not a defect. At zero the row renders nothing.

**Where workers use this app** is App settings' first section (`appSettings/AppPlatformsSection.tsx`), because the declaration decides what every other section and picker offers: three full-width choices (Web Apps and Android, Web Apps only, Android only), each with its meaning on a second line, read through `useDeclaredPlatforms`. A change that only removes a platform commits through the client gate (`inline.reviewMany`, then `inline.commitMany`). A change that adds a platform shows and announces (the section's `role="status"` line) "Checking this app…", waits for the reconciler's human save barrier, asks `lib/doc/platformChangePreflight.ts::platformChangePreflightAction` (content and media from one committed snapshot), and commits only when the preflight read the `mutationSeq` the reconciler holds; a later choice wins over an earlier one still checking. A refusal lists every stranded use beside the choices, each with an Open link from `shared/findingDestination.ts::findingOpenAction` (media rows from `mediaLocationOpenAction`), and a date-and-time question's row also offers the split, its refusal kept under the key the row got when the block arrived so it stays with its row as others leave. Open only navigates, so App settings stays open and the list stays the person's checklist; a block left with no row closes. In a Connect app, the two choices that include Web Apps are disabled with the `connect-app` row's picker line.

Before a person chooses a Connect role, the section explains Android location capture and the effect on where workers can run the app. When the app already runs on both platforms, enabling a role and narrowing to Android share one undoable mutation batch. For a Web Apps only app, the person first chooses Android under **Where workers use this app**, which checks the saved content and media before enabling the switches. Removing the last role keeps the Android declaration.

The App Settings panel carries a **saved and incomplete forms** section (`appSettings/AppSavedFormsSection.tsx`): two switches, each reading the document through `useAppSettings` and committing `setAppSettings` with the one key it changes, so a stale editor never writes over a peer's change to the other. The section holds no state of its own, so the reducer is its state model.

`media/mediaLibrary.ts` owns one immutable app/Project/search scope, page
requests, retries, loaded rows, and cancellation. `media/mediaUpload.ts` owns
one upload controller and checks live write authority before starting and
returning a result. `useMedia` binds these state models to React and stops them
synchronously on a Project reset. Tests drive the real client through fetch;
Chromium checks native upload progress and cancellation against a local server.

`ProjectMediaResource` captures each mounted native element, retires it on a
Project reset and on unmount, and renews that capture when its keyed source
changes. Reading only `ref.current` during reset is insufficient: an earlier
subscriber can unmount the element and clear the ref before the callback runs.
Browser coverage uses decoded image bytes and playing native audio.

`media/documentExtraction.ts` owns one asset's extraction observation: terminal
stored states remain idle until explicit retry, in-flight jobs poll every four
seconds for at most 75 polls, and exhaustion becomes a retryable local failure.
`useDocumentExtraction` subscribes to that model and replaces it when asset or
permission identity changes. Stopping a local observer aborts its request;
build-owned reads may finish after chip removal, while cancelled observations
cannot publish metadata. Project-scope reset stops polling synchronously.
Extraction transport cancels unfinished response bodies before releasing its
reader. State and stream tests run in Node; the file-manager retry/status/info
journey runs through the production browser UI with controlled API responses.

The media picker (`media/MediaPickerDialog.tsx`) grows an **Icon Library** tab — a searchable grid of the curated built-in icons — gated by its explicit `iconLibrary` prop. `SingleAssetSlot` is a discriminated contract: an uploaded-only slot omits `iconLibrary`, a module/case-list icon slot passes `"module"`, and a form icon slot passes `"form"`. The component never infers identity semantics from `slotKey`. App logos, field/option message media, image-map cells, and audio slots therefore cannot accept built-ins even if their display key happens to resemble an icon slot. The account-menu file manager passes `"all"` (browse-only — clicking previews, since there's no carrier). The picker returns a discriminated uploaded row or closed built-in ref; a built-in never impersonates a library row. Picking stores the exact catalog-closed `nova-icon:<slug>` ref (resolved to shared bytes at emit); `mediaClient.ts::mediaSrc` routes it to `/nova-icons/<slug>.png`, so a built-in chip renders without an `/api/media` round-trip. On a menu that lists another menu's forms the panel opens with **Forms in this menu** (`detail/moduleSettings/ListedFormsSection.tsx`): the source menu (a picker on a top-level menu, through `setListedMenuSource`), and one switch per source form that shows or hides it here; the case type comes from the source, so the Case Type section does not show there. The module-settings popover also hosts the Case Type section (`ModuleCaseTypeSection`), which sets/clears the type through the gated `updateModule`. A bare case list with no children has no separate module screen, so that same panel alone adds its ordinary **Module name** input; form-bearing modules keep the one inline name editor on their real module screen. Setting a type seeds a `Name` column (and gives a formless module its case list in its menu, `caseListMenuItem: {}`), and `updateModule` declares a brand-new type in the catalog so the column resolves; clearing drops the case-list/search config AND the case list menu entry (a typeless entry is invalid, `CASE_LIST_MENU_ITEM_NO_CASE_TYPE`). For a module with a case type the panel also holds **Case list in the menu** (`detail/moduleSettings/CaseListMenuItemSection.tsx`): the switch **Show the case list in this menu**, disabled while on in a menu with no forms and no submenus ("This menu has no forms, so the case list is what it opens. Once it has a form, you can turn this off.") and, where the gate refuses the change, with the gate's sentence (`FORM_LINK_NEEDS_NEW_CASE_DATUM`'s for a menu a carried create keeps advanced whose list is narrowed), then **Menu item label** (the module's name as placeholder; empty stores no `label`), **Icon**, **Spoken label** and the `case-list-menu-item` note row, each committing the whole item through one `setCaseListMenuItem`. A change the gate refuses (e.g. clearing the type out from under case forms) surfaces inline. For a menu CommCare HQ receives as an advanced one, the panel ends with the read-only **In CommCare HQ** row (`ModuleSettingsPanel.tsx::ModuleAdvancedKindRow`, `data-module-advanced-row`), the line `lib/doc/hooks/useAdvancedKindReasons.ts::useAdvancedKindLine` reads from `lib/doc/moduleKindMoves.ts::moduleAdvancedKindLine` over the first of `advancedKindReasons`; a menu emitted ordinary shows no row, and Nova offers no way to make a menu advanced.

## Inspector rail (right-rail properties panel)

The right rail is the chat sidebar; when something is selected for inspection the rail renders the properties panel in place of the conversation (`ChatSidebar` reads `useActiveInspector`). `lib/ui/inspector.tsx` holds only the shared rail-width constants. **The rail is ONE live width in both modes**, so selecting something never reflows the canvas. Both open sidebars use 360px on roomy desktops and compact together to 300px below the narrow-desktop breakpoint; never re-introduce a per-mode width. Below the narrow-canvas breakpoint, desktop open-state is preserved but no full panel reserves layout width: structure and chat begin as 56px icon rails, and at most one expanded flank overlays the canvas. On handsets the rail actions move to the labeled bottom dock instead of consuming 112px horizontally. An active inspector takes the right overlay immediately, opening structure dismisses it, and `ChatContainer` remains mounted while parked or overlaid so a draft or live stream can never be severed by responsive layout. The two panel actions remain reachable, the center owns every remaining pixel, and the builder row clips overlay travel so the document never gains horizontal overflow. On short windows, an active inspector gets the vertical space: chat condenses to its single return bar, and expanding chat closes the inspector. On exceptionally short windows (under 360px), the global header and breadcrumb each compact to 60px: 44px controls retain a real 8px breathing margin instead of touching their borders. Fixed workspace chrome must still yield enough real height for its independently scrollable body rather than allowing that body to collapse to zero. A standalone expanded chat at that height replaces the impossible transcript/composer stack with one complete **Chat needs more room** surface and a 44px **Collapse chat** action—never a clipped composer fragment. `ChatContainer` and the hidden composer stay mounted behind that replacement so a live stream and staged input survive the responsive transition. At normal heights the composer and any active status remain docked beneath properties. Resting chat renders no status panel; sending, reading, building, recovering, and completion use one compact plain-language activity row.

The chat sidebar's thread picker is a row list, not a stack of cards. Its header contains only the surface title and the standard right-sidebar collapse glyph; New chat / History are labeled actions in their own row. Thread selection keeps the list mounted while the transcript fetch is in flight, then swaps the keyed conversation root only after the requested thread is active. Every conversation mounts with an instant initial bottom position — never smooth-scroll historical messages into view or expose the prior thread during a switch. The same no-animated-travel rule governs sends: a local turn (a typed message or an answered question round) JUMPS the view back to the bottom and re-engages the stick-to-bottom pin so the reply streams in view, while incoming content alone never scrolls a view the user has deliberately scrolled away from the bottom.

- The rail OWNS the inspector — there is no claim stack and no portal. `useActiveInspector` (`builder/inspector/activeInspector.tsx`) resolves the current selection into a `{kicker, title, body, onClose}` descriptor from two sources: a selected form field (URL, `useSelectedField` → `FieldInspectorBody`), else the case-list workspace's `inspector` (its shared controller — `CaseListWorkspaceProvider`, mounted above the row in `BuilderProvider`). `ChatSidebar` renders that descriptor into `InspectorPanel` as a plain child; `BuilderContentArea` reads the cheap `useInspectorPresence` for rail width + narrow-overlay logic.
- `CaseListWorkspaceProvider` renders its controller host UNCONDITIONALLY — the child element type must stay stable, because swapping it (e.g. gating the controller behind a first-visit flag) remounts the whole builder subtree and severs chat's live run. The controller is inert (`active` false) until a case-list URL opens. Rail + layout consumers read `useCaseListInspector` — a narrow, memoized slice (`{inspector, onClose}`) — not the full `useCaseListWorkspace` controller, so they don't re-render on every workspace change; the center canvas is the only full-controller consumer.
- Scroll survives a preview flip for FREE — the same guarantee chat and the app tree have — because the panel simply never unmounts across the flip. `docked` follows the SELECTION (which the URL retains across a flip), not the preview mode, so the panel stays mounted while the rail parks off-screen; there is no scroll-position bookkeeping. The case-list controller lives ABOVE the preview `<Activity>` boundary precisely so its inspector isn't torn down when the canvas hides in preview (the field's owner, `FormScreen`, already survives the flip). `BuilderContentArea`'s layout signal still gates on `!previewing` — the rail owns its own mount, so the layout must not treat a parked inspector as docked.
- Escape closes only from outside the rail (`[data-inspector-rail]` check) — inside it, CodeMirror/menus own Escape.

## Case-list workspace

`planColumnHide` keeps the starting case of a linked field. If hiding a
Results-only field would put its saved Details position on a records tab,
the inspector describes the move to the last selected-case tab before
hiding it. Without an anchor on such a tab, explain how to add one. Do
not move a visible field or change the starting case of a different link.

Direct properties also use the case behind their Details tab. Keep the
owner of a hidden field when regrouping, moving the first field or
renaming the property. A worker property stays on the worker record.
Before hiding a Results-only field or switching tiles back to rows,
check whether transferring it would discard saved option wording.
Use the same decision for the inspector and the commit gate.

The Details editor stages a complete tab grouping, including a row source and
fields from that source. Apply changes to the group in one batch so choosing a
different data table can change its fields at the same time. Results placements,
named positions and Web Apps Details cells have separate controls. The form
context editor changes the display source and expansion together. Preview keeps
the worker's selected case when another menu supplies the layout.

The unified case-list authoring surface has three config tabs (Search / Results / Details); **the tab IS the URL kind**, so tab switches are history navigation and deep links land on the right canvas. Selection is the mode; the run-through is the chrome's global Preview toggle — all three URLs preview as one assembled journey (Search → Results → Details, then Continue carries the selected case or ordered set on to the form menu, or into the form the worker chose before the case). Entry point is the structure tree's case-list node, not the module screen — EXCEPT a module with the case list in its menu (`caseListMenuItem`) and neither forms nor children, whose module row, home-screen tile, and breadcrumb all open this workspace directly because it has no menu surface to land on; with forms, the module screen holds them and the case list is a separate Results entry. A bare case list parent with children instead opens its module screen, keeping its case-list node as the separate Results entry. The breadcrumb and structure tree already carry that module identity, so the workspace never repeats it in a second title/header tier. Its sole **Module settings** gear shares the existing Search / Results / Details row, and the panel contains the bare module's one name editor plus case type and appearance; form-bearing modules keep those entry points on the module screen. On handsets, the fixed tabs already own current-screen semantics, so the breadcrumb bar omits the redundant Search / Results / Details leaf and collapses its ancestors into one 44px path menu; Back and the full Case data action remain visible without clipped words. The settings panel is the sole appearance home: it names and preserves the module's `icon` / `audioLabel` as **App home tile** and the distinct `caseListMenuItem.icon` / `audioLabel` under **Case list in the menu**; Results carries no duplicate appearance entry.

**Every choice is offered by where the app runs, disabled with a reason, never hidden.** Each offering site asks `platformRefusal(feature, useDeclaredPlatforms())` and shows `platformPickerLine` of it, the table's two-sentence line whose second sentence offers the way forward: Results' Several cases (`canvas/CaseSelectionSetting.tsx`'s `severalRefusal`, from `CaseListCanvas`), When this menu opens's Case list first and Forms read the search (`inspector/SearchWorkflowSetting.tsx`, its reasons in `searchWorkflowModel.ts`), a Search field's Date picker and Multiple choice (`SearchInputEditor`'s `platformRefusals`, before the multiple-choice reason), the case list registration offer and its form-settings twin, Default order's Distance from worker (`SortPriorityStack`'s comparison menu, offered over a location value, the line under the disabled item), a column's Display as Distance from worker (`ColumnEditor`'s `KindPicker`, the line in place of the description), and the card editor's "Where you are now", "Case list search text" and the app information menu's "Window width", each offered on the slot's profile alone (`isAuthorableExpressionKind` asks `caseListSearchTextReachable`, `SessionContextMenu` asks `profile.windowWidth`; only the XPath editor's completions filter by platform, through `caseListSearchTextOffered` and `windowWidthOffered`), whose verdict carries the refusing platform (`expressionEditVerdict`'s `platform`, copied by `ExpressionChangeAdmission`) so the value menu shows the builder's picker line rather than the agent's message. A stored choice shows as it is: the gate guarantees no stored use is unavailable on a declared platform. `lib/doc/__tests__/platformOfferParity.test.ts` holds each site's batch to the gate.

**A permanent platform note row states every difference where the author works.** `shared/PlatformNoteRow.tsx` renders `platformSentence(feature, declared)` for each feature the inspected owner's uses reach (`lib/doc/hooks/usePlatformNotes.ts::useOwnerPlatformFeatures`, over the one use detector) that a declared platform runs `different` or `ignores`, only the declared platforms' clauses, muted, with no icon and no dismiss. It is mounted in the field inspector (every feature of the field's uses, and `forms-read-search`'s Web Apps note beside a question that reads a Search field in a form of a menu whose forms read the search), the section inspector (`question-pages`), the after-submit chooser (`after-submit-home`, where App home or First menu is offered), the after-submit list (`after-submit-several-destinations`), module settings' **Case list in the menu** (`case-list-menu-item`), Results' **Form button on the list** while its button holds an icon or a spoken label (`case-list-registration-media`), the **Menu badge** of a menu's or a form's settings while it holds a badge (`menu-badge`), each deep link (`entry-points`), App settings' saved and incomplete forms and logo, the Search screen panel (`search`, `search-screen-text`, and under When this menu opens `search-first` or `skip-to-results`), each Search field (its hint, its checks, a barcode or hidden field and its values' expression features), each column (`link-column`, `column-hidden-from-results` and its value's expression features), the tile grouping (`tile-grouping`) and a tile cell (`tile-alignment`, `tile-border-and-shading`). Copy that stated a table feature's difference in its own words lost that clause to the row; copy that states a configuration's consequence per platform names only the platforms the app runs on (`formOffTheMenuNote`, `moduleOffTheMenuNote`, `hiddenTargetLine`, `groupingReopenNotice`, `freeTextQuoteMarksHint`).

**The media pickers judge a file by where the app runs.** A Library file a platform the app runs on can't play shows as unavailable with `assetUnavailableReason` ("Web Apps can't play MP4 (HEVC)", or "No CommCare app can play this file") and can't be chosen; the Upload tab leaves out of its file filter a format none of whose variants plays on every declared platform, refusing a dropped one with `formatUnavailableReason`; and the account menu's file manager, which belongs to no app, says where each media file plays (`playsOnLine`).

**Preview is the running app, not a per-screen mockup — its navigation is read from CommCare's runtime, never approximated.** The shape matches `commcare-core`'s `CommCareSession.getDataNeededByAllEntries` (proven by its own `TemplateStructureTest`): entering a module hoists any datum ALL its forms share.
- **Case-first module** (every form case-loading — `isCaseFirstModule`): the case list IS the module's landing (the home screen / `ModuleScreen` route there), submenus or not → pick case → detail confirm → **form menu**, however many forms it lists (a menu's command names no entry, so CommCare lists it, `menuProjection.ts::previewRequestedForm`) → form. A form chosen before the case opens once the case is chosen.
- **Forms-first module** (a registration form needs a fresh `case_id_new`, breaking the shared datum): the form menu first; tapping a case-loading form → case list → confirm → that form. A forms-first module that chooses a parent case first (`parentCaseModuleUuid`) also lists its forms first: a case-loading form asks for the parent on the parent's list, whose row goes straight on (the parent's datum has no details screen), then for its own case (`lib/preview/CLAUDE.md`, the parent case paragraphs).
- **Display conditions gate these running lists as the device would** (`lib/preview/CLAUDE.md` § One printing path for every surface): the home screen's modules, the forms-first menu (session-only), and the case-first post-selection form menu against the SELECTED row. A form requested before the case (a forms-first menu's form, a link's, a retained command's) opens once the case is chosen without the menu being listed, so no condition is read on the way, as Core reads a condition only while it lists a menu. Hidden entries stay reachable through the ghosted "Hidden items (N)" reveal; edit-mode canvases never hide.

Opening Details never silently defaults to a form. Where a form was
requested before the case, Continue records `previewCaseTarget` as that
case-loading Form plus an ordered `cases` collection; otherwise it holds the
chosen cases on the list's form menu, a history entry of its own
(`navigate.holdPreviewMenu`, `lib/routing/previewHeldMenu.ts`), and the
target is written when a form is chosen from that menu
(`formChosenAfterCase`). `PreviewShell` grafts the collection onto the Form
screen so `FormScreen` opens the exact scalar or batch target. A case list menu entry plays the runtime, formless or beside forms: choosing a case returns to the screen before it, and on Android returns to the phone's home screen, or, where the case shows its details, Done returns to the list. The target clears on every Preview toggle.
The one register-from-case-list shortcut is the menu's `caseListRegistrationForm`, offered on Results after a search finds nothing in a menu whose forms read the search.

**Case selection is authored in Results with concrete consequence copy.** The
control is **Case selection**, its choices are **One case** and **Several
cases**, and the conditional integer is **Most cases a worker can choose**.
Those words describe the worker's task; `multi_select`, datum kinds, virtual
instances, and downstream caps never render. Enabling Several cases plans the
complete valid document change. The saved segment remains selected until a
review confirms the new mode; the maximum is a local text draft that requests a
change only on blur or Enter and restores the committed value on Escape or a
cancelled review. The review names every linked module whose selection must
change, follows those direct-form dependencies transitively in both directions,
and says when a module's **Keep the tile on screen once a case is chosen** stops
taking effect because that banner requires one scalar case. The setting itself
is kept and takes effect again when the list returns to one case. It states
every tile consequence before commit. A starting answer or calculation is called out because it will update
every selected case even when the worker leaves it alone. Other form or
topology blockers remain mutation-free refusals with a route to the owning
field, condition, case action, or link; the Builder never lands a temporarily
invalid selection mode. Review uses the same exact incremental commit verdict
as the final fresh-document commit, never a full-app refresh or a second
validation policy.

When **Several cases** is on, Results uses a checkbox as the selection action
and a separate Details action. A sticky review tray says **{n} cases selected** and
offers **Review selected cases** plus **Continue**. Zero selections state
**Choose at least one case to continue**. Above the authored maximum, the
choices remain intact and the tray states **Choose {n} fewer cases to
continue**; lowering the maximum never silently trims session state. Select-all
uses visible order and remaining capacity, then states when the maximum left
some visible cases unchanged. Search, page changes, Details, Back, and a return
from the review surface preserve ordered identity. Grouped tiles remain one
choice per group and select the group's first case, matching the runtime rather
than inventing checkboxes for its display-only body rows.

The three edit canvases are direct composition surfaces. Search draws its real
input stack; Results and Details arrange stable, label-first information rows.
They deliberately do not sample one arbitrary case beside every field — real
values, variation, and empty-data behavior belong to the global Preview.
Authors add and move rows where workers will encounter them (handle-focused
ArrowUp / ArrowDown / Home / End is the keyboard equivalent), so arrangement
never leaves the center canvas and no horizontal table geometry leaks into
authoring. **Add search field is chooser-first**: it asks which canonical case
property people should search, places Case name first as guidance rather than
silently choosing it, and applies the working widget/match defaults only after
that choice. The same menu's **Hidden value** entry adds a system value the
Search screen works out once when it opens (a search time, the worker's id);
it draws on the canvas as a quiet row, never as an input, and its inspector
(`HiddenSearchValueEditor`) is Label, Value, and the name other conditions read
it by. A visible field's inspector (`SearchInputEditor`) stacks Label, Hint,
Case information, Field type, Choices (a lookup table plus value and label
columns, and a **Sort choices by** column that reads "Label column" while
`options.sortColumnId` is absent, through `SearchChoiceSourceEditor`; a sort
column equal to the label column is written as absent; the widget is `select`, `multi-select`, or `checkboxes`, and Nova never offers an inline choice list here), How it
matches, then **Required** (optional / always / under a condition, with an
optional message) and **Check on the answer** (one rule plus its message).
Neither carries a platform hint: where the app also runs on Android, the
`search-field-checks` note row says Android searches without checking the
answer. A required condition and a check are
`search-condition` selections with a `slot` (`required` / `validation`; absent
means the custom match), so all three open the same full-width
`SearchConditionCanvas` workbench (`searchInputConditions.ts` is the one
read/write pair per slot). **Matches a pattern** (`MatchesPatternCard`,
unanchored Java regex) is available for required conditions and checks,
and where the device chooses a Search condition. The checker keeps
patterns out of server comparisons and shared list conditions.
A case change's condition holds
**is answered** (`IsAnsweredCard`, `answeredCondition.ts`: `boolean(...)` of one
form answer), the one verb the menu lists only where its schema applies
(`offeredOnlyWhereApplicable`), since no other slot admits it. **Add information is always chooser-first on both display
screens**: it semantically mixes saved display setups absent from this screen
with case properties that have no display definition, never exposes “hidden”
as a category, and never guesses the next property. App-authored information
plus Case name is primary; niche system information is a quieter secondary
group. Selecting a saved setup restores its label/formatting, while selecting a
property creates an explicitly bound definition through granular `addColumn`.
Calculated values and the deliberate second-view path for an already
represented property remain discoverable as quiet footer choices rather than
competing with normal information. Every saved definition is valid
unconditionally, including one hidden from both layouts and absent from sort,
so revealing it is an ordinary presentation edit with no repair state.

The selected field's inspector ends with the reversible **Hide from
results/details** action followed by destructive **Delete information**; rows
never carry a one-item More or trash button. Hide changes only the active screen
and leaves the complete valid setup ready to add again. Delete uses granular
`removeColumn`, removes the shared display definition from Results, Details,
and Default order, and explicitly states that the case property and stored data
remain. It is disabled whenever the column is the last visible Result —
including when selected from Details. Results must keep one visible field so
cases remain pickable; Details may be empty.

A field hidden from Results shows the switch **List search matches this** above
them, in a list with no tile: off is `notOnList`, the field Details alone
holds (`workspaceProjection.ts::takeColumnOffList`, and `keepColumnOnList` to
turn it on again, each the column's one granular list-state write;
`listSearchSwitch` decides whether it shows and what it says). It is disabled
with its reason while Default order uses the field. Showing a field on Results
clears both slots in one write (`showColumnOnDisplay`), and its rule's name in
Sort by with them, since a shown field is listed there under its header. A rule
on a field hidden from Results offers **Name in Sort by** in Default order
(`SortPriorityStack.tsx::SortNameField`), committed on blur, a blank text
removing the name, with the feature's platform note beside it; every rebuild of
a rule (`columnSort`) carries the name through. Every column card and
kind swap carries `notOnList` through a content edit, as it carries the
visibility slots.

Check a property against the field each screen and sort will actually
write. A shown link, interval or choice label can read a name a native
property field cannot store. Hiding such an item on a plain list also
takes it out of list search in the same edit. Explain the change before
the action. An active sort that needs the hidden field blocks the move.
Keep both sort keys of a saved field when changing its display. A return
to rows keeps a hidden, unsorted property out of list search if the
hidden row cannot store its name or Results cannot read it on every
listed type. The builder and the shared tile tool use `fieldsForRows`
for this decision, including linked fields that Search would otherwise
read from the wrong case. Hiding Details on a tile keeps list membership
unless a records tab must retain its own row. Preserve its tile placement. Check
remembered Search Only cells before enabling a tile or showing a field
again. Explain how to turn off that format without discarding the cell.

Results and Details own independent presentation orders — the config's `listColumnOrder` / `detailColumnOrder`, two sequences over one set of columns; moving a Results row must never move the Details row. Search owns only **Search fields**, the worker-facing input stack. Results owns **Cases available**. Its Device list and Online search controls edit independent conditions, and the Online search surface also holds the menu's **Search filters** (`canvas/SearchFilters.tsx`, mounted only by `CaseAvailabilityComposer`; the toggle shows while the menu has a search field, search settings or a search filter). Legacy shared conditions keep the prior effective value on the other surface after each single-surface edit. Its complete recursive condition `Expression` is edited directly in the center canvas, above the expandable **Default order** composer. A focused AND / OR group shows its immediate conditions with friendly **All conditions must match** / **Any condition can match** choices; its summary and root action stack at the workbench's narrow container breakpoint rather than compressing either label, while every action retains a 44px target. Nested groups, exclusions, search-answer gates, relationship conditions, and calculated values open in the same full-width focus-and-context workbench. Back and breadcrumbs return through the authored tree. Adding a condition appends a valid **is** seed to the focused level, and no projection flattens, approximates, or discards nested structure. There is no filter selection or filter inspector; the right rail remains only for a selected field's source/formatting/behavior and secondary screen options that have no manipulable canvas representation. It never duplicates screen membership, visible order, case availability, or default case ordering. A search field's custom match condition and the Search button's display condition follow the same rule: the rail shows one concise summary and Add/Edit/Clear actions, while `search-condition` selection opens the sole full editor in the center, preserves Search's scroll position, and returns to the owning field or panel. Selection lives in the shared workspace controller (per module — reset when the module identity changes under the never-unmounting controller), cleared on tab switches and Esc — Escape must register through `useKeyboardShortcuts` (the manager preventDefaults matched keys; a raw listener never fires, and later registrations win), and only while the workspace is actually on-screen so a bare Escape still reaches the layout handler.

The chrome's global Preview toggle is the only interactive run-through. It assembles the real Search → Results → Details behavior, so authoring never duplicates a second set of preview controls. While running, that control names the return action (**Back to edit**) rather than presenting a media-style pause button. If Preview has not moved to another running-app surface, exiting preserves the Search / Results / Details authoring tab it entered from; once a worker opens a case record, the visible running Details surface exits to the Details authoring tab rather than resetting to Results. The workspace tab strip is a fixed, non-scrolling sibling of the active body: only the body scrolls, each tab's scroll position is preserved independently, and switching tabs restores that tab where the author left it. The tabs keep the concise Search / Results / Details labels visible with both sidebars open; their decorative icons step away only at the smallest canvas container width, while the text and accessible names remain. In an exceptionally short viewport the strip reduces only its outer padding (its 44px actions stay intact), and the body must retain positive height plus its own scroll range. Attention dots appear only when a screen contains something to fix. On desktop, a Structure or Chat collapse/expand control that is replaced by the state change must hand focus to its visible reciprocal control. Narrow Chat uses the Base UI drawer popup as its initial focus target rather than a tooltip-wrapped header action, so one Escape closes the drawer and restores its retained rail or dock trigger, including with reduced motion.

Running Results rows keep their full-row case action and every authored cell action as sibling controls. Phone links and value explanations remain independently focusable, keyboard/touch usable, and at least 44px; activating one never opens the case. Never place an interactive cell inside the row's primary button.

**Results arranges its fields as rows or as a tile, and the switch lives on the canvas** (`tile/TileLayoutToggle.tsx`, beside the *Information shown* heading) — not in Module settings, which owns the module's MENU appearance and isn't even mounted in this workspace for a form-bearing module. Choosing Tile replaces the row composer with a grid twelve columns wide and a row for each field the tile shows, at least six (`tile/TileGridEditor.tsx`, `tileModel.ts::resultsTileRows`: the rows CommCare HQ's Case List page keeps; a Details tile counts its tabs too and passes its `rows` to the same editor); its cell geometry comes from `lib/preview/caseTileLayout` so the authoring grid and the running tile can never derive differently, and the occupied extent is drawn distinctly from the canvas because the device stretches that extent to the list's full width. Everything the arrangement can do routes through one pure model, `tile/tileModel.ts`: a gesture (drag, arrow key, Shift+arrow resize, typed number, preset) yields either a placement or a stated refusal, and a refused drag holds the last valid place with its reason on screen instead of snapping back. Seven consequences bind any change here:

- **Turning the tile on lands a working layout.** `tile/tileMutationPlan.ts::planTileLayoutEnable` seeds a place for every field that lacks one and commits those placements in the SAME gated batch as the switch — the switch alone introduces `CASE_LIST_TILE_COLUMN_NOT_PLACED` and would be refused. Turning it OFF writes only `tilePatch: null`: every cell survives, inert and valid, so switching back restores the drawing. What can't survive is `persistOnForms` (there is no tile to keep on screen), so that switch confirms the loss first rather than letting the setting vanish.
- **Anything JOINING Results on a tile carries a RE-ADJUDICATED place.** Add
  information, an off-screen reveal, and a rebuilt column body
  (`preserveIdentity.ts`, whose swap otherwise drops the cell) all go through
  the gate as one batch with a placement from
  `tileModel.ts::placementForJoiningTile`. A saved cell is honored only while
  it still fits and is free: hiding a field removes it from tile membership, so
  that square may be reused and a later reveal receives a fresh valid
  placement. A full tile is stated at the gesture (Add information disables; a
  reveal announces) rather than dispatched.
- **The tile lays out exactly what Results shows.** A column hidden from Results needs no square whether or not it drives Default order. An ordering one still reaches the wire, as a sort row with no stored column, for which CommCare appends its reserved zero-width carrier, which draws nothing; a calculated one, or one over `case_id`, has no such spelling and the gate refuses it (`CASE_TILE_HIDDEN_CALCULATED_SORT`). The list's search matches a hidden column only through that carrier. `tileShowsColumn` is the single home of that decision, and a hidden column's stored cell is inert, kept so showing it again restores its place.
- **Presentation exists only for a placed cell.** CommCare's `<style>` cannot exist without a complete `<grid>`, so alignment / text size / border / shading are offered only for a field that holds a place. Every placed cell states its alignment and its text size: a cell is born `left`, `top` and `medium` (`tileCell()`), and the Text size menu offers Small, Medium and Large and no *Same as the list*, because HQ's Case List save writes `medium` into a cell that holds no size, so an absent size is a state the app cannot keep. Border/shading carry the tile-wide consequence in their own words because the runtime computes one boxed/flow mode across the whole tile.
- **Presets are gestures, never slugs** (`tile/tilePresets.ts`). They fill per-column placement only — a preset never touches presentation — and each states why it can't run rather than being silently absent.
- **Tile findings ride `tileIssues`, deliberately outside `brokenColumns`.** A
  tile problem is a Results problem; folding it into the shared set would badge
  the same field on Details, where nothing is wrong. Results unions the two
  itself, and a place outside the grid is drawn in the attention strip below
  the canvas rather than on it (an out-of-range `grid-area` would grow implicit
  tracks and stop the canvas being the tile's). `tileLayoutIssues` sees only
  columns the tile shows, so an off-tile saved cell reports nothing. **Saved
  tile place** therefore offers its numeric controls and removal
  unconditionally; a reveal receives one valid re-adjudicated placement.
- **Grouping is part of the tile, and it says what it costs**
  (`tile/TileGroupingSection.tsx`, `tileMutationPlan.ts::planTileGrouping`).
  `caseListConfig.tile.grouping` groups the cases by the connected case or its
  type. One heading is drawn from the first member. The heading depth
  offers only the depths `tileGroupHeaderRowChoices` calls clean cuts — the
  same arithmetic the validator refuses on — so an author never reaches a
  rejected commit to learn a depth was unavailable, and a test pins the two
  against each other in both directions. Two facts are stated permanently
  rather than as dismissible notices, because neither is visible from the
  arrangement: **choosing a group opens its FIRST case** (Web Apps keeps only
  that case in the rendered collection, so the rows beneath carry no handler),
  and **cases with no such connection all land in one group** — followed by the
  MEASURED count of them (`useMissingConnectionCount`), with measured, measured
  zero, and not-yet-known kept as three different sentences. Grouping lives
  inside the layout object, so turning the tile off takes it along, and both
  planners rebuild from the current layout rather than writing a bare patch.
- **The grid's floor is arithmetic.** A chip insets itself 2px per side, so a 44px pointer target needs a 48px square: `min-w-[36rem]` (12 × 48) and a 3rem row, scrolling sideways below that rather than shrinking. Change one of those three and re-derive the other two.

Rules that aren't enforced by tooling:

- **Add affordances land WORKING entities without inventing intent.** Search first asks which property, then binds that exact canonical choice (never unbound — an unbound field matches nothing and reads as "search is broken"), takes its human label and a legal unique wire name, matches the widget to the property type, and gives text properties fuzzy match. Results/Details follow the same chooser-first rule, then build the working display definition for that exact choice; the explicit Calculated value choice seeds a valid empty-string expression and opens its editor, while Show information another way asks for the already represented property before adding a second definition. The same bar applies to custom→standard match conversion and property changes; hand-typed labels/names are never overwritten.
- **Picker vocabulary is familiar words with exact descriptions**; items a property's type can't run are disabled with the reason, never selectable into a validation error.
- **Search carries a parent property, not a related-case calculation.** A calculated Results/Details item in a module with effective Search may use the current case freely or show one ancestor property by itself. The expression editor asks the document boundary's shared projection verdict before every edit and disables wrapped, aggregate, child, or ambiguous relation shapes with a concrete repair. Without effective Search, the ordinary case-list calculation stays unrestricted by this projection. Whole-config findings route to the calculated item's inspector even when the item is present only for Default order.
- **Authored names are content, not decoration**: they wrap inside rows and picker items instead of truncating or widening the workspace. Search feedback stays concise and never repeats an unbounded query that is already visible in its input.
- Default order may use information absent from Results and Details. Its new hidden column is born through `columnSnapshotBatchMutations` in the same gated batch as its sort; both stored display permutations gain the identity while visible rows stay unchanged. A choice an order rule would refuse stays in the Add menu, disabled, with the finding's builder line as its reason (`lib/doc/commitVerdicts.ts::caseListOrderChoiceRefusal`, which runs the gate's own order rules over the list as the choice would leave it). A field that is off the list is such a choice in a list with no tile; in a tile list the menu offers it, and choosing it puts it back on the list, hidden, with the rule.
- An independent order calculation lives in Default order. The Builder stages a complete expression in its module’s real case scope before adding it. Columns and calculations share a drag sequence and commit their priorities together. An independent calculation has no Results or Details placement.
- Each Default order rule carries **Blank values**, **First** or **Last**, beside its direction, and every rule is written through `columnSort`, which leaves `blanks` out where it is the direction's own. A turn of direction keeps the side the person picked with the control while the workspace is open (`sortBlanksChoice.ts::blanksAfterDirectionChange`), so two turns give back the rule they made; the summary adds ", blanks first" or ", blanks last" only where the rule holds `blanks`. The Search panel's **Show a title** switch writes `NO_SEARCH_SCREEN_TITLE` and hides the title field; on it clears the slot, which shows "Search" again, and the canvas and the running Search screen draw no heading for a search with no title.
- Removing a Default order item hands focus to the next or previous item, then to **Add to order** when the sequence is empty; an unmounted row action never drops keyboard focus onto the page. Clearing a Search-action condition or the Results root rule likewise focuses its replacement **Add condition** control.
- **Every interactive control is at least 44px tall, carries a visible text label, and hover text rides the shared `Tooltip`** — never a native `title=`.
- **Material's communication rules apply to the entire workspace, not one editor.** Use sentence case, familiar outcome language, a consistent readable type scale (12px minimum metadata, 13px helper text, 14px body/control text), and the repo's shadcn/Base UI wrappers. A confirmation title names the decision in the user's own verb and object (**Show all cases?**), never a conditional sentence about what the system may do; its body explains the consequence and recovery in one or two short sentences. Destructive dialog actions stay on one row and use concise verbs such as **Cancel**, **Delete**, or **Replace**. The action that opens a destructive/reset confirmation still carries the rose destructive treatment; confirmation is a safeguard, not a reason to visually present removal as neutral. Placeholders describe genuinely empty input; a displayed default belongs in the input value. Nova's visual theme decorates this hierarchy but never replaces it with terse system vocabulary, numbered badges, all-caps labels, or technical wire names.
- **A body never re-titles its panel** — the inspector header already names the entity; bodies open with content, not a second heading. Reversible visibility and destructive deletion actions stay the body's LAST rows. Search-input deletion uses `RemoveRow`; Results/Details place neutral eye-off Hide before confirmed Delete and never imply that deleting the display setup deletes case data.
- **Preview is the only place the Search button exists or submits.** Edit mode exposes the action-oriented **Edit Search screen** instead of depicting a non-functional app button. The input-free path uses **Change when people continue**, not a technical settings label. No in-canvas Preview affordance — the chrome's global toggle owns the run-through.
- **Search fields are one source** (`caseListConfig.searchInputs`) across authoring and the running Search -> Results flow; screen labels and the Search-action condition live in the separate `caseSearchConfig` slot. Owner availability shares that storage slot but has one authoring home beside **Cases available** in Results, progressively disclosed under **More availability settings**: an absent exclusion is **Show in Results**, exactly `term(sessionContext("userid"))` is **Hide from Results**, and every other valid global `Expression` appears only as a read-only **Keep existing rule** state. Replacing a saved custom rule with either standard option requires a consequence-first confirmation, and no ephemeral in-memory recovery is presented after replacement. The builder never exposes the custom rule's expression editor or lets a normal author create one. Owner-only storage is an exact arm and cannot carry Search inputs or Search-screen presentation.
  Owner exclusions constrain Results immediately, with or without Search input or submission, and the Results summary, count, and contextual empty state include them. Owner-only configuration never creates or auto-launches Search. A worker sees the Search input screen only when at least one input exists. Removing the final input always confirms that the screen will disappear; it removes screen-only title/subtitle copy while preserving any authored Search-action condition and the independent owner rule. The action has no authored label: its button reads "Search All Cases" in every language.
  With zero inputs, an explicitly enabled Search action auto-launches on web when an effective **Cases available** rule exists and the action is relevant. Without that filter it remains a manual action on the ordinary case list. The Search canvas describes the actual shape without depicting copy for a screen the worker never sees. An always-on `caseListConfig.filter` by itself never invents Search. Clearing the final availability rule removes only a presence-only marker; authored Search-action or owner settings survive.
  Choosing **Always allow Search** confirms before removing a saved Search-action condition. Empty Search enable/disable, final-input cleanup, and owner-only availability ride the canonical semantic fields on `updateModule`; fresh-state reducers preserve peer-authored settings, inputs, and filters. An absent `caseSearchConfig` projects the authored default at preview/wire time.
  Authored information labels stay primary in property pickers (readable-name qualifiers appear only for collisions), while the search input's internal reference name and niche action condition stay behind **More settings** disclosures that open automatically when an active setting needs attention. Pickers and seeds consume the exact effective catalog: `case_name`, `external_id`, and `date_opened` are the only Nova spellings for those standard values, and rejected CCHQ detail names never enter a live Builder state. Every predicate/expression leaf stores the search input's UUID; renaming changes only its projected saved name, so no reference rewrite occurs and a peer may safely reuse the old name. Removing a referenced input never cascades: `searchInputRemovalDependencies` groups every exact AST occurrence by its friendly owning surface, and the review dialog routes to the first occurrence in Cases available, a sibling search field's condition or starting value, a calculated column's formula, Assigned cases, or the Search button's display condition. Returning recomputes the live dependency set; zero uses closes review and restores focus to **Remove search field**. The always-on rule and a search field may narrow the same property: they intersect at runtime, an empty input leaves the base rule alone, and a disagreeing value legitimately returns zero cases.
- **What the menu opens on is one choice in the Search panel's rail.** `SearchWorkflowSetting` offers Search first, Results first and Case list first, and under Case list first a Request default search results switch (the saved preference leaves Android waiting for the worker to submit), and under the first two Forms read the search, each offered by declaration with `platformPickerLine` and disabled with the gate's reason, writing `caseSearchConfig.workflow` and `formsReadSearch`. The choices are the `detail/appSettings/AppPlatformsSection.tsx` pattern under the legend **When this menu opens** (`data-search-workflow-setting`, each choice `data-search-workflow-choice`), the switch a `ToggleRow` inside `data-forms-read-search`; the patches, the reasons and the canvas sentences live in the pure `searchWorkflowModel.ts`, and the gate's reason is the first finding of the choice's exact batch, reviewed through `lib/doc/hooks/useOfferedBatchRefusals.ts`. Case list first clears Forms read the search in the same patch and keeps it as `inactiveFormsReadSearch`, which Search first and Results first turn back on through `offerSearchNameMutations` (a fresh results name where a related menu holds this one's, as the switch does); while it is kept, Case list first shows the switch inside `data-forms-read-search="kept"`, whose only edit lets it go (`keptFormsReadSearchOffMutations`), so a choice the kept setting stops (forms in the menu above, say) can always be freed. Enabling Search, adding a hidden value, or removing or hiding the last visible Search field goes through `withWorkflowAfterInputChange`, so a menu with nothing to fill in opens on Results first and the choice shows it. While Forms read the search is on and no button condition is saved, the **When Search is available** slot gives way to "This menu's forms read the search, so there is no Search button to show or hide."; a saved condition keeps its editor so the finding stays repairable. The Search canvas's panel carries `data-search-workflow` (its value the workflow) and states the choice's line under its heading, the Search screen that holds only its button under Search first, the menu opening on its cases under Results first, and what a saved Search button condition does while the forms don't read the search.
- **Search on a menu that shows its forms above** stays editable. The inspector explains why workers won't see a Search or Register button there. “Forms read the search” remains gated. “Search again after clearing” applies to a desktop Web Apps screen at least 992 pixels wide.
- **Remove unused Register files** appears under **Where its forms show** in Module settings only when `lib/doc/unusedRegisterFiles.ts` finds saved files the app leaves out. The inline gate reviews the same edit the button commits. Removing the links takes one Undo step. On success the button focuses the mounted section heading immediately, before the popover can reclaim focus. The live form button and Project files stay in place. Restoring uploaded files checks that every file is still in the Project, even if the browser remembers its details. A missing file leaves all the links cleared. Built-in icons need no request.
- **Where a menu's forms show is one switch in module settings.** `detail/moduleSettings/MenuScreenSection.tsx` (**Where its forms show**) holds **Show its forms in the menu above**, which commits `lib/doc/displayConditionMutations.ts::setModuleFormsInMenuAboveMutation` through the inline gate and is never hidden: where the gate refuses the change (a menu that is a link's target, holds an entry point or searches) it is disabled with the gate's own sentence (`useOfferedBatchRefusals`). Its lines (`menuScreenCopy.ts`) say where the menu's forms show, from `lib/domain/menuScreens.ts` (`menuAbove`, `screenCaseFirstBlocker`); while it is on, the name and appearance sections say the menu's name, icon and spoken label are kept and not shown, and the app tree's module row names the screen its forms show on.
- **Form button on the list is the Results canvas's setting.** `case-list-config/canvas/RegisterFromListSetting.tsx` (mounted by `CaseListCanvas` for a module with a case type) offers a form that creates a record for the list or follows up on its chosen parent (`Module.caseListRegistrationForm`, the `always` arm): each choice carries the batch that would offer it (`lib/doc/alwaysOfferedRegistration.ts::alwaysOfferedRegistrationChoices`) and is disabled with the gate's sentence where the gate refuses it (`useOfferedBatchRefusals`). It edits the button's text, visibility, icon and spoken label, and, for a form that registers a record, **After registering** (**Back to this list**, **Continue with the new case**), and says where the form's own After submit is in force, with a button that opens it. While the list offers its own form after an empty search, the setting keeps the button files editable and links to When no cases match. A form a list offers says so in its entry row (`FormEntrySection`), and its removal is refused naming each list, with **Stop offering it** on the refusal (`lib/doc/caseListRegistrationDependents.ts`, the toast action of `lib/doc/mutations/notify.ts`).
- **Address picker confirmations check both ends.** When showing a picker or its blank checkbox would turn off **Also find blank** on linked fields, confirm against the current affected rows and reasons. Linking a receiver checks the pickers that would tick its box. Dismiss stale confirmations without editing either side. Keep a confirmed change in one undo step.
- **Removing an address field reviews the links to it.** Search lists each field whose active address source has the picker's UUID. Review opens that field at **Fill from an address**. Clear or change the source, then return to the picker, where Nova checks the current links before removal.
- **When no cases match is one decision reachable from two places.** `case-list-config/canvas/CaseListRegistrationSetting.tsx` (mounted by `SearchCanvas` only while the Search action is active and the module has a case type) and `detail/formSettings/FormEntrySection.tsx` (a registration form's **How this form opens** row) both drive `case-list-config/caseListRegistrationReview.tsx::useCaseListRegistration`. It plans through `lib/doc/caseListRegistrationForm.ts` (`caseListRegistrationFormMutations` births a new form carrying every prompt; `caseListRegistrationMutations` names an existing registration form in the menu's `caseListRegistrationForm`), reviews the exact batch with `inline.reviewMany`, and names the consequences in `CaseListRegistrationReviewDialog` before `commitMany`: Forms read the search turning on, the form leaving the menu, and where it opens after submit (explicit First menu, or the scalar native return: Results with the new case while the module keeps a menu form, otherwise Search). The offer is disabled with the `forms-read-search` picker line where Android is declared, with the sentence naming the list's offer while it always offers another menu's form (`lib/doc/alwaysOfferedRegistration.ts::afterEmptySearchOfferBlocked`, which the review and `update_form` / `create_form` also refuse on, so neither arm replaces the other in passing), and with the gate's sentence where the gate refuses every way of offering a form (`useOfferedBatchRefusals`; a menu a carried create needs advanced reads `FORM_LINK_NEEDS_NEW_CASE_DATUM`'s). New registration on a multiple-selection host includes explicit First menu in the reviewed batch; changing an existing form's entry preserves its authored destination and refuses an unsupported return instead of changing it silently. Gate blockers render in that dialog instead of a toast. Clearing is reviewed the same way, because a menu registration form cannot open from the search: `caseListRegistrationMutations(…, null)` turns Forms read the search off, keeps the case list menu entry, and removes the `default_value` of every field whose only search read is its starting value (`searchAnswerDefaultsOf`; a read in any other slot stays and the gate names it), and the dialog says so. The form row edits the Register action label through `caseListRegistrationMutations` with `{ label }` (the menu slot's `label`, translated as `case-list-registration-label`), appends carried answers with `carrySearchAnswersMutations` (one field per prompt the form does not carry yet), and `FormSettingsPanel` replaces the generic `AfterSubmitSection` with `NoMatchesAfterSubmitSection` for the menu's case list registration form: only explicit First menu (`firstMenu`) and, on scalar hosts, the implicit native return are offered. The display-condition and link controls remain hidden. Clearing the entry preserves an explicit First menu choice. `appTree/FormCard.tsx` marks the form (`data-case-list-registration`). Search-input removal review composes `searchInputRemovalDependencies` over the rendered config with `searchInputFormFieldDependencies` over the document (the `#search/` readers live on other screens); a `form-field` dependency closes the review and opens the field with `navigate.openForm`, and the person presses Remove again once nothing reads the answer.
- **Date range is one paired widget, not a mode layered onto a one-date field.** Choosing **Between dates** atomically changes the field to **Date range**; switching away changes it back to a single-value widget. **Starting dates** stages both calendar choices until the author accepts a complete pair. A calculated starting value stays in the shared expression editor. Switching back to fixed dates leaves the calculation intact until acceptance. The mode transition commits the complete target arm atomically.
- **Workspace findings are config-derived, not editor-derived** — the workspace re-derives the whole-config verdict purely, independent of which Activity-preserved tab is visible, mirroring each editor's verdict source so they can't disagree. The same derivation drives the per-tab error dots AND findable canvas marks (`caseListConfigVerdicts` — one walk; a tab dot must point at a visible row, the **Cases available** composer, or an off-screen definition inside **Add information**). Filter findings always route to Results and mark the directly editable condition surface, never Search or a nonexistent filter inspector. The workspace reads the EFFECTIVE case types (`useEffectiveCaseTypes` — the same view the commit gate's validator resolves against, with honest-unknown-permissive column applicability), never the raw catalog. The builder-level **Case data** manager uses `useMaterializableCaseTypes` for case-row creation/replacement (the insert schema's exact shape) and the effective view for its app-wide property inventory, including implicit standard values. The running-app list consumes the materializable view. Case-data creation/replacement never appears inside simulated Preview, and edit mode does not fetch a case merely to decorate its arrangement rows.
- **Case data owns app-wide property identity; “Saves to” shows a field's writes.** The field inspector's `CaseWriteEditor` shows the field's view of the form's case writes, one row per write whose value is its answer (`fieldCaseWriteViews`), and edits each through `planFieldCaseWrite`: this form's case, a case above it (`via`), a new child case or the worker's record, each offered by `caseWriteChoiceVerdict`. A case above it is offered on a follow-up or close form only, one choice per chain of links (`caseWriteRowModel.ts::ancestorCaseWriteChoices`), and a row on this form's case on such a form, or on a case above it, carries **Save only if changed** (`onlyIfChanged`), off with its reason while CommCare HQ keeps the change in Save to Case (on a new case its line says it saves only a given answer; on a name row it is the follow-up's rename alone, and on an owner row it saves only a given owner); toggling it is one planner choice, the row's own destination with `onlyIfChanged` turned the other way (`onlyIfChangedDestination`). It includes declared properties that currently have no writer, and creates a new property only as the complete pair in the same gated batch; a row on a change the planner does not write for a question is read-only and offers Edit in case changes; field ID remains independently owned and the visible expression projection stays readable as `#<case-type>/property` (for example `#patient/status`). The breadcrumb's **Case data** control is available wherever the app has case types and is the one home for the full property catalog. Standard row scalars remain visible and locked. Editors may author one simultaneous, lossless rename relation across custom properties; swaps, chains, and cycles are supported, while merges, overwrite-by-rename, temporary spellings, and aliases are not. Review is derived from the exact document rewrite walker, then a read-only server preflight counts real rows and held values; a changed mutation cursor requires Review again. The modal remains pending until the exact admitted rename batch is acknowledged. Viewers see the same inventory without rename controls.

## Data review (`data-review/`)

The module-scoped canvas screen (`/build/{appId}/{moduleUuid}/data-review`, edit-mode only — preview shows the running case list for its URL) where saved values a type conversion couldn't carry are put back, overwritten, or dismissed. **The unit is the CASE, and the hold is real**: a case with any active (undismissed) kept value is HELD out of the running app — excluded by default from every case-store read (`QueryArgs.includeHeld`, query/count/form loading/search all inherit it), released the moment nothing is left waiting (every value put back, overwritten, or dismissed; a dismissed entry moved back to review re-holds). Storage stays per-value; availability is per-case. There is no occupancy verdict — nothing can land a newer value in a held slot — so `standing` is `fits` / `blocked` / `undeclared`, and an explicit Put back OVERWRITES whatever the slot holds (a narrow-options flush's surviving subset, a rename's standing destination value); only the review's human decision overwrites — the saga compensation and the convert-back auto-restore never do. **Vocabulary is plain words only** — no coined terms ("set-aside"/"park"/"quarantine" never render; a hyphenated compound invented for the feature reads as jargon the user was never taught): values were "kept", the screen is "Data to review", the restore verb is **"put back"** (always with a success toast naming where the value went — an entry silently leaving the list reads as "no idea what that did"). **Reassurance lives in the verbs, never appended disclaimers** — "kept" and "moves to the Dismissed list" already say nothing was deleted; a trailing "Nothing was deleted." on every surface is banned repetition. **The header explains the interface once; each row then tells its own story in one clause.** The page description states the mechanism (a saved value that no longer fits holds its case out of the app), the actions, the release (nothing left waiting → the case returns), and the automatic return on a type change back — there are NO per-property notice cards collating "convert back" prose above the list. Under each row's chip + value sits the standing phrase (`standingPhrase` in `dataReviewModel.ts`): a short present-tense fact mapped from the server-classified `standing` — "Isn't a date" / "Isn't a single choice" (blocked; the type word comes from the same declaration the chip icon reads, so they can't disagree), "The property was removed" (undeclared), "Fits the property again" (fits). Never park-time history replayed as if current (`fromType`/`toType`/`reason` are captured at park time and go stale; `reason` is developer voice and never renders), never a paragraph. A select block is always a SHAPE mismatch — the stored select schema carries no option enum, so a narrowed-away value stands fits (its case is held; put back overwrites any surviving subset), never blocked-on-membership. **The CASE is the anchor**: one card per case with its waiting values as rows (people review records, not floating values), and each card's **View case** opens `CaseDetailDialog` (the ONE read that passes `includeHeld` — it exists to inspect a held case) — the whole record as a scrollable vertical table (declared properties in catalog order, then undeclared saved keys; select values render their option labels; loading renders a `Skeleton` table in the final column geometry) — so decisions are made against the record, not a floating value. **Identifiers render as `NameChip`** — a variant of the typed case-property reference chip (`lib/references` case-family tint + `CHIP` constants; wrap-enabled and selectable, unlike the editor chip) carrying the property/case-type ID in mono, never a humanized label and never inline prose. A declared property's chip icon is its CURRENT data type (`DATA_TYPE_ICONS`, the same icons the field palette uses) — that icon beside the literal old value shows the mismatch the standing phrase states; an undeclared property keeps the case family's database mark. Used in rows, the Replace editor, the case dialog's table, and the Case data popover's case-type reference alike. Two filter pills — **Ready to review** (active) and **Dismissed** — partition the list; the Dismissed pill disables at zero and the effective filter falls back to Ready when the last dismissed entry leaves. **A row offers every action that works for it**: Put back when the value fits again (`standing === "fits"`; a human decision made against the whole record — it overwrites the slot, and anything non-redundant it displaces is archived as a new dismissed entry, reported in the toast), **Overwrite** whenever the property is still declared (one name through the whole flow: the row action opens the editor, whose commit is the warning-styled **Overwrite value** button — amber `warning` Button variant, no forward-explaining footnote; the outcome toast reports the original archived under Dismissed), and Dismiss always; NO Put back or Overwrite when the park's property is no longer declared (the store rejects an undeclared patch key on every save). A DISMISSED entry is never restorable directly — the store's dismissed gate keeps a stale client's Put back — its one action is Move back to review. A button that couldn't work is never rendered at all, let alone disabled beside a live one — and every action keeps ONE fixed appearance on every row: all ghost with an icon + label, constructive actions (Put back, Replace, Move back to review) in violet action text held through hover, Dismiss in secondary. No per-row "primary" promotion — a variant that changes with the row's sibling buttons reads as random emphasis. Discovery actions that land on this screen (the popover's Review data, the conversion toast) exit preview first — in preview the URL renders the running case list, so the press would read as a no-op. Derivations (case grouping, filter partition, standing phrases, Replace-draft normalization) live in the pure `dataReviewModel.ts` and are unit-tested there; the temporal arms of that normalization hand off to `lib/domain/temporalValues.ts`, so a value put back here is stamped exactly as the identical value entered through a form — a datetime takes the EDITING VIEWER's offset (not `Z`), because that is what the device stamps and what the viewer-local `format-date` reads back; the `standing` verdict is server-computed per entry (`listParkedValues`) and never re-derived client-side. The Replace editor's temporal inputs are the shadcn primitives: date (and the date half of datetime) is `DatePicker` (`components/shadcn/date-picker.tsx` — the same component the running Search screen's date prompts wrap; NEVER a native `<input type="date">`/`"datetime-local"`, whose browser picker pops over Nova's theme, and never a hand-assembled Popover + Calendar), and the time half is `TimeField` in the locale's clock (example "2:30 PM", never a 24-hour spelling worn as theme) whose hand-typed value `replacementDraftToValue` parses strictly through `lib/ui/clockTime.ts` (12-hour or bare 24-hour, shape + ranges) instead of trusting. Discovery is the reconciler's conversion toast (action → this screen), the amber dot on the Case data trigger, and the popover's review section (HELD-CASE count via `heldCaseCount` + Review data button, no property list — the discovery surfaces speak in cases, the unit the app is missing) — all fed by ONE `useParkedValues` list on the shared case-data invalidation channel. The builder's case-data population count (`loadCaseCountAction`) passes `includeHeld: true` — the manager governs stored rows, held or not. While sample creation is pending, the Case type picker, Manage case properties, and Review data are disabled alongside the write action; the progress explanation remains the only keyboard stop until the result is visible. There is no tree node — the screen is reached from those signals and shared links.

## Project data (`project-data/`)

The URL-owned workspace for the Project's shared data tables
(`/build/{appId}/project-data[/{tableId}]`), rendered by `ProjectDataWorkspace`
as a centre-canvas surface beside App setup, the case workspace, and data
review. It reaches the author from the expanded sidebar's footer, the collapsed
rail's footer, and therefore the handset structure drawer — never as a tree
node. The `Location` kind carries **no `moduleUuid`**, which is what makes the
boundary structural: every module-keyed helper branches on it explicitly and the
compiler finds any that doesn't. Preview from here leaves for the app home; a
lookup table has no running counterpart.

`ProjectDataWorkspaceProvider` is the single controller, mounted above the
builder row in `BuilderProvider` beside `CaseListWorkspaceProvider` and for the
same reasons — one fetch plus scope-keyed selection, row-draft, and conflict
state shared by the canvas and rail, and a host element whose type never changes
so the subtree cannot remount and sever chat's live run.
`useProjectDataInspector` is the rail's third selection source; the three are
mutually exclusive because the URL makes them so.

**The grid scans; the rail edits.** Cells are typed, and a date column needs
`DatePicker` while a time column needs `TimeField` — floating surfaces that
cannot live in a dense scrolling cell with a 44px target. So the grid is a real
`<table>` in server windows of 25 rows with
a search box over scalar cells, row details and repeated values and properties, a selected row opens in the rail with
one correctly-typed control per column, and bulk change goes through CSV
replacement. Paging rather than virtualizing is a semantics decision first: it
keeps `<th>`/`<td>` header association and screen-reader table navigation that a
virtualized ARIA grid would have to hand-roll.

Row details and repeated-text columns retain the ordered occurrence list and each
value's property map. The rail can show an unspecified field, a zero-item list
and an item containing empty text. Conflict recovery shows the original and
saved details, rebinds the draft by stable member IDs and asks before discarding
values whose definitions were removed. A rich table accepts structured JSON
row additions. CSV replacement is available for scalar definitions.

**Every dirty row draft and unresolved conflict lives on the CONTROLLER, not in
the row's body.** Close, Escape, another selection, route navigation, row
deletion, and table deletion all unmount the body; none is consent to discard.
The controller keys sessions by Project/table/row, the grid marks and reopens
them, and the table list has one navigable **Row work to review** entry for every
retained session — including conflicts with no dirty edit and tables deleted
while another route was open. A missing table renders a read-only local row copy
from its last authorized snapshot; recreating the same name under a new UUID
does not revive it. Inspector Close only hides; Save and explicitly labelled
discard buttons clear, even when edit access was revoked and the retained values
must render as read-only text. Row/header controls carry their stable identity;
Close/Escape resolves that exact control after selection clears and temporarily
marks it for Base UI's narrow/handset drawer final-focus callback, with the
table's back button as the missing-origin fallback.

Every row editor captures an immutable edit-session baseline: the row, ordered
columns, and table revision as they stood when editing began. A pristine editor
follows realtime; the first edit stores a controller session and every later
save compares against its original baseline. Save-conflict drafts are
reprojected onto the exact fresh columns: stable same-type temporal cells keep
lossless metadata, retyped cells keep raw text but validate as the new type,
and an invalid date/date-time spelling stays visible and copyable beside a
picker that cannot display it. New columns are editable, and removed authored
values are separately retained behind a mandatory acknowledgement. Resolution
buttons accept only parsed fresh-schema values and write against that displayed
generation. If the row is gone, Save as a new row appends, selects the returned
row id, and the grid clears any search and reveals its page. A failed resolution
leaves the conflict and draft on screen.

**The conflict policy lives in `projectDataModel.ts`, pure and unit-tested.** A
table's optimistic token is `max(definitionRevision, rowsRevision)`, so ANY
concurrent change invalidates it. `rowWriteConflictVerdict` retries only when a
fresh read proves the edit is still the same edit — identical row values AND
unmoved columns, because a retype changes what a draft means even when its cells
match — and otherwise shows both versions and asks. A CSV replacement
conflict always asks and never retries itself, because a
replacement discards every row by definition, so drift is exactly the case where
resending destroys the change. **The draft is never discarded, in any branch.**

One CSV choice is an atomic `LookupCsvSelection`: File, copied bytes, filename,
row count, checked columns/fingerprint, Project/table id, definition revision,
table revision, and the row count it will replace. A monotonic generation makes
the last-started `arrayBuffer()` read win. Project, schema, or row-generation
drift disables Replace until the same bytes are checked and explicitly reviewed
against the latest table. No replacement conflict retries itself, and Dialog
close, Cancel, and file selection are blocked while the upload is in flight. The
native file input clears after capturing the `File`, so the same path can fire a
new choice after a read failure; diagnostic overflow counts subtract the eight
entries actually rendered.

Row drafts store raw text without trimming. Empty text, whitespace text, and an
absent UUID key stay distinct. Time and datetime controls hide storage's
required RFC 3339 timezone suffix while retaining the original suffix and exact
stored spelling — including fractional seconds — for a no-op round trip.
Type-away/type-back is still a no-op because immutable source metadata survives
intermediate edits; edited existing clocks keep their offset, and new temporal
values use `Z` because Nova has no authored app timezone. Viewer rows/columns
render as read-only text, never disabled form controls.

Table name, table export-tag, column label, and column wire-name drafts use the
revisioned-text model in `projectDataModel.ts`: pristine drafts reseed from
realtime, dirty drift requires an explicit Use current / Keep my draft choice,
and writes carry the captured revision. Export tags render on both table screens
and only `delete`-capable authors receive the editor.

**A table CommCare HQ manages is a copy, and who manages it is read from its
manifest entry.** `useTableIsEditable(tableId)` answers `tableEditability`
(`projectDataModel.ts`) for the table's entry in the freshest manifest the tab
holds, the pushed frame or the workspace's read, and never the snapshot, so a
colleague's Manage in Nova turns every control over the moment the frame
lands; the snapshot refetches for the same change because it stamps the
table's definition. `edit` covers names, labels, columns, rows, order and CSV;
`changeSchema` the tag, a wire name, a type and removing a column; and
`deleteTable` stays `delete`, since removing Nova's copy is allowed. Every
control of `TableActions`, `ColumnInspectorBody` and the row bodies reads the
member that was its capability, and `projectDataInspector` hands the bodies
the refusal sentence as their read-only notice. `ManagedTableBanner` says
where the table lives and offers Refresh, Open in CommCare HQ and Manage in
Nova, or the hand-back on a table Nova took over; a control a person can't
use stays and says why, and a member with no connection on the table's server
is invited to connect in place of Refresh and the hand-back. Its two
confirmations (`ManagedTableDialogs.tsx`) name the apps that read the table.
The banner's day of the last refresh is the snapshot's (`table.hq.refreshedAt`),
since the manifest carries none, and the page reads the table again after its
own refresh. A write the server refuses with `managed_in_hq` means the tab
missed a change of who manages the table, so every writer reads the table and
the manifest again (`projectDataModel.ts::readAgainAfterRefusal`,
`isManagedRefusal`) and the controls step aside under the refusal they show.
A column CommCare HQ's table no longer has carries **Gone in CommCare HQ** in
its header and names, in its inspector, the apps that keep it.

Destructive changes (delete table, remove column, retype column) go through
`DestructiveChangeDialog`, which NAMES the apps that would break — including one
in the trash, said as such, because a blocker the author cannot find reads as a
phantom. Its pre-flight read is advisory; the transactional edge check is the
authority, and a refusal renders its own blocking set in the same words. It is a
real `alert-dialog` rather than the confirm-in-place pattern, so it needs no
`useInlineConfirmFocus` — the dialog primitives own focus entry and return. The
row-delete confirm inside the rail IS confirm-in-place and uses the hook.

The advisory preflight is a three-state gate: loading, successful (possibly
with named blockers), or failed with Try again. A failed query never becomes an
empty blocker list and the governed action stays disabled until the scan
succeeds. A transactional `referenced` refusal without resolved app names is
also an authoritative block; it renders **Check references again** and never the
empty-success sentence. An optimistic refusal adopts the returned current
revision, reloads the table, and reruns the preflight before another
confirmation is enabled.

The select's own editor entry (`editor/fields/OptionsSourceEditor.tsx`) owns its
one required `optionsSource`: either an inline source with at least one
UUID-identified option, or a complete lookup table/value-column/label-column
source with an optional row filter. A mode switch edits a staged replacement and
commits the whole valid source atomically; cancelling leaves the current source
untouched. No inactive source is retained. The editor consumes the builder's
shared rows-free Project table catalog and supplies its exact definition
generation to the optimistic client commit gate. Current
Project, manifest Project, definition Project, Project revision, table id, and
manifest/definition revision must all agree; unavailable, failed, mismatched,
cross-Project, and kept-stale context never authorizes a new reference. Equal
Project revisions make a double omission a deletion; any other settled mismatch
is a visible Retry that reloads BOTH resources instead of permanent Loading.
Both list and definition failures have a visible retry, a list failure never
labels the saved selection deleted, and the authoritative writer repeats the
verdict against fresh Project state before persistence.

## Display conditions (`conditions/`)

A module's and a form's navigation display condition are authored on their own
URLs (`/{moduleUuid}/condition`, `/{formUuid}/condition`), rendered by
`DisplayConditionCanvas` as a centre-canvas surface beside the case workspace and
data review. The module/form **settings panels** own the setting — summary plus
Add / Edit / Clear through the shared `ConditionSlotSetting` (the Search
panel's row uses the same component) — and Edit navigates to the URL,
because a recursive condition does not fit a popover.

**The screen leads with where the condition takes effect**, and that is the whole
design problem: the same form condition is checked on the case list in one module
and on the form list in another. `displayConditionCopy.ts` derives every word from
the carrier alone and is unit-tested, so the explanation cannot drift from the
scope the editor enforces. Three of the four `CaseDataScope` values apply here
(the fourth, `table-row`, belongs to lookup filters): `per-case`,
`selected-case` (one already-chosen case's OWN properties — relationship walks,
counts, and presence tests are withheld with the scope's own reason, because
CommCare cannot reach them from the case-list screen), and `global`.
`PredicateEditProvider` composes the matching admission oracle in front of any
caller oracle, so a new surface cannot silently offer a read the gate rejects.

Preview from a condition URL runs the surface the condition governs — HOME for a
module (entering the module would route straight past the screen its condition
decides, and a case-first module's screen redirects to its case list, rewriting
the URL), the form itself for a form. `FormScreen` and `ModuleScreen` therefore
accept their `*-condition` URL as identifying the same entity, and every other
Activity gates on `editingDisplayCondition` so exactly one surface is visible.

Removing a condition is confirmed wherever it is offered — the shared
`ClearConditionButton` carries the same words on the settings row and on the
canvas — and dispatches an explicit `null` (`lib/doc/displayConditionMutations.ts`
records what that spelling buys). Commits use the `inline` gate flavor: every
single choice the editor offers is admissible, and the one refused tree, a
condition that is or starts with "never", is refused BESIDE the rule, in the
sentence that points at the Show on the menu switch, rather than as a toast over
a silently reverted edit. `allowsNeverMatch` is its own axis, not a reading of
`caseDataScope` — the Search action's condition is `global` too and legitimately
admits `match-none`.

A Show on the menu switch sits beside the condition on a module's and a form's
settings, on by default (`hiddenFromMenu`). The condition editor stays, labelled
"When shown on the menu". With the switch off the section says how the item is
still reached on each platform the app runs on
(`displayConditionCopy.ts::formOffTheMenuNote(platforms)`: on Android from an
after-submit link or an entry point, in Web Apps only from an entry point that
ignores display conditions). The switch commits through
`setModuleHiddenFromMenuMutation` / `setFormHiddenFromMenuMutation` and shows
the gate's refusal beside it, which is how a module that is a link's target or
holds an entry point stays on the menu.

## Case changes (`case-operations/`)

A form's ordered case operations are authored on `/{formUuid}/operations`, with
`/{operationUuid}` selecting one — the one form-owned configuration URL that
carries a selection, because a form can hold twenty changes and "look at this
one" has to be sendable. The form-settings panel's **Case changes** row states
the count and hands off; Preview from either URL runs the owning form.

**The list and one change's detail are mutually exclusive screens on that one
URL, at every width** — `PreviewShell` picks between them on `operationUuid`
alone. That is a decision, not a missing reflow: no width shows both, so adding
a master/detail mode would be a second layout rather than a responsive tune.
The cost is that walking a long sequence rests on Previous / Next and Back
rather than a visible list, which is what the 20-change end-to-end journey
exercises.

**A calculated case type is a formula on the change's detail canvas.** An
explicit create can read the type from a text answer and edit the formula in
the same scope as the other submission values. Its neutral writes name the
text properties on the change itself. The rail's named case type can replace
the formula through the same gated edit as any other type change.

**The rail body is KEYED by the change** (`activeInspector.tsx`), and it is the
only rail body that has to be: it holds per-change confirmation state (an armed
removal, an armed action change), and Previous / Next changes only the
`operationUuid`, so an unkeyed instance is reconciled in place and one Enter
commits a confirmation the author armed for the change they just left. The
canvas siblings in `PreviewShell` key for the same reason.

**The list is the screen the platform never had.** Each row is a sentence
(`operationSentence.ts`) — a display projection with no semantics of its own,
same discipline as the display-condition summary printer — and shows the
conditions it inherits from earlier changes AT REST, not on hover.

**This form's case is the first change.** The own arm is the first row,
without a handle; a keyboard move of it or above it is refused with its own
sentence (`lib/doc/caseOperationMutations.ts::OWN_FIRST_MESSAGE`, reason
`own-first`). Form settings hold this form's case
(`detail/formSettings/OwnCaseSection.tsx`, pure state in `ownCaseModel.ts`):
on a close form **Close the case** chooses **Every time** or **When a
condition is true**; on a registration **Create the case** chooses the same
two over `form_open_condition`, and **Close the case it creates** chooses
**Never**, **Every time** or **When a condition is true** over
`form_close_condition`. A condition is an ordinary card editor over the row's
slot and commits as one `updateForm`, and every other choice commits its
stored value as one `updateForm`. Beneath each row is where CommCare HQ keeps
that change (`formCasePlacementView`), with the held suffix where a publish
keeps it there; a registration that never closes its case shows no line under
its close row. On a follow-up or close form each write of the own arm has an
overflow menu (`ownWriteMenuModel.ts`): save it to a case above the form's
case instead, and **Save only if changed**, with the reasons the Saves to row
gives, each item one whole own operation the gate admitted or disabled with
the gate's reason. Only the open popup builds and checks candidate operations,
using the current writes and gate on every render. No other change's writes
offer either. Under a change's new
name and its owner, **Save only if changed** (`facetOnlyIfChangedModel.ts`)
turns on the facet's own flag (`CaseFacetOnlyIfChanged`): a follow-up's or an
update's rename, and the owner of the own case, a create or an update where
that owner is an answer, never the worker or no one; its line says an owner is
saved only when given, and the switch is disabled with the gate's reason or
while CommCare HQ keeps the change in Save to Case.

**Each change's rail ends with Where CommCare HQ keeps it, read-only.**
`CaseOperationInspectorBody`'s `PlacementRow` states the placement's line
(`placementLine`, with the held suffix where a publish recorded it) after the
change's settings and before the remove row, for the own case as for every
other change; a change the placement plan gives no place shows no row.

**Update the worker's record is a choice in the add chooser where the app
declares worker properties.** `CaseOperationsCanvas` offers it from
`seeds.ts::workerRecordSeed`: the change is born with one write, of the first
declared worker property, from the first answer that can be stored as it (or
an empty text value), and is offered by the gate's verdict over that exact
operation, so a second worker record update on one form is disabled with the
gate's sentence. With no worker properties declared the item is left out.

**Both reorder gestures read ONE map**, which is what makes them structurally
unable to disagree: `caseOperationMoveVerdicts` (`lib/doc/caseOperationReview.ts`)
answers the move planner for every destination at once. Drag feeds it to
`useReorderableList`'s `canDropAtIndex`; the source is captured on the handle's
`onPointerDown`, which precedes dragstart, so the FIRST pointer move is already
gated rather than one frame late. Keyboard asks the same map through the pure
`planKeyboardMove` before committing. `commitMove` re-asks against the live
document and `view.move` re-plans at commit, so a peer edit mid-gesture cannot
slip an illegal move through — that path says the list changed rather than
silently doing nothing. **A refused keyboard move ANNOUNCES why and names the
operations**; that parity with the pointer's disabled drop zone is the point of
the unit. Refusals go to `role="alert"` (the screen is otherwise unchanged, so
the press would read as a no-op) while the polite region carries only outcomes
that DID something, so an author hears one sentence rather than two.
Moving to the current rank is a real no-op: no store
dispatch, or undo entry.
`dependent-reference` and `execution-order` stay distinct — the second is a
property of the submitted form, never the author's mistake, and the copy never
implies otherwise. **Three refusals, three sentences, and none of them is a
paraphrase of another** (`refusalCopy.ts`): a `reference` dependency names what
uses this change (or, when the moved change is the one that would break, what it
depends on); a `target-type` dependency names whose KIND OF CASE would change and
never says "makes" or "uses", because nothing is made or used and the reference
wording would name an unrelated change; `execution-order` speaks about the
submitted form. The copy layer never re-derives which of the two dependency
constraints refused — the planner carries it — and no sentence names the moved
change back to itself.

**AST in the canvas, choice in the rail.** The detail canvas owns the condition,
the name / rename / owner expressions, the writes with their per-write
conditions, and the links; the rail (`useActiveInspector`'s third source) owns
the discrete settings and removal. Adding is chooser-first and lands a complete
operation the gate already accepts (`seeds.ts`, proved through
`mutationCommitVerdict`); removal asks `removalPlan` first and, when something
depends on it, names each blocker and the exact slot rather than offering a
delete that would bounce. That list is `view.removalBlockers` — the REMOVE
planner's own answer, not a reference walk, so a blocker that depends on the
case TYPE is listed with no slot instead of vanishing and leaving the heading
over an empty list. Inline confirmations use `useInlineConfirmFocus`.

The owner slot additionally owns the app-scoped organization picker. A fixed
place is stored by row UUID; a reverse hop stores the destination level UUID
and the readable case type, then derives the nearest case-owning ancestor's
lineage key at emission. These two terms must be the complete owner expression,
so the generic expression card never renders them. Its location control offers
only live case-owning places and reverse destinations with a case-owning level
above them; the transaction remains authoritative for persona-specific
address-book reachability and races.
A staged owner picker belongs to the exact expression it opened from; a peer
replacement or clear controls the displayed mode. `caseOwnerUi` owns that
transition and the distinction between incomplete catalog reads and missing
saved places. `personaLocationEditor` derives assigned rows and bounded removal
verdicts from the real organization rules. Assignment gestures propose complete
ordered identities; page changes and main-row focus follow a successful document
commit, while incomplete reads pause changes.
Organization location choices share `LocationChoiceSelect`: at the 10,000-row
store bound it searches by name or unique site code, pages 50 rows at a time,
mounts only that page's options, and runs cross-store candidate verdicts only
for that bounded page. Never replace it with a full `SelectItem` map or a
whole-snapshot verdict inside an unbounded `.filter(...)`; either one makes a
single open picker quadratic. A rejected candidate remains in that bounded
page as a disabled option with its exact refusal reason; filtering it out hides
the recovery path. Level authoring menus follow the same visible-reason rule.
A persona's assigned-place list follows the same 50-row paging bound, and its
order-preserving mutation planner deduplicates with a set rather than rescanning
the growing result. The Places hierarchy itself is an ordinary
paginated list of disclosures, not an ARIA treeview: its buttons own keyboard
interaction, while every row carries a visible, non-shrinking numeric depth cue
so compact-width indentation caps never make distinct depths look identical.
Collapsed level rows do not mount their editors or compute cross-store choice
verdicts; only the open row may scan locations. A custom place-value save sends
one UUID-addressed patch, uses `null` for Clear, and rebases the authoritative
response under every draft typed while that response was in flight. When an
active reverse-hop owner rule requires descendants below a newly created source
place, the add form collects the complete required branch and sends it through
the store's one atomic create rather than attempting invalid sequential rows.
Every candidate in the action, case-type, target, identity-key, multiplicity,
retype, and link-type menus asks `view.editVerdict`; a stranded downstream
consumer therefore disables the exact choice with the planner's reason instead
of allowing a commit-gate bounce. That reason is one present-tense line in the
builder's voice (`offeredChoiceRefusal`), never the commit-rejection report — a
menu item's reason span collapses newlines, and nothing was attempted to report. Choosing a different known target is one
`retargetCaseOperation` transformation: target identity and the type established
by all earlier creates/retypes change in the same gated operation patch, while
every other facet stays intact for the verdict to adjudicate. Update/close adds
at the end use that same rolling session-type projection and `addVerdict`, never
the module's stale original type. A link target follows the parallel
`retargetCaseOperationLink` intent: session/prior-create choices atomically
carry their rolling type, an exact expression keeps its AST and asserted type,
and `null` changes only the target (the required `target: null` unlink value is
assigned rather than treated as an optional-slot clear by the granular
reducer). Relationship copy names an extension's host but never promises a
lifecycle cascade: Nova and a default HQ domain close only the case explicitly
named by the submission, so closing a host does not close its extensions.
Runtime-expression link targets immediately mount the same full
text-scoped `ExpressionCardEditor` as the operation's own target.
`caseLinkTargetView` gives the picker and the visible explanation under
**Connect to** the same outcome for each saved connection. A required match
stops the whole submission on a miss. **A case lookup** checks the cases
available when the form opened. If the ID and type have no match, a successful
submission removes the existing connection. Another required match can still
stop the whole form. `useCaseLinkUsesLookup` includes earlier shared updates
of several selected cases. Renaming a connection keeps that lookup,
even on a shared update saved before the lookup had its own marker.
A direct calculation uses its ID as given and a
blank ID removes the connection. **Remove this connection** works by name,
including with no case type saved. The saved outcome stays visible while a
replacement calculation is a local draft. A saved lookup-carrier-bearing operation is
persistently read-only in both the rail and canvas with the shared carrier
reason; callbacks also fail closed before dispatch. It remains visible and
movable because the move envelope never serializes its hidden AST. Selecting an
already-active target dispatches nothing and uses the exact current value while
computing its verdict, so a new target's `idFrom` and an expression target's AST
cannot be replaced by the menu seed. Viewer rows remain navigation buttons:
details and previous/next traversal are view capability, while handles, add,
remove, and every authored control remain edit capability.

`useCaseOperations` treats the render snapshot as intent, never as commit state.
Every callback reads `docApi.getState().doc` at invocation. Full-shape edits rebase
only changed scalar/write/link slots onto that fresh operation, refusing a
peer-deleted logical target or same-key peer add before local mutation. Adds,
removes, and moves resolve their targets against the same fresh snapshot; move
announcements use the rank and list length after the synchronous commit, not
the requested index captured by the gesture.

Which answers a change may read is not decided here: `lib/domain/caseOperationScope.ts`
holds the rule and the validator calls the same functions, so `formFieldScope.ts`
only APPLIES it. Every expression slot mounts with the context
`shared/editorAxes.ts::editorAxesForSlot(doc, slot)` builds, from the slot's
profile and the document: `formFields` narrowed by multiplicity, `userProperties`
(a worker-information read is legal in an operation: `caseOperations.ts` puts the
slug catalog in its type context), `operationScope` for the submission-local
vocabulary, and `caseDataScope`. It takes the document, not the slot id alone,
because `caseDataScope` follows the FORM (below): the profile says the slot reads
the form's case, and whether this exact form opens with one is a fact of the
document, which `editorAxes.ts` reads from the slot's form as the operation rule
does.

**The last two are not one value across the screen** (`editorAxes.ts` decides
the case scope and `editorScope.ts` the runtime target's operation scope, and
`__tests__/caseOperationValidByConstruction.test.ts` drives every slot × both
module shapes against the validator rule itself):

- `caseDataScope` follows the FORM, not the operation or the module's landing
  order. `validateCaseSnapshotUse` refuses a case property, a relationship count,
  and a presence test in ANY slot unless this exact form opens with a case. A
  follow-up or close form therefore uses `"per-case"` even when a registration
  sibling makes the module forms-first; a registration or survey form uses
  `"global"`, and its seeds compare a session value rather than a property
  (neutral, so adding a condition does not change when the change runs until the
  author edits it).
  `"selected-case"` is deliberately not the middle answer: it admits the chosen
  case's own properties and the gate admits none.
- A RUNTIME TARGET slot — the operation's own "which case to change", and a link's
  "work out the id at the other end" — mounts `RUNTIME_TARGET_OPERATION_SCOPE`
  instead of the operation's own. `caseOperations.ts` refuses `id-of` anywhere in
  a target tree (target that create directly), so the create list is EMPTY there.
  Empty rather than absent, because the two owner sentinels stay legal.

## After submit (`form-links/`)

A form's after-submit destinations are authored on `/{formUuid}/links`, with
`/{linkUuid}` selecting one, a destination or the otherwise link: the same
selection-carrying URL shape as case operations, for the same reason (a link
must be sendable; the rail body is keyed by it). The form-settings panel's
**After submit** row states the whole answer from `useAfterSubmitPlan`
(`afterSubmitCopy.ts::afterSubmitSummary`): "Goes to <x>" for a form without
destinations, "Opens <x>" for one destination or "Runs <n> destinations in
order" for several, and "Otherwise, <y>" beside them while the form may hold
an Otherwise or holds one. It changes the after-submit of a form without
destinations, or the Otherwise, in place through the shared
`OtherwiseChooser`, and hands off to the screen with **Add destinations /
Edit destinations / View destinations**. Preview from either URL runs the
owning form (`PreviewShell`, `previewBreadcrumbs.ts`).

**Destinations in the author's order, and the Otherwise its own slot.**
`afterSubmitPlan` (`lib/doc/formLinkMutations.ts`) is the single reader: the
destinations in author order, the ones that may not run (a condition, or a
carried case the held-case guard tests), the Otherwise, and whether one is
offered. The canvas lists the destinations under "After this form, these run
in order", each row a sentence: "Every time" or "When <condition>", and a row
that carries a case adds "When the case it carries is on the worker's device"
(alone, without "Every time", on a row with no condition, since the guard can
skip it). Every destination whose condition holds runs, on Android each after
the one before it finishes and in Web Apps only the first, which the
`after-submit-several-destinations` note row under the list says once there
are two or more. Any destination may sit at any position, so every row drags
anywhere. The last row (`OtherwiseRow`) is the Otherwise, **fixed and never
draggable**, because it is not a position in the order: it shows while the
form may hold one (`plan.otherwiseOffered`) or holds one, reads "Otherwise,
<y>" ("Otherwise, back to the app home" when none is stored), and says when it
runs: "When no destination with a condition or a carried case runs. It opens
before any destination that runs every time." (the last sentence only while
such a destination exists). It carries the one `OtherwiseChooser`, which
writes through `planSetOtherwise`; a form without destinations shows its
after-submit in the same place through the same chooser. The after-submit
pickers offer exactly `postSubmitDestinationsOffered`, and the Otherwise
pickers `otherwiseDestinationsOffered` (the same set less the app home an
absent Otherwise means), with the labels "App home", "First menu", "This
module", "Parent module: <name>" and "Previous screen" (`afterSubmitCopy.ts`).
Under a link whose target some worker may not see on the menu, the link
editor says what each platform the app runs on does
(`afterSubmitCopy.ts::hiddenTargetLine(…, platforms)`, from
`formLinkTargetVisibility`): a target form hidden by its condition opens on
Android and lands on the module that holds it in Web Apps; a target module
hidden by its condition opens with nothing in it on Android and lands on the
app's first screen in Web Apps. Choosing a built-in destination while an
otherwise link exists replaces authored work, so it confirms inline first.
"Another form or module" picks a destination right there in the workspace (a
new otherwise link, so a destination needing hand-made values is born
complete, or the existing one retargeted) and hands off to the workspace from
the settings popover.

**Adding is chooser-first** (**Add a destination**): "Go somewhere every
time", "Go somewhere when a condition is true", or "Otherwise, go somewhere
else", the last disabled while nothing might not run with "Give a destination
a condition first, so there is a time when none runs." (`formLinkAddChoices`),
then where. A conditional seed carries `false()`, a condition that never
fires, so the running app is unchanged until the author writes the real one,
and the detail opens with the editor ready (`conditionEditorHint.ts`, a
one-shot module hint: not doc state, not URL state). A destination whose
selection datums this form cannot match automatically (`formLinkCarryVerdict`
→ `manual-required`) is seeded with one `''` per required datum so
`FORM_LINK_DATUMS_INCOMPLETE` never meets a fresh link. An automatic
several-case carry has no manual alternative: `formLinkManualCarryVerdict`
withholds **Work it out here**, because an explicit datum map cannot stand in
for the complete selected collection. The canvas says the selected cases
travel together automatically instead, and a menu target carries no values,
which the section says. `__tests__/formLinkValidByConstruction.test.ts` pins
every offered seed, retarget, and conversion against `mutationCommitVerdict`.

**A destination's condition is optional, and the Otherwise is a role.** Saving
an empty condition clears it, so the destination runs every time, and the rail
offers "Run it every time" and "Give it a condition". "Make this the
otherwise" turns a destination into the otherwise link with its target and
carried values (offered by `planMakeOtherwise`'s refusals: an Otherwise
already stored, or no other destination that may not run), and "Make this a
destination" turns the otherwise link into the last destination
(`planMakeDestination`). Each planner report reads as a toast
(`afterSubmitCopy.ts::commitReportSentences`): "Where this form went after
submit is now its Otherwise.", "This form's Otherwise is gone, because every
destination now runs each time.", "This form's Otherwise is now where it goes
after submit.", and the dropped after-submit and dropped carried values in
their own sentences.

**No position is refused.** The drag takes every landing, and the keyboard's
`planKeyboardReorder` (`shared/keyboardReorderPlan.ts`, the generic decision
`case-operations/keyboardMove.ts` delegates to) runs with no refusal, as
`formLinkMoveVerdicts` answers every index ok. The polite region carries the
outcome of each move.

**Session scope.** Conditions and carried values are evaluated after the form has closed, so the editors build their context from the slot (`lib/codemirror`, `buildExpressionEditorContext`, through `useExpressionEditorContext` with their actual form, link UUID and typed datum identity), whose profile is the session scope. The slot profile supplies the readable case data and withholds form answers after submission; parser, linter and commit gate use the same canonical checker. **AST in the canvas, choice in the
rail**: the detail owns the condition and the carried values (all-or-nothing,
one row per required datum, hinted "Give the case id the destination should
open"); the rail owns the destination (`LinkTargetPicker`, **Start this form again**
first, then every menu and form, each offered with the target planner's
verdict: a submenu CommCare HQ does not offer from this form's menu is listed
disabled with "CommCare HQ can't link to this submenu from here. You can choose
<parent> or a form inside it.", and a target that is gone says so; link
cycles are admitted, so nothing is disabled for leading back), the kind, and
removal (confirmed inline, naming what happens to the Otherwise). A form the
planner admits but the link could not open with a case this form creates is
disabled before **Add link** or the retarget with
`FORM_LINK_NEEDS_NEW_CASE_DATUM`'s builder sentence, which names what keeps
the menu ordinary (`useFormLinks().newCaseRefusal`, which reviews the exact
add or retarget batch through the inline flavor's gate; the picker's
`refusalOf`). Every other place the finding arises (a condition or carried
value saved on the canvas, a setting whose change blocks the advanced menu)
shows it through the inline or announcing flavor its edit already uses.

## Predicate / expression card editor (shared)

Cross-workspace authoring surface for record expressions (the `Expression` union in record slots); lives under `shared/` so workspaces don't import each other's chrome.

- **References are UUID identity, everywhere.** The shared editor reads and
  writes the canonical domain AST directly: form answers carry `field.uuid`,
  prior operations carry `opUuid`, Search answers carry `searchInputUuid`,
  custom worker information carries `userPropertyUuid`, and Project-data leaves
  carry table and column UUIDs. Labels, field paths, operation ids, Search names,
  lookup tags, and column wire names are display projections resolved from the
  current catalogs. A missing UUID stays an explicit unavailable reference; it
  never falls back to mutable text that could retarget it.
- **Valid by construction.** Every picker offers ONLY choices that keep the AST type-correct — a verb the current subject can't take, or a value type/source/kind the slot won't accept, is DISABLED with a reason (never dimmed-but-clickable), and a subject change that tightens a dependent slot reseeds it atomically in the SAME onChange (carrying the typed content where the new type can hold it — `cards/reseed.ts`).
- **Every expression editor receives its actual owning slot context.** `useExpressionSlotContext` resolves the live `BlueprintDoc`, typed `ExpressionSlotRef`, and held lookup snapshot through `slotContext`. Columns, Search inputs, operations, writes, and links are addressed by their stable member identities. A missing owner or member is unavailable; an optional expression absent from an existing owner still has a context. Staged edits supply the complete candidate owner, preserving its siblings. The shared editors require that context, and `editorExpressionContext` only returns it; presentation catalogs never reconstruct a checker context. Form-answer, worker, and earlier-create menus still receive their display catalogs, but the actual profile decides admission. The menus' axes (`caseDataScope`, `evaluationTarget`, `ownerValues`, `actingUser`, `patternMatching`, `tableScope`) are read from that same context by `shared/editorAxes.ts::editorAxesOf` (`editorAxesForSlot(doc, slot, …)` for a document slot), inside `PredicateEditProvider` and in every seed a surface builds; a nested node and a workbench focused on one read them from the context AT ITS PATH (`WithExpressionContext`, the workbench's focused context), the one its edit verdict uses, so a data-table lookup's condition offers that table's columns; no surface writes an axis by hand, so the editor's offer set is the gate's accept set by construction. `shared/__tests__/editorProfileParity.test.ts` holds, for every record slot, that the editor's context is the deep validator's and that each axis offers exactly what that context admits. `cards/reseed.ts` and event handlers use the same context as the mounted editor. `__tests__/operationScopeFailsClosed.test.ts` exercises real filter and operation slots.
- A Search calculation can keep a saved alternative. Check the proposed
  Results slot before copying a formula. If the copy cannot run, offer a
  checked case-name formula with an explanation. Removing the calculation
  must restore the alternative and leave the Search slot empty. Check both
  before offering removal. CommCare's roster test also succeeds
  for a local case, so the editor never promises a separate local value.
  When forms read Search, an ordinary calculation can also read prompts.
  A sort or tile can put an inline formula there. The ordinary slot uses
  `searchInputDecls`, while the Results slot can also read submitted answers
  used only to match related records.
- A calculated column can display a different scalar type for each result.
  `outputSlotConstraint` marks the column's result in the editor and in
  `ruleNavigation`. The values returned by `if`, `switch` and `coalesce`
  inherit it. So do the parts of a displayed `concat` and the value printed
  by `string`. A saved comparison there opens its condition card. Changing
  a displayed `coalesce` to `concat` can keep comparisons in its parts.
  Column arithmetic, negation and numeric function arguments can convert
  their operands. Start a new literal there at zero and keep an existing
  operand's value and type. Whole-number division still needs integers.
  Guards, comparison operands and independent order calculations keep their
  own constraints. The whole expression still has to pass the slot's gate.
  A translated field ordered by distance needs a direct location path when
  shown. A field sent only for ordering still compares its raw calculation.
  Use the physical field from the list plan for both editing orders, including
  a tile with a Search Only field, and when restoring a display.
  Returning to a literal through its source or value type menu checks the
  saved draft against the current formula. If a changed condition makes the
  draft unusable, the editor starts with the value offered by the menu.
- **A lookup filter owns one table-row scope.** Its context offers columns from
  that exact table, literals, worker information, and eligible earlier form
  answers. It omits case properties, Search answers, later questions, and
  answers in child or sibling repeats. The `table-column` card renders the
  current table/column names but stores their UUIDs; changing an export name or
  label never retargets the expression.
- **The slot profile owns runtime admission.** `expressionEditVerdict` combines `checkExpression` with the compiler-owned CSQL, calculated-column, and on-device date restrictions using `ExpressionContext.profile.targets`. An advanced Search predicate, an ordinary device filter, and a search-enabled case-list filter therefore retain their distinct capabilities. Menus and nested edits validate the complete proposed containing expression, so a locally valid operand cannot introduce a whole-rule failure. Which runtimes evaluate a rule is a fact of the slot's profile (`lib/domain/expression/profiles.ts`, its targets); `evaluationTarget` is that fact in the menus' vocabulary, read through `editorAxes.ts`, so no surface chooses or forgets it and it cannot alter the checker or runtime verdict. Pattern matching (read for a record rule, which the cards author) and `here()` likewise read the slot's admission cells (`lib/domain/expression/vocabulary/cells.ts::patternCell`, `hereCell`). There is no fallback profile for a missing carrier.
- **Raw XPath function names have one valid-by-construction authoring contract.** The text editor admits only JavaRosa-native functions, path initializers in their required path-root position, and extensions with a proven production lowering, and every admitted call shape must execute faithfully in Preview. Familiar XPath names are not evidence: Core does not implement `last()`, `substring()`, or XForm `here()`. `normalize-space()` remains friendly authoring vocabulary because Preview implements its semantics and the wire boundary lowers it structurally to native `replace()` calls. Reaching an unsupported evaluation from a persisted document is an internal invariant failure; containment keeps the Builder usable but never turns that state into a normal compatibility boundary.
- **Nested contexts follow the canonical expression traversal.** `expressionContextAtPath` gives each card the same lexical row and form scope the checker uses while preserving the owning slot, targets, and entry supplies. Relation destinations use the strict domain resolver: ambiguous walks and contradictory hints have no invented row. `caseDataScope`, `currentCaseType`, and table catalogs describe the menu vocabulary; they do not authorize reads. Global unchosen seeds remain truth-neutral through `globalPlaceholderHolds` and `wrapSiblingDefault`, with Preview truth checks in `globalSeedNeutrality.test.ts`. Scalar constraints resolve through `scalarDataType(typeOf(value, context)?.data)` and the inverse rules in `lib/domain/expression/slotConstraints.ts`. Seeds and dependent values change atomically, and nonempty slots retain incomplete text locally. The complete commit gate still owns cross-carrier document invariants; `caseOperationValidByConstruction.test.ts` checks the actual operation facets against it.
- **Lookup-row scope is a separate required contract.**
  A data-table row's slot reads `caseDataScope: "table-row"` with one
  `tableScope` (both from `editorAxes.ts`: the row's table, named by the rows-free
  Project-data catalog), and the earlier-form-answer catalog admitted for the
  active select. It makes only columns from the source table authorable and
  withholds case properties, relations, Search answers, later form answers, and
  answers from child or sibling repeats. Root answers and answers in the current
  or an enclosing repeat are admitted only when they precede the select in
  effective `(order, uuid)` DFS. `OptionsSourceEditor` derives that catalog from
  the same field walk the lookup validator uses, so the picker cannot offer a
  filter the commit gate refuses. A lookup-source draft must contain its real
  saved-value and display column identities before its row-rule editor mounts;
  choosing a table alone never creates placeholder column identities.
- **Conditions are readable clauses**: subject and verb share a compact first row; the value gets a full-width second row so editing never collapses into a strip of technical controls. A property remains the quiet common-case subject, but the subject is the full value vocabulary — search answers, session/user information, relationship reads, and calculated expressions are all editable in place through `ExpressionPicker`, never reduced to replacement badges. Nothing titles a row with its AST node name. ONE verb menu holds every behavior plus a Structure group. Changing a verb carries the subject (and value where the target holds one) — **changing how you compare never loses what you compare**. Replacing a condition that cannot retain its authored operands or text pattern asks for confirmation before committing. Wrapping shapes (groups, not, when-field-filled) wrap the current condition rather than replacing it; only the always-true/false sentinels rebuild from defaults. **Always match** and **Never match** remain progressively authorable under that existing menu's **Special conditions** section; primary **Add condition** stays focused on common seeds and never duplicates those whole-condition replacements. Container kinds keep titled cards — a box's identity isn't expressible inline.
- Values are unboxed: their source menu uses friendly choices such as **A value**, **A property** (for a condition subject), **Another property** (for an object value), **Worker information** (a UUID catalog), **Other user field** (an explicit raw name), **Case type** (the record's own type, compared with a type picked by `CaseTypeValuePicker`), **The case chosen in {menu}** (the case an earlier menu of the entry chose, itself or one of its properties, offered only where the slot runs after that choice), and **Calculated** rather than exposing AST vocabulary such as “Term” or “Typed Value”, so one menu answers “where does this value come from?”. Opposite a static-select answer the value is **A choice of this question**: the picker lists its choices by label and stores a `choice`, so editing that choice's value keeps the comparison connected. A comparison, an "Is any of" list and a "Choose by matching" row each pick from the question's choices (`shared/choiceValueModel.ts`, `primitives/ChoiceValuePicker.tsx`), and moving the comparison to another question carries the value: a written value naming one of its choices becomes that choice, and a choice of a question no longer compared becomes its current value. The two user sources never infer or convert into one another. Absence checks disable only a literal placed directly at the subject root; literal inputs nested inside a calculation remain available because the checker permits them.
- Related-case conditions resolve choice options and literal input types from the saved relation destination. Originating properties with the same name never supply the connected case's metadata; an unresolved destination never falls back to the originating case.
- Relationship paths are catalog-driven and lossless. Every step resolves through the type's declared relation catalog (`declaredCaseRelations`, `forwardCaseTypes` in `shared/relationPathModel.ts`): a `parent` step reaches the declared parent destinations (one proves the step; several ask for a choice), not only `parent_type`; child destinations use direct children, while any-direction destinations use the union of the declared destinations and direct children. Optional case-type hints stay out of the common path when one destination is provable. A custom saved index reaches the destinations its name declares and picks the destination automatically when exactly one is declared; only an index no type declares falls back to every case type (a historical link no current form writes) and then needs an explicit destination. On a graph leaf, choosing a direction opens one atomic connection-name + case-type step so the editor never commits a half-configured relation. Switching a saved custom connection between child-only and either-direction preserves its explicit destination and connection name, including at a graph leaf. Saved missing or stale hints remain readable with a focused recovery choice. Count and related-case filters preserve their entire authored condition when checking a proposed connection; an incompatible destination is disabled before mutation, and the author can explicitly remove or change the condition to choose it. Link names draft locally and commit on blur or Enter only after passing `isAdvancedCaseIndexIdentifier` (one namespace-free XML name readable by both worker XPath lexers), so ordinary typing can never hit the commit gate and snap back. Multi-step walks preserve every link name, and structural removal rebinds only position-dependent canonical-parent hints; custom destinations remain explicit and nested conditions are never rewritten.
- **Related cases** (`detail/moduleSettings/CaseRelationsSection.tsx`) lists a case type's declared links and adds or removes one at a time through `lib/doc/caseRelationEdit.ts`, the same helper `set_case_type_parent`'s `link` uses: a lone parent link with a kind sits in the default parent slot every `parent_type` reader sees, a second parent joins under `relations` beside it, and a removal that leaves one parent link moves it into the default slot.
- A column card's **From** menu (`case-list-config/columnSources.ts`) offers the case itself, each case its declared links reach, and **Choose another link** / **Follow another link**, which types a link name the column walks through (HQ's detail field word: a letter first, then letters, digits, `_` and `-`). Where the walk reaches no single declared type, **Use a property by name** under Information from names the reached case's property directly.
- Changing a column’s **From** keeps the property when every screen using
  the column can show it. Otherwise **Information from** offers the choices
  for the new source. Save the source and the property together when the
  author chooses one. Cancel leaves the original column in place.
- A Search field's requirement and check offer **Count answers or cases**.
  The Count card lists available Search fields by label and stores their
  identities. The source list checks the containing rule while open or
  focused for typeahead. It checks one eligible answer, one case type and
  the unfiltered case count separately. The chosen source passes the full
  check again before its filters change.
  A saved count or `contains` test inside a logical group opens
  the corresponding value editor at its own path. When removing a sibling
  leaves just a count, keep the condition as `count(...) > 0`. A bare
  number in a row or property filter selects a position. For a count of
  case values, `restoredPropertyCount` gives the card and rule navigation
  the same paths for case conditions before the saved position and value
  conditions on the resulting property. Editing a Search answer in either
  list keeps the source, position, property and every other condition.
  A numeric filter stays in the value editor when its source changes
  from a Search answer count to a device case count and back. Filters on
  restored cases and their properties accept a numeric position or a yes
  or no test. Text can be compared inside a condition. A fixed position
  starts with a number. Clearing it keeps the empty draft visible for
  correction and leaves the saved number unchanged. A fallback list checks
  each edit against the whole rule before staging a new row order. The
  last value can supply a blank that earlier values would skip. Where
  a position is required, a new numeric fallback starts at zero and a
  yes or no fallback starts with a copy of the preceding test.
- `PredicateWorkbench` takes a `rootLabel` naming what the whole rule is called on
  the owning surface (default `"Cases available"`). It is the root breadcrumb, the
  "Back to …" destination, and the screen-reader "Editing …" heading, so it must be
  a lower-case noun phrase — the workbench folds it into those sentences.
- **Cards dispatch on syntax within the one `Expression` AST.** The condition registry covers `ConditionArm` and `if` in a condition position (**Depends on a condition**, `ConditionChoiceCard`: "When [condition], use [condition], otherwise use [condition]", offered where the gate admits a runtime choice and wrapping the current condition as both branches so its meaning holds); the value registry covers `CardValueKind`. Form-only calls, instance expressions, and widened child shapes without a matching control stay visible as saved expressions and are preserved without coercion. Every kind a record profile admits has a card, so a saved tree renders and re-emits without loss, and every value shape mounts its real editor rather than a placeholder badge. `NegateCard` ("Negative of") and `HereCard` ("Where you are now") are offered where the profile admits them (`isAuthorableExpressionKind`: "Negative of" beside Math wherever a number may go, "Where you are now" only where `SlotProfile.here`, a calculated column), and `CaseListSearchTextCard` ("Case list search text") only where `SlotProfile.caseListSearchText` holds; `ValueListCard` (“A list of values”) edits its values as `ConcatCard` edits its parts. It is offered only in a slot CommCare's server search alone reads (`isAuthorableExpressionKind`, over `serverOnlySearchSlot`), and a choice the gate refuses there is disabled with its reason. A function is one `call` card, `FunctionCallCard` ("Function"): its menu lists, by family, exactly the stored calls the place offers (`functionCallModel.ts::functionMenu` over `lib/domain/expression/functionOffers.ts::offeredCalls`, which reads the admission cells; inside a row query the slot does not read itself, each function's seed is judged by the gate), each argument is a picker typed by the row's parameter type (`cond()`'s tests a condition editor), and arguments are added and removed within the row's arity (`functionCallModel.ts`, held to the cells and the gate by `__tests__/functionCallModel.test.ts`, `validByConstruction.test.ts` and `editorProfileParity.test.ts`). The kind menu offers it where the place offers a function. The source row position keeps `ChoicePositionCard` inside it. A form-logic arm no record profile admits (`cases`, `project`, `itext`, …) never reaches a card, because the card editor mounts only on record slots. A text match's subject is calculated (`ExpressionPicker`) where no CommCare server search evaluates the slot and a property elsewhere (`matchSubjectModel.ts`), and a pattern or a date style may be **Calculated** where the slot's verdict admits it (`patternSourceModel.ts`; a date style never in a slot with a Postgres target). Held reads no step authors (casedb, table-row and location queries in a search's runtime values) render as a kept, non-editable value; the one keyed casedb read of the chosen case's property edits in the value's own source menu. **Date closed** is listed beside a case's properties only where no device evaluates the slot (`searchOnlyPropertyChoices`). A guard must precede any control that expects a narrower child shape.
- `shared/sessionContextPresentation.ts` preserves all seven session fields with their exact identities and labels. New choices offer all seven session fields, `drift` as Device clock offset, `window_width` as Window width (only where its slot profile admits it) and `applanguage` as App language; the card never substitutes another field. Each choice asks the slot's rule admission, so one the app's platforms refuse is disabled with the platform's picker line. An App language read compared with a value offers the app's languages by name (`cards/AppLanguageValuePicker.tsx`, beside `CaseTypeValuePicker`) and stores each one's wire code, the value the session holds. Saved built-in and custom worker-information reads with source `worker-record` also remain named and read-only. The session-data picker preserves their source, and custom labels resolve by property UUID.
- A Details tab's child case types (Open child cases, and the child cases a records tab asks a Search for) are only those a form of a menu of the list's case type adds (`lib/doc/commitVerdicts.ts::detailTabChildTypeChoices`, over `lib/commcare/hqOfferedChildTypes.ts`): the ones the gate admits (`CASE_DETAIL_TAB_ROWS_INVALID`, reason `child-type-not-added`) and CommCare HQ's Case Detail page keeps. With none, Open child cases is disabled with a line that says why.
- A mapping row saved before rows carried identities keys its label (and an image row's description) by its saved value (`caseMappingRows.ts::caseMappingTextUnit`). The column card's commit (`CaseListConfigWorkspace::replaceColumn`) moves each language's entry to the row's new unit when an edit in place gives the row an identity (turning it into a condition, `mappingRowComparison.ts`) or a new value (`lib/doc/caseListColumnMutations.ts::mappingRowTranslationCarry`: clears before the column's update, writes after it), so the author keeps the row's translations, and each view's own wording of the row (its generated override, in the original language too) moves with it. Words whose source no longer matches the new unit's (the edit changed the row's text too, or they were already out of date) move as the out-of-date draft they are, written against the new unit's source (`restoreAgainst`), so the move never makes target admission refuse the edit; the carry is planned over the column's update as the worker-language lens shapes it, and a language whose words the edit itself writes under the new unit keeps those. The SA/MCP `updateCaseListColumn` runs the same carry. The edit works under any worker language: the Builder's language projection pairs the rows the same way (`mappingRowUnitMoves`), reads a moved row's words against its old unit, and writes a label changed under that language to the unit the row moves to.
- AST and mapping rows have no persisted UI uuid. Editable value-object lists MUST use the per-mounted `useStableListIdentity` sidecar and stage the exact local operation before dispatch: `replace` preserves keys, `splice` mints/drops only the named occurrences, and `move` permutes the same keys. The sidecar computes speculative render frames and adopts a staged vector only when that frame commits; abandoned renders cannot consume a newer intent. The next cloned document snapshot adopts that staged vector; external snapshots reconcile exact references and canonical structural occurrences conservatively. React rows and DnD payloads consume the SAME per-occurrence keys, while each DnD container uses a per-mount `useId()`. Active scalar editors key only by stable authored path. This keeps focus, drafts, open pickers, and staged media through planner/reducer `structuredClone` boundaries without putting UI identity in the Blueprint or emitted wire.
- `CheckError.code + path` is the builder's diagnostic contract. The checker may retain detailed developer prose in `message` for validators, logs, agents, and tests, but visible editor feedback maps stable codes and paths to person-facing actions and never renders or parses raw checker messages.
- The validity plumbing (`useValidityPropagator` + its WeakMap per-row shadow, the inline `InlineError`, `configValidity.ts`) is a DISPLAY BACKSTOP, not the authoring guide: new edits cannot reach an invalid state, so it renders malformed imported or corrupt persisted ASTs for repair — the disable gates exempt the node's CURRENT verb/kind/source/shape so a broken value still shows. `OptionalSlotCard`'s slot-presence short-circuit is load-bearing: an undefined slot reports valid regardless of stale inner shadows.
- `setOptionalSlot` drops cleared keys by destructuring — the doc store applies module patches via `Object.assign`, which would persist `key: undefined` as a real own property and break `key in config` checks.

## Preview data binding

Server-only I/O (`caseDataBindingHelpers`, `import "server-only"`) is split from the client-safe surface (`caseDataBindingClient`) because `@google-cloud/cloud-sql-connector` would otherwise leak into the client bundle. Client code imports values only through the client module; vitest aliases `server-only` to its shipped shim because vitest ignores the `react-server` export condition.

Running case-list cells and Quick Filter share `lib/preview/columnDisplay.ts::projectColumnDisplay` as their semantic-text boundary. The projection receives the effective property catalog, resolved calculated temporal types, and one shared `today`; the renderer, row action name, and filter all consume its `text` instead of independently coercing storage values. This keeps option labels, formatted dates/intervals, image labels, localized calculated values, and `Yes` / `No` answers searchable exactly as shown. JSONB multi-select arrays never surface as debug JSON, and malformed/structured values use a keyboard- and touch-accessible disclosure rather than a hover-only explanation.

## Deep links

App setup's Deep links section owns destination selection and entry-point
settings. A destination's settings can add its entry point atomically and open
that UUID-selected detail. Link IDs are explicit, stable external names; name
changes preserve them, and the editor explains that changing the ID or required
case selections may break distributed links. Draft ID edits retain text on
refusal and refuse a stale shared baseline.
Entry-point authoring reads the same `builderWriteAdmission` as commit. While
Project lookup definitions load or fail, its add, ID, display-condition, and
remove controls are disabled and the workspace explains the wait or offers the
catalog retry. Destination shortcuts retain navigation but disable their add
branch until admission is ready. Local drafts stay mounted through that wait.

Test in Preview selects actual Project cases through `EntryPointPreviewLaunch`.
Publishing's per-target Deep links panel instead accepts external HQ case IDs,
in order. The two case sources are never substituted. Generate HQ link performs
a fresh released-build check before exposing a copyable URL; it is a write-capable
operation and is unavailable to viewers. Its result and check failure are cleared on document,
selected destination, deployment, or access changes. The copy states the observed
check time, because HQ chooses the build each recipient opens.

A CommCare mobile app file is made for one project space the app is published
to. The dialog lists those spaces as a radio group (`onDownloadCcz` takes
`{ server, domain }`), each with whether a CCZ can be made there
(`DownloadTargetOption.unavailable`, the standing the download itself reads,
`lib/deployment/downloadTarget.ts::readCczStanding`): a space whose app in
CommCare HQ sends phones elsewhere is a row that cannot be chosen, with its
reason (`runtimeTarget.ts::cczUnavailableLine`). The only space a CCZ can be
made for is preselected, several leave the button off until one is chosen, a
space with none is never picked, and where no listed space can have one, or
there is none, the dialog says why and offers Close (with none, also Publish to
CommCare HQ). A CCZ download that fails returns to the destination step and
reads the list again, so a space whose facts changed since shows its reason.
The pick, the rows and whether there is anything to choose are the pure
`cczTargetsModel.ts`. The CommCare HQ app file is always a ZIP (Download
ZIP), and its outcome shows the steps of the guide the ZIP holds; its optional
server select only scopes attachment links.


Worker credentials live together in `provisioningOutcomes`, keyed by server and
project space. The per-target fold retains every distinct unconfirmed password
for a persona/username; repeated uncertain creates cannot disprove earlier ones.
Only a confirmed create for that exact account clears its old candidates, and
explicit dismissal removes one candidate on one target. Hooks select that target
before rendering. Account adoption proves existence, not a candidate password;
`workerCredentialRows` shares the complete rows and uncertainty labels with the
clipboard. Nothing persists these values; reset/page teardown clears them.

### Inspector prose and draft outcomes

`RefLabelInput` consumers return their actual commit outcome. A refusal keeps
the local prose and focus; the consumer renders exactly one inline reason.
`TextEditor`, validation messages and inline option labels all follow this
contract. An absent optional slot remains a no-op in the document history.
Options-source changes are staged until confirmation. A saved table that
leaves the current catalog stays represented as a disabled selector entry;
select reconciliation cannot silently stage inline choices in its place.

Optional field-editor activation belongs to the currently selected field and
section. Leaving that scope forgets it; a blank new hint canceled with Escape
closes without writing. The Required add action commits `true`, and a condition
is introduced only through its explicit condition action.

Both label editors use `lib/tiptap/markdownExtensions.ts`. They display an
embedded picture directly and show an external picture's description in the
editor, retaining its address in the document and clipboard. HTML typed as
wording stays literal when the surrounding label is edited.

Rich-text tables use `lib/tiptap/markdownTable.ts` in the real extension set.
Every cell serializes its inline content, including image-only and reference-only
cells; `textContent` cannot decide whether a cell has authored content. Complex
spanned or multi-block tables retain their HTML representation. Native tests
verify the editor saves and reopens image-only table cells.

Search field property metadata follows the complete authored relation through the domain graph resolver; unresolved or ambiguous walks never borrow the origin property. Column display drafts are local to the open inspector; returning to one merges current common slots and rechecks source/type validity plus effective Search compatibility before reuse.

Connect dialog drafts are owned by `detail/appSettings/connectDraft.ts`; XPath draft round trips use the real document text/identity bridge. Whole-hour validation rejects values outside the persistable safe-integer range before finalization.

Project data date-time drafts preserve malformed retained text for review, and finalization refuses an extra date/time separator rather than dropping its suffix.

Filter summaries preserve parentheses around nested logical groups. Quick Filter
consumes the same visible cell text as the renderer, including raw invalid-address
fallbacks and empty whitespace-only links. Data review replacement drafts refuse
numbers that overflow finite JSON numbers before offering a replacement action.

The Builder's reduced-motion preference uses a live `matchMedia` subscription.
Changing the device setting while a content-frame glide is active settles that
frame immediately; the installed Motion hook only snapshots the initial setting.
App-tree chevrons and delete triggers are independent buttons, so they let Escape
reach their containing modal drawer. They do not swallow all keyboard events.

XPath refusal notices preserve the active editor's keyboard focus and selection.
Their informational popup opts out of both initial and return focus; a native
blur-event check covers the entire refusal and recovery interaction, including
brief transfers that an eventual focused assertion would miss.


A stopped pre-app design accepts a new chat message after reload. That new
logical turn continues saved design work. `Resume build` is reserved for a
materialized accepted build and resubmits its frozen transcript; the app editor
stays locked until construction finishes.

### Explicit prose references

`ProseReferencePicker` is shared by inspector prose and the canvas editor's
label/hint toolbar. Insert reference, selected-hashtag conversion, and selected
atom replacement all use the live form-scoped provider. A picker holds the
original ProseMirror selection; a changed document refuses that stale range.
Choices re-resolve the selected identity, never its old spelling. Typed/pasted
hashtags stay literal, including unknown names. Convert to text projects the
current spelling; Backspace/Delete use ordinary undoable atom deletion.

The picker is part of the editor's draft/focus context. Opening it cannot save
or reset the draft, and Escape dismisses suggestions or the picker before it
cancels wording. Suggestion keymaps precede editor commit shortcuts, which precede
StarterKit's block splitting. Both menus show names plus full paths and empty
results. The suggestion list keeps focus in the editor; the explicit picker
moves it into a search input and returns it on dismissal.

Menu and form settings expose a localized badge or a calculated badge.
The calculation editor takes the item's navigation slot. It offers a count
of restored case rows or a Project table. A worker-property read identifies
whether its source is sign-in information or the worker's saved record.

A menu’s individual grid choice remains editable under a global list or grid
policy. The control says which layout workers currently see and where its
saved choice can take effect. The post-selection form menus use the same
worker command images and sounds as ordinary form menus.

A form with several entries keeps its questions and case changes on one original form. Opening a shared entry in Edit exposes its own name, translations, menu appearance, submit button, destination and opening choices. The two links lead to its original form’s questions and writes. In Preview the same entry runs the original questions on its own ordered selections. The form tree lists the question nodes only under their original form.

The Worker wording section on an app, menu, form, search input or case column
edits that control's individual outputs in the selected language through the
same translation mutations as Languages. Use default wording clears the
override. Viewers can read these words and switch their language lens.

### Display in the question inspector

`editor/fields/ChoiceLayoutEditor.tsx` edits the widget and its applicable parameters. `QuestionDisplayEditor.tsx` renders the remaining choices declared for the selected kind by the domain display registry. Counts are edited as decimal digits. Channel and returned field are independent inputs. Each save and clear goes through the same document gate as a chat or remote edit. A rejected edit leaves the preceding display in place.
A menu’s **Search results name** is in Search’s More settings and stays editable in Module settings when Search is off. When a form reads two menus’ searches, its expression picker labels the answers by their supplier menus.
