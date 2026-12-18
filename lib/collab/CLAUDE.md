# lib/collab — the client reconciler + real-time transport wiring

The browser side of multiplayer editing: one session-scoped **reconciler** that owns confirmed-vs-displayed blueprint state, and the **provider** that gives it a single `EventSource` onto the durable stream. The server side (the guarded writer, the `/stream` relay) lives in `lib/db` + `app/api/apps/[id]/stream`.

## The invariant (the whole design in one line)

```
displayed === fold(confirmedDoc, [...sentPending, ...humanUncommitted()])
```

`displayed` is the doc the store holds (what the user sees + edits). `confirmedDoc` is the last server-confirmed blueprint at `baseSeq`. `sentPending` is every batch this tab PUT whose own echo hasn't returned. `humanUncommitted` is the ordered queue of original admitted human batches not yet PUT. `localBase()` is `fold(confirmedDoc, sentPending)`.

**`confirmedDoc` advances ONLY via inbound `mutation` frames** — never on a PUT
200 (advisory; it just records the assigned `seq` on the sent batch so a later
reload can drop it). The client frame admits exactly
`autosave | mcp | chat | publish-placement`; a `publish-placement` frame is
always remote, so it folds like a peer's change, keeps undo, and sets its holds
into the recorded holds; `blueprint-migration`, `hq-changes`, `fold-baseline`, and `project-move` are durable
server-side change kinds that force reauthorization and a whole-app reload.
The `reload` frame (`reloadFrame.ts`) carries its `reason`; where the suffix
that forced it holds an `hq-changes` row (a bring-in of changes made in
CommCare HQ), it also carries that row's `batchId` and `actorId`. The provider
names the member from the presence roster it holds when the frame arrives
(the reload's Project reset clears it) and, once the reload lands, shows
`hqChangesBroughtInToast`'s notice in that scope, which falls back to
"Someone in this Project"; the tab whose own
request sent the batch registered its id first
(`registerOwnHqChangesBatch`) and shows no toast. Its reload closes that
tab's dialogs like any other, so the panel holds its answer in the session
(`hqChangesBroughtIn`), and the surface that asked opens on it again once
the reload lands (`components/builder/CLAUDE.md`, Publishing). A frame that
does not parse still reloads and says nothing.
The stream route reads an app's greatest fold baseline above a subscriber's
cursor before it parses any suffix row, and answers `reload` without parsing a
row behind it, so a cursor below a horizon never meets a row of an earlier
dialect.
A batch leaves `sentPending` only when its OWN echo frame returns. A solo editor
receives its own batches back as echoes and reconciles exactly like a
collaborator.

The reconciler exposes its confirmed revision through `canonicalRevision` and
`subscribeCanonicalRevision`. Pending chat work uses that read-only signal to
refresh stale-work status after a saved change. Local edits and repeated frames
never invalidate it; subscription cleanup belongs to the mounted consumer.

## Echo vs remote — the classification that keeps two tabs honest

A frame is a self-**echo** when `batchId ∈ awaitingEcho`, OR when `kind === "chat" && actorId === selfUserId && runId != null && runId === selfActiveRunId` (a chat frame from this tab's active run). A `runId`-less frame carrying the same user's `actorId` — a peer TAB's autosave — is **remote**, because one user's two tabs share a single `actorId`; an `actorId`-only match would make one tab's autosave look like a self-echo of the other. The `kind === "chat"` gate is load-bearing too: MCP's `deriveRunId` CONTINUES the app's stored `run_id` in a sliding window, so a same-user MCP edit made after a chat run carries that run's id — its mutations were never applied to this tab's store, so an echo classification would skip the apply entirely. `ChatContainer` additionally clears `selfActiveRunId` at run end (stream close) — every run batch is registered by then, so `batchId` matching covers its late echoes. An echo advances `confirmedDoc` + drops the batch; a remote frame advances `confirmedDoc` and re-folds `sentPending`. Neither touches the undo history: an entry is a command batch whose placements are ANCHORS, so a peer's change cannot move where an undo lands and there is nothing to rebase.

## Reload reconciliation (gap / server-only app change / a PUT 409)

Defer until no PUT is in flight (never GET mid-PUT), GET the fresh blueprint at seq `M`, then drop from `sentPending`/`awaitingEcho` **(a)** every batch with `ackedSeq <= M` (already folded into the fresh doc) and **(b)** an authoritatively rejected human batch plus every later unacknowledged human segment as one causal suffix. Every successor was authored over its predecessor; replaying it after that predecessor failed would reinterpret the user's work. Still-queued commands and local history drop at the same rejection boundary, chat/authoritative segments survive, no successor PUT is sent, and the user is told to redo the discarded edits. Re-fold the remaining segments + queued admitted batches onto the reloaded doc, clear undo, resubscribe at `M`. The read snapshot (`appReadSnapshot.ts`, the GET's contract and the builder page's `initialAccess`) carries `recordedHolds`, the hold each held target's latest recording wrote, read in the snapshot's transaction; the reconciler keeps it beside `confirmedDoc`, and on every reload replaces what it knew of each target the reloaded document holds with what the reload read while keeping what it knew of every other target (a publish or a migration records only the targets its document holds, so a change removed earlier in the session keeps its recording for a replayed edit that re-creates it), and hands it to the store for undo and redo through `setRecordedPlacementHolds`, so a history step restores a hold only to what that record says. Reseeding is a **suppressed `commitDoc` inside a `beginRemoteApply` bracket, never `store.load()`** — a reload can land while the agent bracket is open (mid-chat-run), and `load()` asserts inside an open bracket.

### Recovery-path invariants (the reload/retry/dispose machine — don't regress these)

The recovery path must survive a failing reload GET, a failing blocking PUT, unmount, and concurrency. Six rules hold it together (each has a `__tests__/reconciler.test.ts` "recovery-path hardening" test that fails without it):

- **The send pipeline is SINGLE-FLIGHT and IN-ORDER (`pumpSend`).** Every original admitted human batch becomes its own sent segment and batch id; no dispatch flattening crosses a batch-exclusive command. Stacked segments are dependent by construction, so two un-acked batches must never race over the wire. The pump sends only the FIRST un-acked, un-echoed batch; an ACKED head (committed — only its echo pending) releases the pipeline; a 409-rejected head and its causal human suffix are the reload's to drop, and a 413-stuck head blocks it.
- **A pending/in-flight reload is the pipeline's BARRIER.** `pumpSend` holds while `reloadPending || reloadInFlight` — a PUT launched mid-reload would race the very reconciliation the reload performs. The reload drops the rejected/acked batches, re-folds the survivors, and its completion pumps the pipeline back into motion. One recovery tick drives both: pump (held behind the barrier), then the stranded-reload attempt; a quiet tab (a gap frame, no local edit) recovers on the tick's reload alone.
- **Every LIVE PUT resolution keeps the recovery machine running.** A reload deferred behind an in-flight PUT runs the instant no PUT is in flight — however the blocking PUT resolved (200/409/network/notFound/**413**), not only on a 200; only the two FREEZES (reauth, permanent) stop the machine. A 413 marks its batch `tooLarge` (never re-sent; the pipeline holds behind it; `dispatchHumanBatch` mints nothing more and re-surfaces the `tooLarge` signal) but must NOT cancel the shared retry timer or skip `maybeRunDeferredReload` — stranding `reloadPending` would swallow every subsequent peer frame.
- **`dispose()` sets `disposed` FIRST** (an in-flight reload/PUT promise resolving after it is a no-op — `inert()` guards `resubscribe`/`commitDoc`/reschedule) — but the PROVIDER never calls it: its mount effect's cleanup `suspend`s the runtime instead (close the stream, cancel timers, gate `openStream`/`scheduleRetry` behind an `active` flag), because the runtime is built once in a ref and React StrictMode's dev-only setup→cleanup→setup replay re-runs `start` on the SAME runtime — a one-way dispose left every dev session with a reconciler that ignored frames and discarded PUT outcomes. The `active` gate gives unmount the same leak-safety dispose gave (no post-unmount `EventSource`, no orphan timer), re-armably.
- **Exactly one reload at a time (`reloadInFlight` coalesces).** A gap/409/retention trigger arriving during an awaited reload GET re-arms `reloadPending` instead of starting a second concurrent reload (which would double-resubscribe and clear `rejectedBatchId` out from under the first, weakening the 409-loop break). The follow-up runs once the current reload completes.
- **`baseSeq` is monotonic; no committed frame is silently discarded.** A frame arriving while `reloadInFlight`/`reloadPending` re-arms `reloadPending` and is NOT applied — applying it would advance `baseSeq` only for the reload's `M` to regress it backward and drop the frame's change. The authoritative reload sets `baseSeq = M`; anything past `M` re-trips the gap check on the resubscribe and a follow-up reload folds it in. Both `runReload` and `onDataDone` carry a `M < baseSeq` monotonic guard, so the `onDataDone`↔reload race (a `data-done` reseeding forward while an older reload GET is in flight) never regresses `baseSeq` from either side.

### Every `sentPending` mutation re-folds `displayed` (the structural discipline)

The invariant `displayed === fold(confirmedDoc, [...sentPending, ...humanUncommitted()])` means ANY structural change to `sentPending` must re-fold `displayed`, or the display keeps a stale value the next autosave re-PUTs. `withRefold(change)` captures the ordered uncommitted batch queue, runs the drop, then re-folds every retained segment onto the store. Equality short-circuiting compares canonical documents directly and never asks semantic diff to manufacture a command. If a peer advance makes an explicit queued rename inadmissible, no prefix reduces: the displayed state and exact segment remain intact for authoritative rejection/reload.

The fold reuses the result of an admitted batch on its exact starting
document (`lib/doc/batchReplay.ts`). For an echo this requires the head
batch ID and equal stream commands. A changed base, missing result or
different frame takes the ordinary reducer path. The store records
`applyMany` and authored gate candidates before notifying subscribers.
A remote `commitDoc` carries only the frame that caused a refold, so it
cannot establish the result of applying that frame to the display. The
reconciler records the actual replay instead. Weak references let history
retain commands without retaining document versions.

If a peer invalidates a pending rename or changes the saved Register
setting a pending file edit expects, the fold leaves the whole displayed
edit and its queue in place. The peer's frame still advances the confirmed
document. The server decides the pending batch and a rejection reloads
the saved app. Showing only part of a grouped Undo could otherwise erase a
peer edit or suggest a different result from the one being saved.

A peer edit still goes through the confirmed document and the ordered
pending commands. The completed fold shares unchanged document parts and
equal members of identity records with the display. This keeps a locally
edited question and its form's answers when a peer edits another form.
An equal persisted document needs no store write. Reusing the entire
display also requires equal derived and session state.

### PUT outcome classification

The provider interprets both HTTP status and the server's semantic response tag.
The current writer protocol distinguishes access changes, rejected commands and
unusable wire data:

- **409 `commit_rejected`** rejects the human batch and its causal unacknowledged
  suffix. The reconciler retains authoritative/chat work and reloads. A 409 with
  `reason: "placement-recorded"` keeps the rejected human batches and the queued
  commands behind them and, after the reload, hands them to the builder through
  `onPlacementConflict` (the handler the builder layout registers with
  `registerPlacementConflictHandler`), which offers them again, re-planned, in
  `IdentityMoveDialog`. A reload that ends view-only or revoked drops them, and
  `useAutoSave` shows no toast for this cause, since the builder says what
  happened.
- **409 `app_changed` or untyped 409, 403, and 404** preserve the batch and pause
  writes while one authoritative GET resolves the current Project and role.
- **400 `mutation_wire_canonicality_invalid` with valid safe details, or
  `mutation_batch_id_collision`** freezes saving and reports the protocol failure.
  Unknown/malformed 400 responses retain work for retry.
- **413** holds the oversized batch and prevents further sends, while preserving
  it and allowing the shared recovery machine to finish a deferred reload.
- **401, other 4xx, 5xx, and network failures** retain work for retry.

**A 200 must carry a positive safe integer seq.** Missing, zero, negative,
fractional, unsafe, and nonnumeric cursors are transient failures. Accepting a
fabricated low cursor would retire a genuinely unsaved batch through the
false-network path below. A valid ACK records its cursor without advancing the
confirmed document; its echo or a later authoritative snapshot does that.

**A save cut off by the page's own departure is not an outage.** The PUT is
never cancelled (an in-app departure keeps the script alive and the save still
commits). Every status's body is read once, through the same transport path:
a transport failure is a request that failed before its headers, or a response
of any status whose body could not be read, never an empty body read as a typed
answer. The runtime marks the page as departing on `pagehide` and clears the
mark on a `pageshow` that restores it from the back/forward cache. A transport
failure judged while the page is departing is `interrupted`: the batch stays
unacknowledged, nothing is reported, and a restored page re-sends it under the
same batch id for the latch to answer. Any other transport failure is `network`,
on a mounted runtime or an unmounted one (an in-app exit whose save then fails
is reported). Its save status shows the failure at once, but its outage report
waits for proof that the page stayed: the next recovery tick of an active
runtime, or, without a tick (an inactive runtime, a cancelled tick), a delay a
departing document does not survive to run, with the departure mark read again
there. `pagehide` drops a held report, so a browser that cancels a document's
requests before `pagehide` reports nothing either. A genuine failure on a page
that stays is reported exactly once. A 200 whose body could not be read is
reported without the read error as the thrown value, so it groups under the
stable autosave network fingerprint whatever the browser calls that error; the
error's stack still travels in the report.

**False-network drop.** A `sendBatch` 200 whose `ackedSeq <= baseSeq` means the batch is ALREADY in `confirmedDoc` (a false-network re-send of a batch that actually committed — the idempotent PUT returns the original seq via the change log's `UNIQUE (app_id, batch_id)` latch, and that batch's echo frame was already dropped as stale by `onFrame`). Drop it there (via `withRefold`, so the display picks up `confirmedDoc`'s value for any slot the dropped batch held a stale local value for — else the next autosave re-PUTs the stale value and clobbers a peer's newer edit) — no future echo will drop it, so it would double-fold forever otherwise.

**409 retry storm.** The retry loop's re-send set EXCLUDES `rejectedBatchId` — a 409'd batch is awaiting the deferred reload that drops it, and re-sending it before then just re-409s in a storm.

### The collaborative undo gate verdicts the SAME delta the reconciler PUTs

`lib/routing/historyStep.ts::runHistoryStep` runs the commit verdict on the batch the store offers for the step (`historyStepBatch`), and `applyHistoryStep` publishes the candidate that verdict checked: the exact mutations the PUT will carry, because an undo goes through the ordinary write path and queues like any other edit. After a peer's committed change, applying an old step's inverse can leave the complete candidate invalid, so the gate refuses with the reason rather than letting the PUT 409 into a conflict reload. The hook first runs the shared `builderWriteAdmission` (a viewer, a lookup catalog still loading or failed), then supplies the builder's live Project lookup context (`useLookupCommitState`): the gate is absolute, so on a doc that carries a lookup-backed select an unavailable context would refuse every step, including one that never touched the lookup.

### Document and runtime lifetime

The runtime's `start`/`suspend` pair also owns a reload AbortController.
Suspension cancels both pending headers and an unfinished response body. Only
that controller's cancellation produces `interrupted`: it retains the reload
barrier and all local work without reporting a service outage. An unrelated
failure named `AbortError` still reports normally. Restart restores recovery,
and a stream opens only after any pending authorization snapshot has landed.

The provider calls the runtime's `pageHidden` on native `pagehide`, since a
full document navigation does not run React cleanup: it marks the departure and
suspends. A persisted `pageshow` calls `pageShown`, which clears the mark and
requests a fresh authorization snapshot before restarting. React's effect replay uses the same resumable pair.
The runtime's history, current-URL and review-navigation effects have an explicit
browser adapter; its protocol/state tests require no simulated DOM. Native
browser journeys own the actual lifecycle/history binding.

## Unsaved work and departure

`hasUnsavedChanges` reads the original human command queue plus human sent
segments without an ACK. A committed chat segment or ACKed human segment waiting
for its echo is already durable. Failed, frozen and oversized human segments
remain unsaved; a successful own echo also establishes durability.

The provider owns `guardBuilderDeparture` for its entire mounted lifetime. Native
reload/close use `beforeunload`; dirty same-tab links leave through that same
native path before Next can unmount the Builder. The cross-route navigation
wrapper consults the live guard, and cancellable same-document Back/Forward
traversals consult it before popstate through the Navigation API. Intra-app
History navigation keeps the runtime and never warns. Presence leaves on
`pagehide`, not on an attempted departure the person can cancel.

Autosave shows Saving for queued commands as well as PUTs, including the cooldown
and successors behind an ACKed batch. A sustained failure stays visible through
retry. Departure warnings do not flush requests or persist/replay a browser
outbox: they preserve the existing ordered, admitted batch protocol. Browsers
can suppress unload events (for example when a mobile process is killed); this
is a warning boundary, not crash recovery.

## Observability (two-channel rule)

A persistent 5xx / network PUT failure and a reload-GET failure route through the typed `onSaveError` dep → the provider's `reportClientError`, so an app-wide save-path outage is visible in Sentry and Cloud Logging. Reports use stable failure categories plus structured app/cursor/build context; parser failures retain only bounded issue codes and paths, never raw frames or snapshots. A malformed mutation report also carries the SSE `lastEventId`, and a rejected recovery snapshot links back to that trigger. The public Cloud relay accepts the legacy no-diagnostics shape and re-normalizes every report, so a stale pre-normalizer client cannot lose a bounded oversized stack during rollout. Expected 403/404/`app_changed` capability transitions are not errors: they preserve work and enter the authoritative GET. A Project-scope reset subscriber failure is reported and fails closed because a partially cleared tenant surface is unsafe to reveal.

The save-status observer is mutable reconciler state, registered by `useAutoSave`, rather than immutable ownership on the first epoch's batch. Registering a new observer retargets every pending human batch that already carries one, and a recovery-minted `humanUncommitted` batch inherits the current observer. This is load-bearing across viewer→editor recovery and Project-scope advances: `Saving` / `Saved` / ordinary errors plus the permanent/413 latches must publish in the current scope. `useCurrentProjectToast` is reserved for this owner and resolves the epoch at signal time, covering the synchronous window where a reload lowers its barrier and re-sends before React has run the new observer-registration effect; ordinary async actions keep `useProjectToast`'s captured-epoch stale-result rejection.

## Bootstrap (new build) + chat wiring

A brand-new build mounts the reconciler **dormant** (`appId` undefined): no stream and human PUTs disabled. The design build's `data-app-materialized` frame, the blank-app Server Action and the bring-in's create route return the same authoritative receipt (the last with one more key, `adoption`): identity, Project capability, the blueprint at the creation or retry cursor and its canonical digest. `parseAppMaterializationReceipt` admits it and `ChatContainer.installCreatedApp` installs it before activating the runtime. A malformed or cross-scope receipt opens no stream and preserves the local doc for reload recovery. At sequence 1 the holds in the receipt are the genesis baseline's own recordings. Installing them in the store lets the first Undo restore the original HQ placements. For an editor the initial import also carries all question identities as published, so moving an answer gets its confirmation even before the deployment stream arrives. A receipt for an app brought into another Project or returned at a later sequence on retry loads the app's page, which reads the saved recordings alongside the document. Placements after an edit can differ from the last recorded ones. The client never reconstructs a starter or navigates through the Next router to install its new app. During a chat run the `data-mutations` handler **registers each server-minted `batchId` (+ the run's `runId` + committed `seq`) into `sentPending`/`awaitingEcho` before `applyMany`**, so the batch's own echo is recognized and `useAutoSave` sees an empty `humanUncommitted` delta (no spurious re-PUT of the SA's own edit). `data-done` reseeds `confirmedDoc`/`baseSeq` via `onDataDone` (same suppressed reseed a reload runs); `data-run-id` sets `selfActiveRunId` before any frame can arrive.

## Files

- **`reconciler.ts`** — `createReconciler(docStore, init, deps)`. A **headless state machine**: every side effect (the PUT, the reload GET, the retry scheduler, the stream resubscribe) is an injected `ReconcilerDeps`, so the echo/remote/gap/reload/409/two-tab/bootstrap/data-done paths are driven synchronously in `__tests__/reconciler.test.ts` with no network, no timers, no React. A network/5xx PUT failure keeps the exact batch in `sentPending` and re-sends it via a **dedicated retry loop**, idempotent through the change log's `UNIQUE (app_id, batch_id)` latch. `watchNextHumanBatch(expected)` registers immediately before the local command and binds only the next exact deeply-equal admitted segment after the queue prefix captured at registration, so an already-queued predecessor cannot steal the watch. PUT success resolves `{ kind: "saved", batchId, seq }`; retry keeps the same watch pending; authoritative rejection resolves that segment and its causal unacknowledged suffix as conflict; access change, permanent failure, oversize, explicit cancellation, and disposal each have a final typed outcome. It does not replace the global save observer.
- **`ReconcilerProvider.tsx`** — owns the SINGLE reconciler + SINGLE cursor-bearing `EventSource`, wires the real network deps, and exposes the reconciler + presence/lookup/Project-reset seams + `activate` via `context.ts` (one memoized context value per runtime). Every reload trigger disowns the source, atomically pauses editing/advances the session scope epoch, and runs the reset registry before the GET. Only the final coalesced atomic snapshot publishes capability and opens exactly one replacement stream. Lookup frames are validated outside reconciler state, so their Project revision never advances `baseSeq`; like presence, they ride the one transport. So does the seq-less `preview-project-space` frame (`previewProjectSpaceFrame.ts`) — the server-resolved project space Preview may name for `commcare_project`, latched on the runtime and fanned out through `subscribePreviewProjectSpace` (late subscribers replay the retained value; `DeploymentTargetProvider` consumes it; a malformed frame leaves the retained value alone), the seq-less `preview-target-facts` frame (`previewTargetFactsFrame.ts`), what that one project space keeps of the settings Preview plays, latched and fanned out the same way through `subscribePreviewTargetFacts` — the seq-less `preview-search-settings` frames (`lib/preview/searchSettingsFrames.ts`), the Project's Preview search and map settings for every destination, which differ from the two above in three ways: a snapshot arrives as a start / part / end sequence and publishes only once complete (`createPreviewSearchFrameReader`), a malformed frame or one naming a Project other than the session's publishes `null` rather than leaving the retained catalog alone, and `beginAccessRefresh` publishes `null` before the GET; it is latched and fanned out through `subscribePreviewSearchSettings` (late subscribers replay the retained catalog; `PreviewSearchConfigurationProvider` consumes it) — and the seq-less `app-status` frame (`appStatusFrame.ts`), which routes the app row's run-lifecycle status into BuilderSession's `buildUnfinished` latch — only `complete` releases, `generating`/`error` arm, a malformed frame is ignored, and the frames carry no ordering, so the STORE enforces direction: after an observed completion an arming frame is stale and no-ops (`buildCompleted`) — and never touches reconciler state or the cursor; it is how a tab not attached to a run's chat stream learns a build finished (promptly: the build's terminal transaction pokes the relay, which re-reads and re-emits without waiting for its reauthorization cadence). A malformed presence frame clears and refetches only presence. A malformed lookup page clears the manifest and every dependent definition/fixture cache, then refetches the exact Project manifest before lookup authoring or Preview can resume. A malformed revocation frame disowns its source and enters the serialized authorization/Blueprint reload; a malformed mutation frame does the same without advancing the cursor. Every failure is reported, and a recovery generation rejects every late refetch outcome, including a 404, before it can change current state. Every captured listener rejects callbacks once its source is no longer owned; case, media, and lookup-fixture consumers key requests by runtime provenance + epoch, abort what is abortable, and synchronously retire decoded resources. Future Project-bound caches must register and check `isProjectScopeCurrent` before publishing. Blueprint frames remain the one CASE-DATA invalidation source. Guards `EventSource` presence for non-browser renders and reopens transport failures with backoff. The mount effect remains a StrictMode-safe `start`/`suspend` pair.
- **`context.ts`** — `ReconcilerContext` + `useReconcilerContext()` (null in replay), including presence, lookup-manifest, Project-reset subscription, and stale-epoch guard seams.
- **`projectScopeReset.ts`** — synchronous reset fan-out keyed by the session-owned monotonic epoch. It notifies every subscriber, aggregates failures, then throws so the provider masks/fails closed. It is not a second epoch authority.
- **`lookupManifestFrame.ts`** — the client-safe runtime validator + headless broker for full lookup manifests. Malformed, regressing, cross-Project, or same-revision/different-content pages return a failure signal; exact revision strings, table/Project clock consistency, canonical metadata, and unique identities are checked before a subscriber sees them. The provider responds by clearing the retained page and authoritatively refetching it rather than keeping stale data. Ordinary frame fan-out isolates consumer faults. A reset first clears the retained snapshot/Project latch, notifies every subscriber with `null`, then propagates aggregate failures to the outer fail-closed boundary; the refetch may establish a lineage only after a successful boundary.
- **`presenceTypes.ts`** — the `event: presence` roster frame shape (`PresenceEntry[]`); `ReconcilerProvider` routes each frame through `subscribePresence`, and the presence layer below consumes it.

## Presence (the roster / follow / canvas-marker layer)

The who-else-is-here surface rides the reconciler's single `EventSource` (the `subscribePresence` seam) — no second connection. The decisions live in pure functions so they are a state model (`__tests__/presence.test.ts`, `usePeersAt.test.ts`), not DOM tests; the roster + markers are the Playwright E2E's job.

- **`presence.ts`** — the pure core (`hashColor(userId)` → a stable `PEER_PALETTE` hue, `visiblePeers(frame, selfUserId, now)` = self-dedupe by `userId` across BOTH of a user's sessions + stale-hide + per-user newest-wins, `presenceCanBeat(appId, name, hasStream)`) plus `usePresence`, which mints one per-tab `sessionId`, heartbeats `POST /api/apps/{id}/presence` on a cadence and (debounced) on every `useLocation()` change, `DELETE`s on unmount / `pagehide`, and subscribes the roster. `canBeat` gates on a resolved app id (a new build's is minted mid-run) AND a resolved display name (no blank-name `POST` a peer would render "?").
- **`PresenceProvider.tsx`** — calls `usePresence` ONCE (one `sessionId` / heartbeat / subscription for the whole builder) and exposes the roster via `usePresenceRoster()`; reads the LIVE app id from the session store (`useAppId`), not the static build page prop, so the creator of a fresh build heartbeats the instant the SA mints the id, with no reload.
- **`usePeersAt.ts`** — pure `peerTarget(location)` (the ONE most-specific blueprint entity per `Location` kind; `home` → none) + `groupPeersByEntity` (roster → `byEntity` markers + the `editingByEntity` "editing this" set), and the `usePeersAt()` hook reading the shared roster. The canvas markers (`components/builder/PeerBadge.tsx`) and the header roster (`PresenceRoster.tsx`) are the only consumers.

## Store coupling (why `lib/doc/store.ts` grew a suppression-depth model)

The reconciler writes to the store through `commitDoc` inside `beginRemoteApply`/`endRemoteApply` — the REPLAY bracket, which keeps the write off both the undo history and the command queue AND flips `remoteFrameApplyInProgress` for the synchronous window, which `useAutoSave` reads as its FIRST gate (its leading edge fires synchronously from the store subscriber, so a server-applied frame must not bounce back out as a PUT). The store counts undo suppression separately (`suppressionDepth`, which the agent bracket also raises) so an edit the author makes DURING a run still queues; see the store's own file docs.
