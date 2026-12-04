// components/builder/media/MediaSlot.tsx
//
// The media-attach affordances every carrier mounts:
//
//  - `MediaSlot`: the `Media` bundle (image / audio / video, each
//    independent). Renders the attached assets as removable chips plus a
//    single "Attach" control that opens the picker. The picker's type
//    filter is how a carrier with several allowed kinds chooses what to
//    add: one entry point, not one pill per kind.
//  - `SingleAssetSlot`: one `MediaAssetId` of a fixed kind (module icon,
//    case-list icon, app logo). One chip, one "Attach" control.
//
// The doc never references an asset that isn't `ready`, so picking a
// FILE doesn't attach: the picker hands it off (`onUploadStart`), the
// slot stages it in the session store (`stagedUploads`, keyed by
// `slotKey`), and a `StagedUploadChip` shows progress + cancel while the
// upload runs. Only the confirm response: a ready asset, dispatches
// the carrier's `onChange`; a failure shows on the chip with nothing
// committed. Picking an already-ready LIBRARY asset attaches
// immediately. `slotKey` is the carrier slot's stable identity (field
// uuid + bundle key, `module:<uuid>:icon`, `app:logo`, …) so a
// remounted slot re-renders its staged chip from the store.
//
// BOTH attach entry points run the attach check (`useAttachGuard.ts`)
// before dispatching: a library pick rejects as a toast, a staged confirm
// rejects on its chip, each with the same prose the SA/MCP verdict speaks,
// so a file the app's platforms can't play never reaches the doc.
//
// Controls name themselves by kind ("Remove image", "Preview audio");
// `ariaLabel`, when a carrier passes it, names the GROUP those controls
// belong to (the field/option/slot), so a screen reader hears "Label
// Media group, Remove image" without any name being stitched together
// from substrings. The picker derives its own title from its kinds.
//
// Both speak only ids to their carrier; the picker resolves bytes +
// metadata. The preview popover is colocated here (it's an
// implementation detail of the chip, not a standalone surface).

"use client";

import { Icon } from "@iconify/react/offline";
import tablerPaperclip from "@iconify-icons/tabler/paperclip";
import tablerReplace from "@iconify-icons/tabler/replace";
import tablerTrash from "@iconify-icons/tabler/trash";
import tablerX from "@iconify-icons/tabler/x";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/shadcn/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/shadcn/popover";
import { SimpleTooltip } from "@/components/shadcn/tooltip";
import { useProjectToast } from "@/lib/collab/useProjectToast";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import {
	type BuiltinIconRef,
	type FormIconRef,
	formIconRefSchema,
	type IconRef,
	isBuiltinIconRef,
	type ModuleIconRef,
	moduleIconRefSchema,
} from "@/lib/domain/builtinIcons";
import {
	isMediaKind,
	type Media,
	type MediaAssetId,
	type MediaKind,
} from "@/lib/domain/multimedia";
import {
	assetUnavailableReason,
	formatUnavailableReason,
} from "@/lib/media/platformPlayback";
import {
	useAppId,
	useCanEdit,
	useProjectScopeEpoch,
	useStagedUpload,
	useStagedUploadsFor,
} from "@/lib/session/hooks";
import { useBuilderSessionApi } from "@/lib/session/provider";
import type { StagedUpload } from "@/lib/session/types";
import { ASSET_KIND_META } from "./assetKindMeta";
import {
	MediaPickerDialog,
	type MediaPickerSelection,
} from "./MediaPickerDialog";
import {
	clearMediaSlot,
	type MediaAssetView,
	setMediaSlot,
} from "./mediaClient";
import {
	ProjectMediaAudio,
	ProjectMediaImage,
	ProjectMediaVideo,
} from "./ProjectMediaResource";
import { useAttachGuard } from "./useAttachGuard";
import { useStagedSlotUpload } from "./useStagedUpload";

/**
 * The pickers' reasons a file or a format can't be used in this app: a file
 * of the Library a platform the app runs on can't play (read from its own
 * fields), and on the Upload tab a format none of whose variants plays on
 * every platform the app runs on, which leaves it out of the file filter.
 */
function usePlatformMediaReasons(): {
	readonly assetUnavailableReason: (
		asset: MediaAssetView,
	) => string | undefined;
	readonly unavailableReason: (mimeType: string) => string | undefined;
} {
	const platforms = useDeclaredPlatforms();
	return useMemo(
		() => ({
			assetUnavailableReason: (asset) =>
				assetUnavailableReason(
					{
						kind: asset.kind,
						mimeType: asset.mimeType,
						...(asset.mediaFormat !== undefined && {
							mediaFormat: asset.mediaFormat,
						}),
					},
					platforms,
				),
			unavailableReason: (mimeType) =>
				formatUnavailableReason(mimeType, platforms),
		}),
		[platforms],
	);
}

/**
 * Record a picker's loaded library pages into the session's asset
 * registry: the "already-loaded library rows" Preview's stand-in and the
 * referenced-row reader resolve ids against without a fetch.
 */
function useRecordLoadedAssets(): (assets: MediaAssetView[]) => void {
	const session = useBuilderSessionApi();
	const scopeEpoch = useProjectScopeEpoch();
	return useCallback(
		(assets: MediaAssetView[]) => {
			const state = session.getState();
			if (state.scopeEpoch !== scopeEpoch || state.accessPhase !== "authorized")
				return;
			session.getState().recordAssetMeta(assets);
		},
		[scopeEpoch, session],
	);
}

// ── MediaSlot: the image/audio/video bundle ─────────────────────

export interface MediaSlotProps {
	/** A translated attachment may be replaced yet have no override to clear. */
	removalLabel?: (kind: MediaKind) => string | null | undefined;
	value: Media | undefined;
	onChange: (next: Media | undefined) => void;
	/** Which kinds this carrier can hold. Menu carriers omit "video". */
	kinds: readonly MediaKind[];
	/**
	 * Stable identity of this carrier slot: keys the session store's
	 * staged-upload records (per kind, under `<slotKey>/<kind>`), so a
	 * remounted slot re-renders its in-flight chip and cancel still
	 * reaches the transfer. Carriers derive it from their entity's uuid
	 * plus the slot name (e.g. `field:<uuid>:label_media`).
	 */
	slotKey: string;
	/**
	 * Accessible name for the control GROUP: the field, option, or slot
	 * these controls belong to (e.g. "Label Media", "Option 1"). Not
	 * stitched into each control's name; it labels the group so the
	 * per-kind control names stay clean. Omitted when an adjacent visible
	 * label already identifies the slot.
	 */
	ariaLabel?: string;
}

/**
 * Which kinds the open picker offers. "Attach" opens it to every kind
 * the carrier allows (with the type filter); a chip's "Replace" opens
 * it locked to that one kind so a swap can't land in a different slot.
 */
interface PickerState {
	open: boolean;
	kinds: readonly MediaKind[];
}

export function MediaSlot(props: MediaSlotProps) {
	return <MediaSlotAtAddress key={props.slotKey} {...props} />;
}

// An upload can finish after navigation or a language switch. The originating
// slot keeps its callbacks, while later renders of the same slot supply current values.
function MediaSlotAtAddress({
	removalLabel,
	value,
	onChange,
	kinds,
	slotKey,
	ariaLabel,
}: MediaSlotProps) {
	const [picker, setPicker] = useState<PickerState>({ open: false, kinds });
	const staged = useStagedUploadsFor(slotKey);
	const session = useBuilderSessionApi();
	const canEdit = useCanEdit();
	const appId = useAppId();
	const checkAttach = useAttachGuard();
	const recordLoadedAssets = useRecordLoadedAssets();
	const platformReasons = usePlatformMediaReasons();
	const projectToast = useProjectToast();

	// The confirm-time attach must compose against the carrier's CURRENT
	// bundle (another kind may have attached while the upload ran), and the
	// upload outlives any single render: latest-value refs bridge that.
	const valueRef = useRef(value);
	const onChangeRef = useRef(onChange);
	useEffect(() => {
		valueRef.current = value;
		onChangeRef.current = onChange;
	});
	const startUpload = useStagedSlotUpload((asset, kind) => {
		onChangeRef.current(setMediaSlot(valueRef.current, kind, asset.id));
	});

	// Attached kinds in the carrier's canonical order, so the chips read
	// image → audio → video regardless of which was added first.
	const attached = kinds.flatMap((kind) => {
		const assetId = value?.[kind];
		return assetId ? [{ kind, assetId }] : [];
	});
	const stagedKinds = kinds.filter((kind) => staged[kind]);
	const allBusy = kinds.every((kind) => value?.[kind] || staged[kind]);
	const groupProps = ariaLabel
		? ({ role: "group", "aria-label": ariaLabel } as const)
		: {};

	return (
		<div className="flex flex-wrap items-center gap-1.5" {...groupProps}>
			{attached.map(({ kind, assetId }) => (
				<AssetChip
					key={kind}
					kind={kind}
					assetId={assetId}
					editable={canEdit}
					removalLabel={removalLabel?.(kind)}
					onReplace={() => {
						if (session.getState().canEdit)
							setPicker({ open: true, kinds: [kind] });
					}}
					onRemove={() => {
						if (session.getState().canEdit)
							onChange(clearMediaSlot(value, kind));
					}}
				/>
			))}
			{stagedKinds.map((kind) => {
				const upload = staged[kind];
				if (!upload) return null;
				const key = `${slotKey}/${kind}`;
				return (
					<StagedUploadChip
						key={`staged-${kind}`}
						upload={upload}
						onCancel={() => session.getState().cancelStagedUpload(key)}
						onDismiss={() => session.getState().clearStagedUpload(key)}
					/>
				);
			})}
			{canEdit && !allBusy && (
				<AttachButton
					// Once something is attached, the control adds another kind
					// rather than the first: "Add" reads truer than a second
					// "Attach".
					label={attached.length === 0 ? "Attach" : "Add"}
					onClick={() => setPicker({ open: true, kinds })}
				/>
			)}
			<MediaPickerDialog
				selectionAuthority="blueprint"
				open={picker.open}
				onOpenChange={(open) => setPicker((prev) => ({ ...prev, open }))}
				kinds={picker.kinds}
				appId={appId}
				onAssetsLoaded={recordLoadedAssets}
				assetUnavailableReason={platformReasons.assetUnavailableReason}
				unavailableReason={platformReasons.unavailableReason}
				// The picker is media-scoped for a carrier, so a picked asset is
				// always a media kind; the `isMediaKind` narrow makes that
				// type-safe (`setMediaSlot` keys the bundle by `MediaKind`) and
				// is an inert guard at runtime. The attach check runs BEFORE
				// the dispatch: a pick it refuses never reaches the doc; the
				// shared prose lands as a toast (the picker has already closed).
				onPick={(asset) => {
					if (asset.kind !== "uploaded") return;
					const uploaded = asset.asset;
					if (!isMediaKind(uploaded.kind)) return;
					const kind = uploaded.kind;
					const start = session.getState();
					if (start.accessPhase !== "authorized" || !start.canEdit) return;
					const pickScopeEpoch = start.scopeEpoch;
					void checkAttach(uploaded).then((verdict) => {
						const current = session.getState();
						if (
							current.scopeEpoch !== pickScopeEpoch ||
							current.accessPhase !== "authorized" ||
							!current.canEdit
						)
							return;
						if (!verdict.ok) {
							projectToast(
								"warning",
								"Couldn't attach this file",
								verdict.error,
							);
							return;
						}
						onChangeRef.current(
							setMediaSlot(valueRef.current, kind, uploaded.id),
						);
					});
				}}
				// A picked FILE stages instead of attaching: the upload runs
				// against this slot's staged record, and the attach dispatches
				// only on confirm (see the module header).
				onUploadStart={(file, kind) => {
					if (isMediaKind(kind)) {
						startUpload(`${slotKey}/${kind}`, kind, file);
					}
				}}
			/>
		</div>
	);
}

// ── SingleAssetSlot: one fixed-kind id ──────────────────────────

interface SingleAssetSlotBase {
	reading?: string;
	emptyReading?: string;
	clearEmptyLabel?: string;
	removalLabel?: string | null;
	kind: MediaKind;
	/** Stable identity of this carrier slot: see `MediaSlotProps.slotKey`.
	 *  Single slots stage directly under it (the kind is fixed). */
	slotKey: string;
	/**
	 * Accessible name for the control group. Standalone slots (form icon,
	 * app logo) live outside a labelled editor section, so the kind alone
	 * ("Image") doesn't say WHICH slot: pass e.g. "Form menu icon".
	 */
	ariaLabel?: string;
}

interface UploadedAssetSlotProps extends SingleAssetSlotBase {
	value: MediaAssetId | undefined;
	onChange: (next: MediaAssetId | undefined) => void;
	iconLibrary?: undefined;
}

/** A case image can reopen a built-in file already selected in HQ.
 * Replacement still chooses an uploaded image. */
type RetainedIconSlotProps = Omit<UploadedAssetSlotProps, "kind" | "value"> & {
	kind: "image";
	value: IconRef | undefined;
};

interface ModuleIconSlotProps extends SingleAssetSlotBase {
	kind: "image";
	value: ModuleIconRef | undefined;
	onChange: (next: ModuleIconRef | undefined) => void;
	iconLibrary: "module";
}

interface FormIconSlotProps extends SingleAssetSlotBase {
	kind: "image";
	value: FormIconRef | undefined;
	onChange: (next: FormIconRef | undefined) => void;
	iconLibrary: "form";
}

export type SingleAssetSlotProps =
	| UploadedAssetSlotProps
	| RetainedIconSlotProps
	| ModuleIconSlotProps
	| FormIconSlotProps;

/** Commit a picker identity through the exact slot family. An ordinary media
 * slot refuses a built-in ref; module/form icon slots re-parse against their
 * closed family before invoking the carrier callback. */
function commitSingleAssetValue(
	props: SingleAssetSlotProps,
	value: MediaAssetId | BuiltinIconRef | undefined,
): void {
	if (props.iconLibrary === "module") {
		if (value === undefined) {
			props.onChange(undefined);
			return;
		}
		const parsed = moduleIconRefSchema.safeParse(value);
		if (!parsed.success) return;
		props.onChange(parsed.data);
		return;
	}
	if (props.iconLibrary === "form") {
		if (value === undefined) {
			props.onChange(undefined);
			return;
		}
		const parsed = formIconRefSchema.safeParse(value);
		if (!parsed.success) return;
		props.onChange(parsed.data);
		return;
	}
	if (value === undefined || !isBuiltinIconRef(value)) props.onChange(value);
}

export function SingleAssetSlot(props: SingleAssetSlotProps) {
	return <SingleAssetAtAddress key={props.slotKey} {...props} />;
}

function SingleAssetAtAddress(props: SingleAssetSlotProps) {
	const { value, kind, slotKey, ariaLabel } = props;
	const [pickerOpen, setPickerOpen] = useState(false);
	const staged = useStagedUpload(slotKey);
	const session = useBuilderSessionApi();
	const canEdit = useCanEdit();
	const appId = useAppId();
	const checkAttach = useAttachGuard();
	const recordLoadedAssets = useRecordLoadedAssets();
	const platformReasons = usePlatformMediaReasons();
	const projectToast = useProjectToast();

	const propsRef = useRef(props);
	useEffect(() => {
		propsRef.current = props;
	});
	const startUpload = useStagedSlotUpload((asset) => {
		commitSingleAssetValue(propsRef.current, asset.id);
	});

	const groupProps = ariaLabel
		? ({ role: "group", "aria-label": ariaLabel } as const)
		: {};

	return (
		<div className="flex flex-wrap items-center gap-1.5" {...groupProps}>
			{value && (
				<AssetChip
					kind={kind}
					assetId={value}
					editable={canEdit}
					removalLabel={props.removalLabel}
					onReplace={() => {
						if (session.getState().canEdit) setPickerOpen(true);
					}}
					onRemove={() => {
						if (session.getState().canEdit) {
							commitSingleAssetValue(propsRef.current, undefined);
						}
					}}
				/>
			)}
			{(value ? props.reading : props.emptyReading) && (
				<span className="text-xs text-nova-text-muted">
					{value ? props.reading : props.emptyReading}
				</span>
			)}
			{staged && (
				<StagedUploadChip
					upload={staged}
					onCancel={() => session.getState().cancelStagedUpload(slotKey)}
					onDismiss={() => session.getState().clearStagedUpload(slotKey)}
				/>
			)}
			{canEdit && !value && props.clearEmptyLabel && (
				<Button
					type="button"
					variant="ghost"
					onClick={() => {
						if (session.getState().canEdit)
							commitSingleAssetValue(propsRef.current, undefined);
					}}
				>
					{props.clearEmptyLabel}
				</Button>
			)}
			{canEdit && !value && !staged && (
				<AttachButton label="Attach" onClick={() => setPickerOpen(true)} />
			)}
			<MediaPickerDialog
				selectionAuthority="blueprint"
				open={pickerOpen}
				onOpenChange={setPickerOpen}
				kinds={[kind]}
				appId={appId}
				iconLibrary={props.iconLibrary}
				onAssetsLoaded={recordLoadedAssets}
				assetUnavailableReason={platformReasons.assetUnavailableReason}
				unavailableReason={platformReasons.unavailableReason}
				// The attach check BEFORE dispatch: a refused pick never reaches
				// the doc; the shared prose lands as a toast (the picker has
				// already closed).
				onPick={(selection: MediaPickerSelection) => {
					const start = session.getState();
					if (start.accessPhase !== "authorized" || !start.canEdit) return;
					if (selection.kind === "builtin-icon") {
						commitSingleAssetValue(propsRef.current, selection.ref);
						return;
					}
					const asset = selection.asset;
					const pickScopeEpoch = start.scopeEpoch;
					void checkAttach(asset).then((verdict) => {
						const current = session.getState();
						if (
							current.scopeEpoch !== pickScopeEpoch ||
							current.accessPhase !== "authorized" ||
							!current.canEdit
						)
							return;
						if (!verdict.ok) {
							projectToast(
								"warning",
								"Couldn't attach this file",
								verdict.error,
							);
							return;
						}
						commitSingleAssetValue(propsRef.current, asset.id);
					});
				}}
				onUploadStart={(file, pickedKind) => {
					if (isMediaKind(pickedKind)) {
						startUpload(slotKey, pickedKind, file);
					}
				}}
			/>
		</div>
	);
}

// ── Shared pieces ────────────────────────────────────────────────

/** The empty-slot affordance: a dashed "Attach" button that opens the picker. */
function AttachButton({
	label,
	onClick,
}: {
	label: string;
	onClick: () => void;
}) {
	return (
		<Button
			type="button"
			variant="ghost"
			onClick={onClick}
			className="nova-add-slot self-start"
		>
			<Icon icon={tablerPaperclip} className="size-4" />
			{label}
		</Button>
	);
}

/**
 * A staged slot upload: kind glyph + filename with a live progress bar
 * and a cancel, or, after a failure, the error with a dismiss. The chip
 * is pure session state (`stagedUploads`); nothing it shows is in the
 * doc, which is exactly the contract: the doc gets the reference only
 * when the upload confirms.
 */
function StagedUploadChip({
	upload,
	onCancel,
	onDismiss,
}: {
	upload: StagedUpload;
	onCancel: () => void;
	onDismiss: () => void;
}) {
	const meta = ASSET_KIND_META[upload.kind];
	const status = upload.status;
	const failed = status.state === "error";
	return (
		<div
			role={failed ? "alert" : "status"}
			aria-live={failed ? undefined : "polite"}
			aria-atomic="true"
			className={`flex min-h-11 gap-2 self-start rounded-lg border bg-nova-surface p-1 ${
				failed ? "border-nova-rose/40" : "border-nova-border"
			} ${failed ? "max-w-md items-start" : "max-w-72 items-center"}`}
		>
			<span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-nova-deep">
				<Icon
					icon={meta.icon}
					className={`size-4 ${failed ? "text-nova-rose" : "text-nova-text-muted"}`}
				/>
			</span>
			<div className="min-w-0 flex-1">
				<p className="text-[13px] leading-snug text-nova-text [overflow-wrap:anywhere]">
					{upload.filename}
				</p>
				{status.state === "uploading" ? (
					<div
						role="progressbar"
						aria-label={`Uploading ${upload.filename}`}
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(status.progress * 100)}
						className="mt-1 h-1 w-full min-w-20 overflow-hidden rounded-full bg-nova-deep"
					>
						<div
							className="h-full rounded-full bg-nova-violet transition-[width]"
							style={{ width: `${status.progress * 100}%` }}
						/>
					</div>
				) : (
					// The complete actionable error stays visible inline. A tooltip-only
					// message is unavailable to touch users and easy to miss by keyboard.
					<p className="mt-1 text-sm leading-snug text-nova-rose">
						{status.message}
					</p>
				)}
			</div>
			<SimpleTooltip content={failed ? "Dismiss" : "Cancel upload"}>
				<Button
					type="button"
					variant="ghost-destructive"
					size="icon"
					onClick={failed ? onDismiss : onCancel}
					aria-label={
						failed
							? `Dismiss failed upload of ${upload.filename}`
							: `Cancel upload of ${upload.filename}`
					}
					className="shrink-0"
				>
					<Icon icon={tablerX} className="size-4" />
				</Button>
			</SimpleTooltip>
		</div>
	);
}

/** A filled slot: thumbnail + name, opening a preview popover, with replace/remove. */
function AssetChip({
	kind,
	assetId,
	editable,
	onReplace,
	onRemove,
	removalLabel,
}: {
	kind: MediaKind;
	assetId: IconRef;
	editable: boolean;
	onReplace: () => void;
	onRemove: () => void;
	removalLabel?: string | null;
}) {
	const meta = ASSET_KIND_META[kind];
	// Controls name themselves by kind; the enclosing group's aria-label
	// supplies which slot, so "Remove image" needs no slot context inline.
	const noun = meta.label.toLowerCase();
	return (
		<div className="flex min-h-11 items-center gap-1 self-start rounded-lg border border-nova-border bg-nova-surface p-1">
			<Popover>
				<PopoverTrigger
					render={<Button variant="ghost" />}
					aria-label={`Preview ${noun}`}
				>
					<ThumbBox kind={kind} assetId={assetId} />
					<span className="text-[13px]">{meta.label}</span>
				</PopoverTrigger>
				<PopoverContent
					side="top"
					sideOffset={6}
					className="w-auto max-w-xs p-3"
				>
					<AssetPreview kind={kind} assetId={assetId} />
				</PopoverContent>
			</Popover>

			{editable && (
				<>
					<SimpleTooltip content={`Replace ${noun}`}>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							onClick={onReplace}
							aria-label={`Replace ${noun}`}
						>
							<Icon icon={tablerReplace} className="size-4" />
						</Button>
					</SimpleTooltip>
					{removalLabel !== null && (
						<SimpleTooltip content={removalLabel ?? `Remove ${noun}`}>
							<Button
								type="button"
								variant="ghost-destructive"
								size="icon"
								onClick={onRemove}
								aria-label={removalLabel ?? `Remove ${noun}`}
							>
								<Icon icon={tablerTrash} className="size-4" />
							</Button>
						</SimpleTooltip>
					)}
				</>
			)}
		</div>
	);
}

/** Compact thumbnail: image bitmap, or a kind glyph for audio/video. */
function ThumbBox({ kind, assetId }: { kind: MediaKind; assetId: IconRef }) {
	if (kind === "image") {
		return (
			<ProjectMediaImage
				assetId={assetId}
				alt=""
				className="size-9 rounded-md object-cover"
			/>
		);
	}
	return (
		<span className="flex size-9 items-center justify-center rounded-md bg-nova-deep">
			<Icon
				icon={ASSET_KIND_META[kind].icon}
				className="size-4 text-nova-text-muted"
			/>
		</span>
	);
}

/** Larger preview inside the popover: image bitmap or a native player. */
function AssetPreview({
	kind,
	assetId,
}: {
	kind: MediaKind;
	assetId: IconRef;
}) {
	if (kind === "image") {
		return (
			<ProjectMediaImage
				assetId={assetId}
				alt=""
				className="max-h-48 w-full rounded-lg object-contain"
			/>
		);
	}
	if (isBuiltinIconRef(assetId)) return null;
	if (kind === "audio") {
		// A native `<audio>` player has no intrinsic width, so `w-full` collapses
		// it to 0 inside the shrink-to-fit popover (an `<img>` escapes this because
		// its bitmap gives the popover a width to resolve against). A definite
		// width gives the control bar room to render instead of an empty popover.
		return <ProjectMediaAudio assetId={assetId} controls className="w-72" />;
	}
	return (
		<ProjectMediaVideo
			assetId={assetId}
			controls
			className="max-h-48 w-full rounded-lg"
		/>
	);
}
