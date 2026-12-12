# lib/media — asset validation, attach/export verdicts, wire manifest

The trust layer between a user-uploaded asset and the wire. This package owns format validation, the attach- and export-time verdicts, the export budget, the wire manifest, and the deletion guard. It does NOT own the bytes (GCS, `lib/storage/media.ts`), the asset row (Postgres `media_assets`, `lib/db/mediaAssets.ts` + `MediaAssetDoc` in `lib/db/types.ts`), the domain primitives (`lib/domain/multimedia.ts` — `AssetKind` / `Media` / the MIME partitions / size caps / the export-ceiling constants / the GCS key derivations), or the wire emitters (`lib/commcare/multimedia/*`).

Tests should use real bytes for format gates, and prove a malformed fixture
passes earlier gates before claiming to exercise a later parser. Reuse small
immutable byte fixtures, compare computed metadata with those bytes, and check
every shipped built-in icon against its catalog hash and size. Keep Project
filtering and shared-logo behavior explicit in attach and upload outcome tests.

## Boundary

`manifest.ts` and `builtinIconAssets.ts` are two of the only consumers of the `@/lib/commcare` emission boundary outside the emitter itself (allowlisted in `biome.json`): they resolve assets to wire paths. The complete export composer, including media-row loading and the aggregate budget verdict, lives at `lib/export/boundaryValidation.ts`. Everything else here is boundary-free.

## The asset is the timeline; the attach is the last commit that can see it

An asset's state lives OUTSIDE the blueprint doc (bytes in GCS, a metadata row in Postgres), so a doc reference is a promise about something the doc can't observe. The whole design makes that promise safe to keep by making the asset's observable state **monotone after attach**, then checking it at the attach:

- **Two statuses, `ready` is terminal.** `pending` (row exists, bytes unvalidated) → `ready` (validated, sniffed `mimeType`/`extension`/`dimensions`/`durationMs` written). Nothing writes `status` after the flip. `failed` is NOT a state: a validation failure freshly locks and deletes the row only while it is still `pending` (plus the pending GCS object, guarded against shared-byte siblings); a concurrent `ready` winner is returned idempotently. A `pending` row a client never confirms is harmless — filtered from the library, rejected by the validator gate, and its GCS object reaped by the `pending/` lifecycle rule; the dangling row itself is never reaped (no row reaper today).
- An HQ read which adopts or changes a named installation takes its live management grant inside each ready-media transaction, including deduplication. If authority changes after object upload, the file stays out of the shared library. Recovery accounts for an already committed ready row by its allocated asset ID.
- **`project_id` is the tenant and the only tenancy gate.** An asset belongs to a **Project** (Better Auth organization) — the same tenancy axis apps + case rows use. A member with `view` may list/read/preview; upload, delete, and blueprint attachment changes require the Project's `edit` capability. The client file manager mirrors that boundary: viewers never see upload/delete/attach controls and do not start or retry document extraction. `project_id` is set authoritatively at upload (the app's Project for an app-context upload, else the uploader's active Project), NEVER self-asserted — so referencing a foreign asset's id can't grant access. Read/list/compile sites authorize `view`; upload/delete routes and app mutation paths authorize their matching write capability; and the manifest filters a doc's referenced ids to its Project. A non-member sees the same 404 as a missing row, and a foreign-Project ref reads as `MEDIA_ASSET_NOT_FOUND`. Bytes live at `projects/<project_id>/…` so a user-deletion can later purge personal-Project media without touching shared bytes.
- **`owner` and `kind` are immutable** — written once at `createPendingAsset`, never updated (confirm may refine `mimeType`/`extension` from the bytes, never these). `owner` is the uploader, recorded for provenance only — NOT an access gate (that's `project_id`) and NOT in the GCS path; `kind` keeps documents out of media slots.
- **`project_id` is immutable too — moving an app COPIES, never re-tenants.**
  `moveMedia.ts::copyAssetsIntoProject` get-or-creates a `ready` destination
  copy for every live authored Blueprint reference, then remaps those in the
  destination app transaction. Conversation sources are already retained under
  their threads and need no Library copy or identity remapping.
  Documents copy only a published `ready` extract pair and preserve a newer
  destination extract state. Each copy takes source/destination
  extension-independent Project/hash locks in global order, re-reads and
  verifies the source bytes under those locks, and deduplicates publication
  against a verified destination sibling. A missing, foreign, unready, or
  wrong-kind live carrier fails the move. Event attachment UUIDs are audit-only
  and never participate. Source rows and bytes remain untouched, so sibling
  source apps are unaffected.
- **Deleting an authored app asset is refused** (the deletion guard, below).
  A conversation source has its own retained content; its Library origin can be deleted.

So the four attach tools verify the asset **at the source** —
`attachVerdicts.ts::mediaAttachVerdict` checks that it exists in the app's
Project, is `ready`, matches the slot's `MediaKind`, and plays on every platform
the app runs on, before the gated commit. No total of the app's media bounds an
attach. App writers maintain the exact authored
`media_asset_refs` projection under sorted asset share locks; deletion takes the
conflicting asset update lock and refuses authored references. Conversation
admission retains model-readable bytes under that same asset lock before the
transcript commits. If deletion wins first, admission fails; if retention wins,
Library deletion leaves the conversation's evidence intact.

## Client authority follows the operation

Project edit authority controls upload, deletion of unreferenced assets, and
starting or retrying document extraction. Those operations remain available in
the chat picker and account Files manager while an initial build locks direct
app editing. Chat attachment selection accompanies a typed message and does not
mutate the blueprint. A builder media slot separately requires app authoring
authority before it selects or commits an attachment; a writable library cannot
bypass that lock. Every asynchronous operation retains its Project scope and
rechecks current authority before delivering a result. Access refresh or loss
must still stop stale work, even though build progress does not revoke Project
resource authority.

## Documents are library-only — enforced fail-closed in three places

`AssetKind` spans `MEDIA_KINDS` (`image`/`audio`/`video`, wire-attachable) and `DOCUMENT_KINDS` (`pdf`/`text`/`docx`/`xlsx`, authoring inputs attached by the user or selected by a Project library read, never attached to a CommCare carrier). The split is NOT compile-time — a slot's value is an opaque `MediaAssetId` (the brand doesn't encode kind) — so a document id is type-indistinguishable from a media id in a slot. Three independent runtime gates keep a document off the wire, none redundant: the attach verdict's kind check, the validator's `mediaKindMatches` rule (pre-compile), and `resolveMediaManifest`'s `isMediaKind` filter (pre-emit). The document extract lifecycle (`extracting`/`ready`/`failed`) and `EXTRACTOR_VERSION` live in `lib/domain/multimedia.ts`; the extraction machinery is `lib/agent/documentExtraction*`.

A ready extract is a model-produced working account of app requirements, not a
lossless or comprehensively redacted copy. Its source-fidelity and privacy scope
lives in `lib/agent/CLAUDE.md` and `EXTRACT_SYSTEM`: necessary explicitly defined
app-actor bindings may remain, while private fieldwork/example-row values stay
excluded by the model guidance. This does not redact the uploaded source: its
original bytes reach the extractor and remain in the Project's library.

Shared library discovery includes documents and supports text search before
pagination. `readSource` returns revision-pinned pages of their working extract;
only embedded authoring can prepare one within its metered, cancellable run.
External MCP reads report preparation status without starting model work.
Successful embedded selections live in server-owned `threads.selected_sources`,
not client-supplied attachments. Each successful selection also retains the
exact extract in immutable thread-owned storage. Library deletion and Project
moves preserve this evidence independently of its original Library row.

## Accepted formats and where they play

`validate.ts::validateMediaBytes` is the format gate (extension allowlist → size cap → magic-bytes sniff via `file-type`, or UTF-8 validity for text → body checks dispatched on the sniffed MIME → SHA-256 match). `validateSniffedMediaBytes` is its entry for bytes with no trustworthy name: the format is sniffed first and the name built from it. The accepted set is one registry, `lib/domain/multimedia.ts::ACCEPTED_FORMATS` (one entry per canonical MIME: its kind, extension, declared extensions, aliases and label), with `MEDIA_FORMATS` naming each media variant beneath a MIME, its `media-format:` surface item and the platforms that play it; every MIME list, the extension lookups and the aliases derive from them. SVG is refused for every app: HQ types it as an image and cannot store it, since Pillow reads no SVG and the error stops the whole bulk upload; it is also a script container. A picture of more than `lib/domain/multimedia.ts::HQ_PICTURE_MAX_PIXELS` (178,956,970, width × height with each side at least 1) is refused `picture-too-many-pixels` for every app, whatever its bytes: every path HQ stores a picture through opens it with Pillow (`CommCareImage.attach_data`), whose `Image.open` raises `DecompressionBombError` past twice `MAX_IMAGE_PIXELS` at HQ's pin, and the bulk upload turns that into an error that stops the whole upload and saves none of its files (`proof/hq/test_media_bounds.py` holds both sides of the bound in HQ). A reading answers such a picture as the `media-picture-too-many-pixels` circumstance. HQ's bulk upload bounds no file's bytes: the same test holds it storing a sound of `HQ_MEDIA_STREAM_MAX_BYTES` (1 GiB) and a picture of `WHOLE_PICTURE_MAX_BYTES` (64 MiB), the most of each Nova reads.

A file is stored when its variant plays on at least one CommCare platform, HQ types its bytes as its kind, and HQ can store it. The variant is a fact of the bytes, written once on the row (`media_assets.media_format`, one key of `lib/domain/multimedia.ts::MEDIA_FORMATS`, or `unplayable` for legacy bytes no variant admits); acceptance is a fact of each reference, because two apps of one Project may run on different platforms. A reference is admitted only where its file plays on every platform its app declares, at the commit kernel on every editor (`lockAndValidateMediaReferences`, reason `platform-unplayable`), at the attach verdicts, at the export boundary (`MEDIA_FORMAT_NOT_PLAYED`) and in the builder's pickers, all reading `platformPlayback.ts`. A reading marked executed names the readers that played it: CommCare Android's own decoders on the Android 6.0, 10 and 15 emulator images (`MediaExtractor` and `MediaCodec`, `BitmapFactory` for images; `proof/android/decode/`), every browser engine Web Apps runs in (Chromium, Chrome, Firefox and WebKit, on macOS and Linux; `e2e/tests/browser/media-play.spec.ts`, which CI runs in the Chromium headless shell and WebKit over every format Web Apps plays), and HQ's bulk upload (the native `media` family, over a file of each variant). No physical phone was run, and a phone's hardware decoders are not the emulator's. `lib/commcare/surface/media-formats.json`'s `executions` record each run with its readers. HQ never checks a file's extension on Nova's path: its single-file uploader does (`hqmedia/views.py::BaseProcessFileUploadView.validate_file`), and Nova never calls it; the bulk upload Nova sends types each file by its bytes (`hqmedia/tasks.py::process_bulk_upload_zip`, `hqmedia/models.py::CommCareMultimedia.get_class_by_data`), and one image Pillow refuses stops the whole upload.

So several formats are accepted only in the variant that ran, each held by a body check:

- **BMP**: `bmp.ts` reads the header (sharp has no BMP loader, at sharp 0.35.5): a 40-byte `BITMAPINFOHEADER` with `BI_RGB` at 1, 4, 8, 16, 24 or 32 bits, or a 124-byte `BITMAPV5HEADER` at 32 bits with `BI_BITFIELDS` in sRGB; the pixel array inside the file. A `BITMAPV4HEADER` (WebKit on macOS refuses it in sRGB), RLE and the core header are refused (`bmp-variant-not-accepted`).
- **M4A**: the `ftyp` major brand is `M4A ` or `M4B ` (HQ files any other brand as video: `container-brand-not-accepted`), exactly one track, AAC audio (a chapter, text or video track beside it, or no audio track at all, is refused).
- **FLAC**; **Ogg** with Vorbis or Opus (Speex and FLAC in Ogg are refused); **WebM** with one VP8 or VP9 video track and Vorbis or Opus audio or none, VP9 at profile 0 alone (`webm.ts` reads the profile from the first frame). **MKV** takes WebM's rules through `webm.ts` (`matroskaRefusal`, by the `EBML` document type): one VP8 or VP9 profile 0 video track and Vorbis or Opus audio or none, the codecs Android pairs with Matroska. AV1, H.264 in MKV, an audio-only WebM or MKV and one holding any track that is neither video nor audio (subtitles, for one: no reader decoded that during planning) are refused (`codec-not-accepted`).

The container and codec spellings are `music-metadata`'s, at the version installed (13.1.0). The library reads container structure and each track's codec id, not the payload or the AAC object type. MP3, PNG, JPEG, GIF and WebP are read by sharp and music-metadata; `mp4.ts` reads an MP4's one video track (H.264 Baseline, Main or High, HEVC Main, MPEG-4 Part 2 Simple) and AAC audio or none, and `wav.ts` holds WAV to 8- or 16-bit PCM. ICO and AVIF play only in Web Apps; AAC, AMR, MIDI, HEVC, MPEG-4 Part 2 and MKV only on Android. One `parseFromTokenizer` call serves the encoding checks and the duration read. Next loads the package externally. The proof reader keeps its Node entry during bundling so the parser factory initializes before the first read. The parser also reports video-only MP4 duration; duration remains best-effort informational metadata and its absence never refuses an upload.

BMP, ICO and AVIF are app assets the model never reads: the chat, attachment resolution and document extraction send images from `MODEL_READABLE_IMAGE_MIME_TYPES` (PNG, JPEG, GIF, WebP) alone, and answer any other image with a placeholder.

## One gate, in memory or by range

Storage uses a resumable, create-only upload with a 1 MiB chunk size for large files from HQ. The write owns a timer for the full upload. Storage 9 buffers multipart bodies and can retain the full retry cache on an unchunked resumable upload. Keep the chunk size explicit. On ordinary requests the retry predicate checks the attempt limit before applying the SDK's idempotency policy. Recovery and upload races use HTTP status to distinguish a missing object or a failed precondition from a transport failure.

Every reader of the gate reads a file through `randomAccess.ts::RandomAccessBytes`: `file-type`'s sniff and `music-metadata`'s parse through `RandomAccessTokenizer` (strtok3's own random-access tokenizer contract, as `fileTypeFromBuffer` and `parseBuffer` build over a buffer), and Nova's walkers (`mp4.ts`, `wav.ts`, `webm.ts`, `ico.ts`; `bmp.ts`, `amr.ts`, `midi.ts` from the file's head) by position. A file in memory is read in place (`bufferBytes`); a file CommCare HQ serves past its kind's upload cap is streamed from HQ into a create-only staged object, its SHA-256 counted on the way (`lib/commcare/hq/media.ts::streamHqMediaFile`, at most `HQ_MEDIA_STREAM_MAX_BYTES`), and read by range in blocks (`blockBytes`, `lib/storage/media.ts::stagedObjectBytes`: 256 KiB blocks, eight kept). `validateSniffedMediaBody` is `validateSniffedMediaBytes` over such a body without the per-kind cap, so a verdict is the same wherever the bytes are (`__tests__/streamedParity.test.ts` holds every fixture to it, read in blocks of 7, 61 and 4096 bytes). The walkers read headers and small structures only, each with its own bound in both paths: an MP4 sample description of at most 1 MiB, a WebM track field to its first 4 KiB, an ICO image of at most 64 MiB. sharp reads a PNG, JPEG, GIF, WebP or AVIF only whole, so a streamed picture is held whole through `MediaBody.withWhole`: one picture at a time in the process, charged to the request's memory lease, at most `mediaStore.ts::WHOLE_PICTURE_MAX_BYTES` (64 MiB); a larger one is refused `size-cap-exceeded`, which a reading answers as the `media-file-too-large` circumstance naming the file and the bound, as it does a file past the streamed bound. A container parse of a staged file is given the time its reads by range take beside the in-memory parse's ten seconds, and its reads stop when the race is decided. A range that fails is the store's fault, never the file's: `blockBytes` throws it as `BodyReadError`, and the gate throws that (and a refused charge for holding a picture whole) as itself, catching only sharp's and the container parser's own failures as the file's.

## Upload: pending key, confirm re-validates from the bytes

Browser uploads can't be trusted to PUT what they claimed, so the signed-PUT URL lands at a per-attempt `pending/<project_id>/<assetId>` key (never the final content-hash key) and `confirm` re-derives everything from the stored bytes: it size-gates from GCS metadata BEFORE pulling bytes into memory (the signed URL stays valid, so a client could PUT an oversized object after the claim), runs the full validation pipeline, then writes that exact validated buffer to `gcsObjectKeyFor(projectId, hash, ext)` (`projects/<project_id>/<hash><ext>`). It never copies the still-mutable pending key after validation. The web upload + library routes resolve that Project from an optional `appId` (the app's Project) or the caller's active Project; `confirm` authorizes against the pending row's `project_id`, then freshly re-proves edit membership and locks the row for the terminal transition. A stale validation rejection deletes only a still-`pending` row; if publication or same-hash dedup won, it returns the authoritative `ready` row idempotently. When dedup replaces the attempt row with another canonical ready row, the same transaction writes a 24-hour attempt-id alias before deleting the pending row; a retry after response loss therefore resolves only that exact canonical result under fresh Project edit authority, never a coincidental later hash sibling. An initiate-time `(project, hash)` dedup probe short-circuits a re-upload of identical bytes; confirm rechecks under the canonical extension-independent Project/hash session advisory lock and holds it across byte publication plus committed `ready` metadata. MCP upload and Project-copy publication use the same lock. Each lock body runs metadata SQL on that same checked-out Postgres session, and the process admits at most two concurrent key-lock bodies against the current three-slot pool so unrelated request work keeps one connection. MCP has no untrusted PUT round trip, so after validating in memory it writes the final content key and publishes a caller-preallocated id as a complete `ready` row in ONE metadata transaction — never a separately committed pending row. `publishReadyMedia.ts::publishReadyMedia` is the one in-memory publisher: MCP's upload calls it, and so does a create that brings an app in from CommCare HQ, once it knows it will create. A bring-in judges each file within its kind's cap in memory and stages each held content under the receiving Project's `pending/` prefix (`lib/storage/media.ts::stageAssetBytes`), then publishes the staged generation (`staged`, copied with `copyAssetObjectIfAbsent`) as an ordinary ready file; a file past its cap streams into its staged object first and is judged there (below). An ambiguous insert result is reconciled after reacquiring the content lock: the Project/hash ready row is returned (distinguishing the exact attempt id from a later dedup winner), or the unclaimed object is removed after proving no row names its key. A hard process crash before metadata can leave only the deterministic content key; the next identical request safely overwrites that same key and publishes/adopts it, while a crash after commit dedups to the terminal row. Browser-confirm and extract publication failures similarly delete only after proving no authoritative row names the exact base key (or no ready row names the extract version). Post-commit cleanup rechecks sibling metadata, so a new ready row can never point at bytes a concurrent last-reference cleanup removed. The `pending/` prefix is top-level so ONE exact bucket policy reaps abandoned browser uploads while disabling soft delete, object versioning, and default event holds; a pre-existing retention policy fails the deploy instead of being removed. Apply the whole metageneration-fenced policy (idempotently) with `scripts/infra/apply-media-bucket-storage-policy.ts`.

MCP upload (through `publishReadyMedia`, whose `MediaPublishPermissionError`
the tool maps back to its own two access errors) proves current Project edit
authority inside each metadata transaction: deduplication after obtaining the content lock, ready publication
after storage, and successful-result reconciliation after response loss.
Permission loss before publication prevents the ready insert. Cleanup still
checks object ownership and removes only unclaimed bytes; permission loss
after a successful commit never deletes those committed bytes or returns the
asset to a now-unauthorized caller. Session-lock owners handle the checked-out
Postgres client's separate error event, fail the operation, and discard that
connection. An active query's rejected promise alone does not own that event.

## An app holds any number of files; every export streams them

Every production export (`.ccz` compile, the HQ JSON package, HQ upload, and the next publish's body a bring-in of HQ changes computes) passes `streamMedia`: the manifest names each file by a byte source read from GCS when the archive or the upload batch reaches it (`lib/commcare/multimedia/streamMedia.ts`, `uploadBatches.ts`), so no total of an app's media is held at once and none bounds it. Only the boundary's in-memory mode, which nothing in production runs, loads every referenced ready asset's bytes and so keeps its aggregate ceiling (`MAX_MEDIA_EXPORT_ASSETS` / `MAX_MEDIA_EXPORT_BYTES`, math in `exportBudget.ts`). The per-kind caps bound one file Nova takes from an upload, and one file a reading of CommCare HQ holds in memory; a file it reads past them is streamed and judged by range (below). The browser's attach check (`components/builder/media/useAttachGuard.ts`) and the SA/MCP attach verdict refuse a file the app's platforms can't play, in the same prose; the boundary stays the enforcement authority.

## The export boundary — zero tolerance, every entry point

`lib/export/boundaryValidation.ts::prepareExportBoundary` runs at EVERY media-ON export entry (`.ccz` compile, HQ upload, JSON export) before the emitter. It first loads one exact rows-free lookup snapshot, including for an empty target set, then walks the doc's asset refs, loads the rows (ready AND pending, so a still-uploading ref surfaces "not ready" rather than "not found"), runs the complete validator with the supplied lookup context and media group (`mediaAssetExists` / `mediaAssetReady` / `mediaKindMatches` / `mediaFormatPlays`), and, in the in-memory mode alone, appends the aggregate budget error. ANY finding rejects with actionable prose. Only a clean result proceeds to `manifest.ts::resolveMediaManifest`, which resolves refs → wire paths and streams bytes under bounded concurrency; it filters to `ready` + media-kind, so a media-free app does zero I/O. An uploaded asset's wire path is the path the export's target holds for it (`app_deployment_media_paths`, for a file that came in from CommCare HQ, on the project space it came from; `ResolveManifestOptions.heldPaths`, which the boundary takes as `heldMediaPaths`) or, with none, the content-hash path. A built-in icon has no asset row and always takes its content-hash path.

## Built-in library icons — one shared copy, no asset row

A module, form or case-list menu tile can use a curated built-in icon. Nova's menu pickers give each surface its own catalog. CommCare HQ can reuse a published icon in another menu, an image map, an Android lookup button, or a form label, help text or choice. Those image slots retain the existing reference. Uploaded files use a strict UUID-branded `MediaAssetId`. Built-in images use the catalog-closed `BuiltinIconRef` in `lib/domain/builtinIcons.ts`. App logos, audio labels, audio and video in forms, library uploads, API file routes, storage metadata, and the uploaded-file reverse index require uploaded UUIDs. Each built-in points at the PNG bundled under `public/nova-icons/<slug>.png`. A built-in needs no per-user asset row or GCS object.

Built-in awareness is **quarantined to `lib/media/builtinIconAssets.ts`** (the partition + synthesis) plus three other seams; the validator, the wire emitters, and the export budget stay built-in-agnostic and consume synthesized rows:

- **Manifest** (`manifest.ts`) — `partitionAssetRefs` splits validated icon refs into uploaded ids (the asset-row load runs on those only) and built-in refs; `resolveBuiltinManifestEntries` synthesizes a `ResolvedMediaAsset` per catalog entry, with a **content-hash** wire path (so HQ bulk-upload path-matching + cross-app dedup work identically to an upload) and bytes read from `public/nova-icons/` only when `withBytes`.
- **Boundary** (`boundaryValidation.ts`) — same partition; `builtinAssetRows` synthesizes `ready`/`image` rows into the map so the validator's media group passes and the budget counts them (distinct slugs, deduped). Genesis change-set diagnostics and the sequence-one materialization transaction use that same synthesis for their export-readiness proof. The reference-count cap is `realIds + distinct builtin slugs`.
- **Reverse index** — built-in refs are filtered out because they have no asset
  row and are undeletable. `media_asset_refs(project_id, app_id, asset_id)` is
  the exact whole-app projection of every authored Blueprint reference,
  including hidden or inactive case-list/icon/audio/image-map definitions, plus
  strict canonical `threads.messages[*].metadata.attachments[*]`. Every app and
  thread writer replaces that complete projection transactionally.
- **Client** (`components/builder/media/mediaClient.ts::mediaSrc`) routes a closed built-in ref to its static `/nova-icons/<slug>.png` (not `/api/media`). The picker returns a discriminated uploaded-row or built-in-ref result, so built-ins never impersonate `WireMediaAsset`; `useAttachGuard.ts` receives uploaded candidates only.

The commit gate needs no manifest awareness — it skips the row-backed media rules (`gate.ts::evaluateCommit`), while the domain schemas still reject a built-in outside its exact icon carrier. The runtime `fs` read of `public/` is invisible to the standalone tracer, so `next.config.ts`'s `outputFileTracingIncludes` ships `public/nova-icons/**` with the emit routes (the browser's static handler needs nothing). The SA sets a built-in via a `set_menu_media` item's exact catalog slug; `resolveIconInput` turns that slug into the closed ref with no row expectation. The only other accepted non-null input is a canonical uploaded-media UUID, which follows the ordinary attach verdict. Reads project built-ins back to their catalog slug and never expose the internal prefixed ref as an authoring address.

## Media-OFF / ON emit contract — artifacts emit only where bytes ship

The manifest threads through the emitter as `opts.assets`; the wire media artifacts emit ONLY on the paths that also ship the bytes:

- **`.ccz` compile** (`lib/commcare/compiler.ts` + `lib/commcare/multimedia/bundle.ts`) — assets bundled into the archive at their wire paths, described by a `media_suite.xml`.
- **HQ upload** — the app imports media-ON, then every referenced file ships as ONE bulk `multimedia.zip` to HQ's `upload_multimedia_api`, which path-matches each entry to the app's `jr://file/commcare/...` references. HQ's match set (`ApplicationMediaMixin.all_media`) leaves app-level logos out, so the logo is left out of the ZIP: `publishAppToHq` hands `buildMediaBulkUploadZip` only the assets some carrier other than the logo references (`lib/domain/mediaRefs.ts::carriesViaBulkUpload`), and an image shared between the logo and a question still uploads. No logo file is ever unmatched, so `uploadOutcome.ts::reportMediaAttach` has no heads-up arm: every unmatched file is a per-carrier failure logged at `error`. Nova sends no `logo_refs`. A logo reaches apps built on CommCare HQ when a person adds it in the app's settings there, which the landed outcome offers as a step with the file to download (`logoStep`), and the app-settings line says so for every logo.
- **JSON export** (`/api/compile/json`, MCP `compile_app` json) — a ZIP in every case (`lib/commcare/multimedia/hqJsonExportArchive.ts::buildHqJsonExportArchive`): the app JSON with its guide, media-ON with the same bulk zip beside it when the app has media, media-OFF otherwise. The app JSON carries no `logo_refs`. The bulk zip leaves out a file only the logo uses, by the filter the direct upload uses (`lib/domain/mediaRefs.ts::carriesViaBulkUpload`), and the ZIP holds the logo's file beside it as `logo<ext>`, which the guide names.

itext `<value form="image|audio|video">` (image→audio→video order, after the text + markdown values) and the logo profile property emit the same way. A field's media slots are `label` (every visible field but a group or repeat) and `help` (input fields): no CommCare runtime draws media on a hint, a validation message, or a group's or repeat's label (Android, Formplayer and the Web Apps client, each held by the lane: `proof/android/predicates.py`, `proof/formplayer/test_media_slots.py`, `proof/webapps/test_media_slots.py`), so the model has no slot for them. Nova sends no `multimedia_map` in any mode: HQ's media upload matches each file to a path the app's content references and writes the map itself. **An app with NO media emits no media artifacts at all** — empty manifest means the media-on code paths never run: no `media_suite.xml`, no media itext values. The validator returns zero findings for a media-free doc, so this is structural, not a special case. An image map with no entries names no file, so it is its image column with a manifest and without one (`lib/domain/modules.ts::imageMapShowsImages`), and a media-free app's JSON is the same bytes either way.

The Android case-list lookup’s optional icon is a single Project image.
The asset walk indexes it for attachment validation, deletion and Project
moves. HQ JSON and local archives carry the path on media-ON exports.
Editing the lookup replaces its complete configuration, so clearing the icon
removes its key when the replacement is serialized.

## Clearing a media slot uses a dedicated mutation kind

Media slots clear through their own `null`-carrying mutation kinds (`setFieldMedia` / `setModuleMedia` / `setFormMedia` / `setAppLogo`), never an `{ key: undefined }` patch — `JSON.stringify` drops `undefined` on the SSE wire, so a generic patch-clear would no-op and the stale ref would auto-save back. The reducer maps the on-wire `null` to `undefined` internally. Full rationale in `lib/doc/CLAUDE.md`.

## Deletion guard — authoritative transaction, then serialized object cleanup

Both the SA `removeMediaAsset` tool and `DELETE /api/media/[assetId]` end
at `lib/db/mediaDeletion.ts`: one transaction takes the shared membership gate,
freshly proves Project `edit`, locks the asset `FOR UPDATE`, queries its exact
composite reverse-edge candidates, and coherently re-walks each candidate's
authored Blueprint references. Conversation evidence has its own retained content
and is not a Library deletion blocker. Metadata is deleted only
when that re-walk is empty. There is no app lock, whole-Project fallback scan,
completion marker, or post-commit synchronization path. The atomic Project move
copies and remaps every live Blueprint reference in the same projection;
retained conversation evidence follows thread ownership without rewriting source identities;
immutable event attachment UUIDs remain audit receipts and are never
dereferenced, remapped, copied, indexed, or deletion blockers. The SA's in-hand
walk remains an actionable preflight only and never authorizes deletion; chat
additionally holds its app/holder fence around the same core, so takeover/scope
loss deletes nothing. `purgeAssetStorage` receives the locked deleted row,
commits metadata first, then takes the extension-independent canonical
Project/hash session lock, rechecks the exact base-object key and the extract's
`(Project, hash, version)` references separately, and removes each object only
when unshared.

Document extraction permissions follow the side effect: preview/status `GET` needs Project view, while extraction `POST` spends model cost and writes status/extract data, so it requires Project edit. A claim's `(version, model, extractedAt)` is a fencing token, and an older server cannot claim over any higher-version state. After model work, terminal publication takes the asset's canonical extension-independent Project/hash content lock, re-locks the row, and writes GCS only if that exact `extracting` claim still owns the slot. A committed ready Project/hash/version sibling wins: extraction and Project-copy adopt its exact metadata/object, while a first publisher advances every non-newer duplicate row to the same metadata in its transaction. Deletion cleanup takes the same content lock. Thus delete-first never recreates an orphan extract, publication-first exposes a matching object/metadata pair before delete can clean it, a copied equal/newer ready result supersedes the stale model job safely, and identical `.txt`/`.md` bytes cannot split one shared object from per-row metadata. If GCS succeeds but the metadata transaction rejects, cleanup under the still-held content lock deletes the unpublished extract unless a committed deduplicated sibling already names that Project/hash/version.


### Files chosen for a language

`walkAuthoredAssetRefs` includes a question's label and help, a static choice, a menu, a form, a case list item and its Register action, and a menu's saved Register files whether or not they are emitted today (a file the menu does not show now is marked `keptNotShown` and named as such; removing the block's form removes the block). Each reference identifies its carrier and, for an override, its language. A former language code can still supply a menu file in an existing installation. Keep that file in the same Project-scoped manifest, deletion and move checks. Two references to one asset share its bytes and budget. The author and worker projections resolve the files each role actually shows before displaying them.

**Remove unused Register files** clears only the selected menu's saved
`filesByCode` when `dormantRegistrationMedia` omits that setting from the
build. The form and its return stay intact. The next committed reference
projection releases only those links. Every other use still protects its file
and the edit never deletes a Project asset.

### Delivery of media already in the Project

The direct uploader applies its ordinary per-kind limits. Publish and file download
open each referenced Project object at its pinned generation and verify the
stored length and SHA-256 while streaming. A direct publish makes one full
verification pass before creating or updating anything on its destination. It
reopens those same generations when the remote app is ready to take its files.
The bulk uploader groups whole paths
by size and count, and an indivisible large path travels alone. A successful
job is followed by a read of the actual target app map and each matched file.
A later attempt reuses a completed path whose destination still maps the file
id Nova recorded (CommCare HQ binds a file id to one content), settles a path
whose id moved by its bytes, and can continue after a partial result. An editor can upload a refused file on the target and retry
after its mapped bytes match.
