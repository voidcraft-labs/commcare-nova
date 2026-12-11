// lib/domain/mediaRefs.ts
//
// The single walk that enumerates every media `MediaAssetId` a blueprint
// references. One source of truth for "which assets does this app
// use," consumed by:
//
//  - the compile / upload manifest loader at
//    `lib/media/manifest.ts::resolveMediaManifest` — loads exactly the
//    referenced assets (rows + optional bytes) into the emission
//    manifest;
//  - the validator's media asset-context rules under
//    `lib/commcare/validator/rules/media/` — walks each reference site
//    by location, asserting the resolved asset's existence, ready
//    status, and kind-vs-slot fit.
//
// The hierarchical walk (modules → forms → fields, with container
// recursion) is load-bearing: every reference site carries its
// owning uuids + display names so the validator can emit a "fix
// this exact slot" error and the SA tool surface can address the
// carrier directly. `collectAssetRefs` keeps the flat-set return
// shape for the manifest loader via a thin wrapper over the typed
// walker — one walk, two consumers.
//
// Carrier scope intentionally OMITS:
//   - `field.required_msg_media` — commcare-core's `XFormParser::parseBind`
//     reads the `required` condition but no `requiredMsg` attribute, so a
//     per-question custom required MESSAGE has no on-device carrier. (Case
//     SEARCH prompts do support `required_msg` via formplayer's
//     `DisplayElement`, but that's a separate surface Nova doesn't model.)
//
// `caseListMenuItem.icon` / `audioLabel` are walked wherever the module holds
// the entry: CCHQ emits the case list menu command they land on exactly then.
// The `always` arm's `caseListRegistrationForm.icon` / `audioLabel` are walked
// wherever the module holds that arm: they land on its Register action.
// The optional lookup button image is also a Project asset, carried by the
// Android companion lookup on the short case-list detail.

import { produce } from "immer";
import type { BlueprintDoc, PersistableDoc } from "./blueprint";
import { type IconRef, isBuiltinIconRef } from "./builtinIcons";
import { type Field, isContainer } from "./fields";
import {
	caseImageMapAssets,
	caseListColumnTextShows,
	dormantRegistrationMedia,
	type Module,
} from "./modules";
import {
	MEDIA_ROLE_KIND,
	MEDIA_ROLES,
	type Media,
	type MediaAssetId,
	type MediaRole,
	type RetainedFormMediaRole,
	retainedFormMediaRoleSchema,
} from "./multimedia";
import type { NavigationMedia } from "./navigationMedia";
import type { Uuid } from "./uuid";

/**
 * Which kind a media reference's carrier slot expects. The validator's
 * `mediaKindMatches` rule uses this to assert the resolved asset's
 * `mimeType` falls in the matching MIME partition. Menu-style carriers
 * (`module.icon`, `form.icon`, `blueprintDoc.logo`, image-map mapping)
 * bake the slot kind into the location variant directly; per-question
 * Media bundles report the slot kind they were drawn from
 * (`media.image` → `"image"`, etc.).
 */
export type MediaSlotKind = "image" | "audio" | "video";

/**
 * The Media bundle's role keys (`MEDIA_ROLES`); their order is also the
 * order the walker emits per-bundle references. A role's slot expects the
 * kind `MEDIA_ROLE_KIND` names: an inline video is a video.
 */
const MEDIA_BUNDLE_KEYS: ReadonlyArray<MediaRole> = MEDIA_ROLES;

/**
 * Which field-level Media bundle a reference came from. Mirrors the
 * field schema keys (`label_media`, `help_media`): the two message slots
 * a CommCare runtime draws media for. A hint, a validation message and a
 * group's or repeat's label carry no media (`fields/base.ts`), and
 * `required_msg_media` is deliberately absent.
 */
export type FieldMediaBundleKey =
	| "label_media"
	| "help_media"
	| RetainedFormMediaRole;

/**
 * Where a media reference lives in the blueprint. The discriminator
 * is structural — each variant carries the uuids + display names a
 * validator error needs to point at the carrier without the rule
 * re-walking the doc. Per-message-slot variants on fields share one
 * shape (`field_media_bundle`) discriminated by `bundleKey`, since
 * the slot mechanic is the same across them and the bundleKey
 * already encodes the message-slot identity.
 */
export type MediaRefLocation = {
	readonly language?: string;
	readonly formerLanguage?: true;
	readonly translationOverride?: true;
	readonly iconPackagedByLogo?: true;
	/** A file a menu's saved Register block names while the menu does not
	 *  show it (`modules.ts::dormantRegistrationMedia` keeps the block from
	 *  being emitted). Only {@link walkAuthoredAssetRefs} yields these. */
	readonly keptNotShown?: true;
} & (
	| { readonly kind: "app_logo" }
	| {
			readonly kind: "module_icon";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
	  }
	| {
			readonly kind: "module_audio_label";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
	  }
	| {
			readonly kind: "case_list_icon";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
	  }
	| {
			readonly kind: "case_list_audio_label";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
	  }
	| {
			readonly kind: "case_list_lookup_icon";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
	  }
	| {
			readonly kind: "case_list_registration_icon";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
	  }
	| {
			readonly kind: "case_list_registration_audio_label";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
	  }
	| {
			readonly kind: "form_icon";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
			readonly formUuid: Uuid;
			readonly formName: string;
	  }
	| {
			readonly kind: "form_audio_label";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
			readonly formUuid: Uuid;
			readonly formName: string;
	  }
	| {
			readonly kind: "field_media_bundle";
			readonly bundleKey: FieldMediaBundleKey;
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
			readonly formUuid: Uuid;
			readonly formName: string;
			readonly fieldUuid: Uuid;
			readonly fieldId: string;
	  }
	| {
			readonly kind: "option_media";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
			readonly formUuid: Uuid;
			readonly formName: string;
			readonly fieldUuid: Uuid;
			readonly fieldId: string;
			readonly optionUuid: Uuid;
			readonly optionValue: string;
	  }
	| {
			readonly kind: "image_map_mapping";
			readonly moduleUuid: Uuid;
			readonly moduleName: string;
			readonly columnUuid: Uuid;
			readonly columnHeader: string;
			readonly rowIndex: number;
			readonly rowValue: string;
	  }
);

/**
 * One media reference site: the asset it points at, the slot kind
 * the carrier expects (so the kind rule can compare against MIME),
 * and the location info a validator error needs to point at the
 * exact carrier.
 *
 * Uploaded references are strict `MediaAssetId`; the menu-icon carriers
 * (module, form, case list menu item, Register button) may instead hold a
 * closed `BuiltinIconRef`. `IconRef` is exactly that union
 * and is therefore the complete type of a walked carrier identity.
 */
export interface AssetRef {
	readonly assetId: IconRef;
	readonly slotKind: MediaSlotKind;
	/** The role a field's or a choice's `Media` bundle holds it in, where it
	 *  sits in one: the slot's key, which `slotKind` alone does not name
	 *  (an inline video and a video are both videos). */
	readonly role?: MediaRole;
	readonly location: MediaRefLocation;
}

function* menuFiles(
	carrier: NavigationMedia | undefined,
	icon: MediaRefLocation,
	audio: MediaRefLocation,
): Generator<AssetRef> {
	if (!carrier) return;
	if (carrier.icon)
		yield { assetId: carrier.icon, slotKind: "image", location: icon };
	if (carrier.audioLabel)
		yield { assetId: carrier.audioLabel, slotKind: "audio", location: audio };
	for (const [rows, formerLanguage] of [
		[carrier.mediaByLanguage, false],
		[carrier.mediaByFormerCode, true],
	] as const) {
		for (const [language, slots] of Object.entries(rows ?? {})) {
			const place = {
				language,
				...(formerLanguage && { formerLanguage: true as const }),
			};
			if (slots.icon && slots.icon !== "blank")
				yield {
					assetId: slots.icon,
					slotKind: "image",
					location: { ...icon, ...place },
				};
			if (slots.audioLabel && slots.audioLabel !== "blank")
				yield {
					assetId: slots.audioLabel,
					slotKind: "audio",
					location: { ...audio, ...place },
				};
		}
	}
	for (const [language, slots] of Object.entries(
		carrier.mediaByLanguage ?? {},
	)) {
		if (slots.iconOverride)
			yield {
				assetId: slots.iconOverride,
				slotKind: "image",
				location: {
					...icon,
					language,
					translationOverride: true,
					...(slots.iconPackagedByLogo && {
						iconPackagedByLogo: true as const,
					}),
				},
			};
		if (slots.audioLabelOverride)
			yield {
				assetId: slots.audioLabelOverride,
				slotKind: "audio",
				location: { ...audio, language, translationOverride: true },
			};
	}
}

/**
 * Yield every media reference in the doc, in canonical (module →
 * form → field) walk order. Container fields recurse depth-first so
 * a reference inside a group inside a repeat surfaces with its full
 * field ancestry resolved.
 *
 * The walker carries the doc-level invariant that fields are addressed
 * by uuid: a `fieldOrder` entry whose uuid doesn't resolve to a field
 * is skipped silently (matches the defensive shape of every other doc
 * walker in this package — partial-reducer states must not crash the
 * iterator).
 */
export function* walkAssetRefs(doc: BlueprintDoc): Generator<AssetRef> {
	if (doc.logo) {
		yield {
			assetId: doc.logo,
			slotKind: "image",
			location: { kind: "app_logo" },
		};
	}

	for (const moduleUuid of doc.moduleOrder) {
		const mod = doc.modules[moduleUuid];
		if (!mod) continue;
		const moduleName = mod.name;

		const menu = { moduleUuid, moduleName };
		yield* menuFiles(
			mod,
			{ kind: "module_icon", ...menu },
			{ kind: "module_audio_label", ...menu },
		);
		yield* menuFiles(
			mod.caseListMenuItem,
			{ kind: "case_list_icon", ...menu },
			{ kind: "case_list_audio_label", ...menu },
		);
		if (mod.caseListRegistrationForm) {
			yield* menuFiles(
				mod.caseListRegistrationForm,
				{ kind: "case_list_registration_icon", ...menu },
				{ kind: "case_list_registration_audio_label", ...menu },
			);
		}
		const dormant = dormantRegistrationMedia(mod, doc.forms);
		if (dormant !== undefined)
			yield* dormantRegistrationFileRefs(dormant.filesByCode, menu, true);
		const lookupIcon = mod.caseListConfig?.deviceLookup?.icon;
		if (lookupIcon !== undefined) {
			yield {
				assetId: lookupIcon,
				slotKind: "image",
				location: { kind: "case_list_lookup_icon", ...menu },
			};
		}
		const columns = mod.caseListConfig?.columns ?? [];
		for (const column of columns) {
			if (!caseListColumnTextShows(column)) continue;
			if (column.kind !== "image-map") continue;
			for (let rowIndex = 0; rowIndex < column.mapping.length; rowIndex++) {
				const row = column.mapping[rowIndex];
				for (const assetId of caseImageMapAssets(row))
					yield {
						assetId,
						slotKind: "image",
						location: {
							kind: "image_map_mapping",
							moduleUuid,
							moduleName,
							columnUuid: column.uuid,
							columnHeader: column.header,
							rowIndex,
							rowValue: row.value ?? `Rule ${rowIndex + 1}`,
						},
					};
			}
		}

		for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
			const form = doc.forms[formUuid];
			if (!form) continue;
			const formName = form.name;

			const formSite = { ...menu, formUuid, formName };
			yield* menuFiles(
				form,
				{ kind: "form_icon", ...formSite },
				{ kind: "form_audio_label", ...formSite },
			);

			// Field walk: traverse `fieldOrder` recursively through
			// containers. Visiting the doc through the order arrays
			// (not `Object.values(doc.fields)`) is what gives every
			// reference its owning module + form uuids.
			yield* walkFormFieldRefs(doc, {
				moduleUuid,
				moduleName,
				formUuid,
				formName,
			});
		}
	}
}

/** Per-form-walk context the inner recursion threads through. */
interface FormWalkContext {
	readonly moduleUuid: Uuid;
	readonly moduleName: string;
	readonly formUuid: Uuid;
	readonly formName: string;
}

/**
 * Walk one form's field tree, yielding every Media-bundle slot ref and
 * per-option media ref. Iterates `fieldOrder[parentUuid]` in document
 * order, descending into container kinds (group, repeat).
 */
function* walkFormFieldRefs(
	doc: BlueprintDoc,
	ctx: FormWalkContext,
): Generator<AssetRef> {
	const stack: Uuid[] = [...(doc.fieldOrder[ctx.formUuid] ?? [])];
	// `stack` is processed in canonical order: shift from the front
	// rather than pop, so siblings yield in document order and the
	// pre-order DFS matches the on-screen reading order.
	while (stack.length > 0) {
		const fieldUuid = stack.shift();
		if (!fieldUuid) break;
		const field = doc.fields[fieldUuid];
		if (!field) continue;

		yield* walkFieldMediaSlots(field, fieldUuid, ctx);
		yield* walkFieldOptionMedia(field, fieldUuid, ctx);

		if (isContainer(field)) {
			// Prepend children to maintain pre-order DFS through the
			// document-ordered subtree.
			const children = doc.fieldOrder[fieldUuid] ?? [];
			stack.unshift(...children);
		}
	}
}

/**
 * Per-field media-bundle slot walk. Each `Field` arm independently
 * declares which of the two bundle keys it carries — `label_media`
 * is on every visible non-container arm via `fieldBaseSchema`, and
 * `help_media` on the input arms. The reads below use per-key `in`-narrowing so
 * TypeScript types `field[<key>]` directly off the schema arms — no
 * `as` cast — and a future schema rename that drops a bundle key
 * from every arm fails to compile here.
 *
 * Unrolled rather than looped over `FieldMediaBundleKey` because a
 * looped version requires an indexed-access type the discriminated
 * `Field` union doesn't admit without a cast (the two keys have no
 * single common parent arm).
 */
function* walkFieldMediaSlots(
	field: Field,
	fieldUuid: Uuid,
	ctx: FormWalkContext,
): Generator<AssetRef> {
	const fieldId = field.id;
	if ("label_media" in field) {
		yield* yieldBundleSlots(
			field.label_media,
			"label_media",
			fieldUuid,
			fieldId,
			ctx,
		);
	}
	if ("help_media" in field) {
		yield* yieldBundleSlots(
			field.help_media,
			"help_media",
			fieldUuid,
			fieldId,
			ctx,
		);
	}
	for (const role of retainedFormMediaRoleSchema.options) {
		yield* yieldBundleSlots(
			field.retainedMedia?.[role],
			role,
			fieldUuid,
			fieldId,
			ctx,
		);
	}
}

/**
 * Walk the three `Media` slot keys (image / audio / video) on one
 * bundle, yielding one `AssetRef` per non-empty slot. The slot set is
 * hand-coupled: `MEDIA_BUNDLE_KEYS` (here) and `MediaSlotKind`
 * (the slot type) are the single source of truth; adding a slot at
 * the `Media` schema layer requires touching both explicitly.
 */
function* yieldBundleSlots(
	bundle: Media | undefined,
	bundleKey: FieldMediaBundleKey,
	fieldUuid: Uuid,
	fieldId: string,
	ctx: FormWalkContext,
): Generator<AssetRef> {
	if (!bundle) return;
	for (const ref of bundleFiles(bundle)) {
		yield {
			slotKind: ref.slotKind,
			role: ref.role,
			assetId: ref.assetId,
			location: {
				kind: "field_media_bundle",
				bundleKey,
				...ctx,
				fieldUuid,
				fieldId,
				...(ref.language && { language: ref.language }),
			},
		};
	}
}

/** The stored role is walked even when another language supplies the same file.
 * Manifest collection deduplicates by asset; editing and deletion keep each site. */
function* bundleFiles(bundle: Media) {
	for (const role of MEDIA_BUNDLE_KEYS) {
		const assetId = bundle[role];
		if (assetId)
			yield {
				role,
				slotKind: MEDIA_ROLE_KIND[role],
				assetId,
				language: undefined,
			};
	}
	for (const [language, values] of Object.entries(
		bundle.mediaByLanguage ?? {},
	)) {
		for (const role of MEDIA_BUNDLE_KEYS) {
			const assetId = values[role];
			if (assetId)
				yield { role, slotKind: MEDIA_ROLE_KIND[role], assetId, language };
		}
	}
}

/**
 * Per-option media walk for select-shaped fields. Discriminator-
 * narrowed on `field.kind` and the inline source discriminator so option
 * UUIDs, values, and media are read from the one canonical carrier.
 */
function* walkFieldOptionMedia(
	field: Field,
	fieldUuid: Uuid,
	ctx: FormWalkContext,
): Generator<AssetRef> {
	if (field.kind !== "single_select" && field.kind !== "multi_select") return;
	if (field.optionsSource.kind !== "inline") return;
	for (const option of field.optionsSource.options) {
		const media = option.media;
		if (!media) continue;
		for (const ref of bundleFiles(media)) {
			yield {
				slotKind: ref.slotKind,
				role: ref.role,
				assetId: ref.assetId,
				location: {
					kind: "option_media",
					...ctx,
					fieldUuid,
					fieldId: field.id,
					optionUuid: option.uuid,
					optionValue: option.value,
					...(ref.language && { language: ref.language }),
				},
			};
		}
	}
}

/** The files HQ's content import references, including a logo used in a form or menu. */
export function bulkUploadAssetIds(doc: BlueprintDoc): Set<IconRef> {
	const carried = new Set<IconRef>();
	for (const ref of walkAssetRefs(doc))
		if (carriesViaBulkUpload(ref.location)) carried.add(ref.assetId);
	return carried;
}

/** The files a menu's saved Register block names, one reference per file. */
function* dormantRegistrationFileRefs(
	filesByCode: NonNullable<Module["dormantRegistrationMedia"]>["filesByCode"],
	menu: { readonly moduleUuid: Uuid; readonly moduleName: string },
	shown: boolean,
): Generator<AssetRef> {
	const state = shown ? {} : { keptNotShown: true as const };
	for (const [code, files] of Object.entries(filesByCode)) {
		if (files.icon)
			yield {
				assetId: files.icon,
				slotKind: "image",
				location: {
					kind: "case_list_registration_icon",
					...menu,
					language: code,
					...state,
				},
			};
		if (files.audioLabel)
			yield {
				assetId: files.audioLabel,
				slotKind: "audio",
				location: {
					kind: "case_list_registration_audio_label",
					...menu,
					language: code,
					...state,
				},
			};
	}
}

/**
 * Collect the de-duplicated set of every media `MediaAssetId` referenced
 * anywhere in the blueprint — a thin wrapper over `walkAssetRefs` for
 * consumers (the manifest loader) that need only the asset ids.
 *
 * Returns plain asset-id strings (the doc carries `MediaAssetId` as a plain
 * string — the brand is compile-time only). The caller re-brands when
 * keying the resolved manifest.
 */
export function collectAssetRefs(doc: BlueprintDoc): Set<IconRef> {
	const ids = new Set<IconRef>();
	for (const ref of walkAssetRefs(doc)) {
		ids.add(ref.assetId);
	}
	return ids;
}

/**
 * Every asset id PRESENT in the doc: the ids of {@link walkAuthoredAssetRefs},
 * a superset of {@link collectAssetRefs}. Carriers that do not render today
 * (image-map rows on fully off-screen, unsorted saved columns; a menu's saved
 * Register files while `modules.ts::dormantRegistrationMedia` keeps them
 * from being emitted) are left out
 * of emission, so the validator and manifest rightly ignore them, but they
 * PERSIST in the doc and {@link remapAssetRefs} rewrites them ungated. A move
 * must copy and repoint them too, or making the carrier active later would
 * surface a dangling cross-Project ref. This is the move's (and the reverse
 * index's) collection basis; the gated `collectAssetRefs` stays the emit and
 * validate basis.
 */
export function collectAuthoredAssetRefs(doc: BlueprintDoc): Set<IconRef> {
	const ids = new Set<IconRef>();
	for (const ref of walkAuthoredAssetRefs(doc)) ids.add(ref.assetId);
	return ids;
}

/**
 * The doc's PRESENT asset ids MINUS the built-in `nova-icon:` slugs — i.e. the
 * ids that resolve to a real Postgres/GCS asset. The single home for the "real
 * (non-built-in) refs" idiom shared by the reverse-index sync and the
 * cross-Project move (which copy + re-tenant only real assets; built-ins are
 * shared and row-less, so they must never reach the reverse index or a copy).
 * Built on {@link collectAuthoredAssetRefs} so a dormant-but-present ref is still
 * indexed (deletion guard) and carried by a move.
 */
export function collectRealAssetRefs(doc: BlueprintDoc): MediaAssetId[] {
	return [...collectAuthoredAssetRefs(doc)].filter(
		(id): id is MediaAssetId => !isBuiltinIconRef(id),
	);
}

/**
 * Yield every authored reference, including carriers that are currently
 * dormant and therefore omitted from CommCare emission. This is the canonical
 * persistence walk used by reverse-index admission, deletion, and Project
 * moves. The emitted-only {@link walkAssetRefs} remains the manifest/validator
 * walk.
 */
export function* walkAuthoredAssetRefs(doc: BlueprintDoc): Generator<AssetRef> {
	yield* walkAssetRefs(doc);
	for (const moduleUuid of doc.moduleOrder) {
		const mod = doc.modules[moduleUuid];
		if (!mod) continue;
		const moduleName = mod.name;
		// The menu's saved Register files stay in the document while something
		// keeps them from being emitted (the menu mounts a Register action of
		// its own or offers a registration form); the emitted walk yields them
		// only while they are emitted. Removing the block's form removes the
		// block (`mutations/helpers.ts::dropCaseListRegistrationsNaming`).
		const stored = mod.dormantRegistrationMedia;
		if (
			stored !== undefined &&
			dormantRegistrationMedia(mod, doc.forms) === undefined
		)
			yield* dormantRegistrationFileRefs(
				stored.filesByCode,
				{ moduleUuid, moduleName },
				false,
			);
		for (const column of mod.caseListConfig?.columns ?? []) {
			if (column.kind !== "image-map" || caseListColumnTextShows(column)) {
				continue;
			}
			for (let rowIndex = 0; rowIndex < column.mapping.length; rowIndex++) {
				const row = column.mapping[rowIndex];
				for (const assetId of caseImageMapAssets(row))
					yield {
						assetId,
						slotKind: "image",
						location: {
							kind: "image_map_mapping",
							moduleUuid,
							moduleName,
							columnUuid: column.uuid,
							columnHeader: column.header,
							rowIndex,
							rowValue: row.value ?? `Rule ${rowIndex + 1}`,
						},
					};
			}
		}
	}
}

/**
 * Rewrite every media `MediaAssetId` the blueprint references through `idMap`,
 * returning a new doc (the input is untouched). An id absent from the map —
 * a built-in `nova-icon:` ref, or any id the caller chose not to remap — is
 * left exactly as-is, so a partial map only touches the ids it names.
 *
 * The WRITE counterpart of {@link walkAssetRefs}: it must touch every slot the
 * walk reads, or a moved app would keep a stale ref the walk still surfaces.
 * Tests compare an explicitly authored carrier fixture with an independent
 * whole-document identity substitution; a newly introduced carrier needs its
 * own fixture witness. The single consumer is the
 * cross-Project move (`lib/db/moveAppToProject.ts`), which copies an app's
 * referenced assets into the destination Project and repoints the blueprint at
 * the copies — built-ins (shared, Project-agnostic) are never copied, so they
 * never appear in `idMap` and fall through unchanged.
 *
 * Unlike the walk, fields are visited flat (`doc.fields`) rather than through
 * `fieldOrder`: ancestry is irrelevant to an id rewrite, and rewriting a field
 * that's momentarily unreachable from the order arrays still can't leave a
 * stale ref behind. `produce` keeps untouched subtrees structurally identical.
 */
export function remapAssetRefs(
	doc: PersistableDoc,
	idMap: ReadonlyMap<MediaAssetId, MediaAssetId>,
): PersistableDoc {
	if (idMap.size === 0) return doc;
	const remapUploaded = (id: MediaAssetId): MediaAssetId => idMap.get(id) ?? id;
	const remapIcon = (id: IconRef): IconRef =>
		isBuiltinIconRef(id) ? id : remapUploaded(id);
	const remapNavigation = <Icon extends IconRef>(
		carrier: NavigationMedia<Icon> | undefined,
	) => {
		if (!carrier) return;
		if (carrier.icon) carrier.icon = remapIcon(carrier.icon) as Icon;
		if (carrier.audioLabel)
			carrier.audioLabel = remapUploaded(carrier.audioLabel);
		for (const slots of Object.values(carrier.mediaByLanguage ?? {})) {
			if (slots.iconOverride)
				slots.iconOverride = remapIcon(slots.iconOverride) as Icon;
			if (slots.audioLabelOverride)
				slots.audioLabelOverride = remapUploaded(slots.audioLabelOverride);
		}
		for (const slots of [
			...Object.values(carrier.mediaByLanguage ?? {}),
			...Object.values(carrier.mediaByFormerCode ?? {}),
		]) {
			if (slots.icon && slots.icon !== "blank")
				slots.icon = remapIcon(slots.icon) as Icon;
			if (slots.audioLabel && slots.audioLabel !== "blank")
				slots.audioLabel = remapUploaded(slots.audioLabel);
		}
	};
	return produce(doc, (draft) => {
		for (const placement of draft.appSettings.retainedMediaPlacements ?? [])
			placement.asset = remapUploaded(placement.asset);
		if (draft.logo) draft.logo = remapUploaded(draft.logo);

		for (const moduleUuid of draft.moduleOrder) {
			const mod = draft.modules[moduleUuid];
			if (!mod) continue;
			remapNavigation(mod);
			remapNavigation(mod.caseListMenuItem);
			const lookup = mod.caseListConfig?.deviceLookup;
			if (lookup?.icon !== undefined) lookup.icon = remapIcon(lookup.icon);
			if (mod.caseListRegistrationForm)
				remapNavigation(mod.caseListRegistrationForm);
			for (const files of Object.values(
				mod.dormantRegistrationMedia?.filesByCode ?? {},
			)) {
				if (files.icon) files.icon = remapIcon(files.icon);
				if (files.audioLabel)
					files.audioLabel = remapUploaded(files.audioLabel);
			}
			for (const column of mod.caseListConfig?.columns ?? []) {
				if (column.kind !== "image-map") continue;
				for (const row of column.mapping) {
					if (row.assetId !== undefined) row.assetId = remapIcon(row.assetId);
					for (const [code, image] of Object.entries(row.filesByCode ?? {}))
						if (
							row.filesByCode &&
							typeof image === "string" &&
							image !== "blank"
						)
							row.filesByCode[code] = remapIcon(image);
					for (const files of Object.values(row.imageOverrides ?? {}))
						for (const [code, image] of Object.entries(files))
							if (typeof image === "string") files[code] = remapIcon(image);
				}
			}
		}

		for (const form of Object.values(draft.forms)) {
			remapNavigation(form);
		}

		for (const field of Object.values(draft.fields)) {
			remapFieldMedia(field, remapUploaded);
		}
	});
}

/** Rewrite the media ids on one field's message bundles + select options. */
function remapFieldMedia(
	field: Field,
	remap: (id: MediaAssetId) => MediaAssetId,
): void {
	if ("label_media" in field) remapMediaBundle(field.label_media, remap);
	if ("help_media" in field) remapMediaBundle(field.help_media, remap);
	for (const bundle of Object.values(field.retainedMedia ?? {}))
		remapMediaBundle(bundle, remap);
	if (
		(field.kind === "single_select" || field.kind === "multi_select") &&
		field.optionsSource.kind === "inline"
	) {
		for (const option of field.optionsSource.options) {
			remapMediaBundle(option.media, remap);
		}
	}
}

/** Rewrite every role's slot on one `Media` bundle in place. */
function remapMediaBundle(
	bundle: Media | undefined,
	remap: (id: MediaAssetId) => MediaAssetId,
): void {
	if (!bundle) return;
	for (const values of [
		bundle,
		...Object.values(bundle.mediaByLanguage ?? {}),
	]) {
		for (const role of MEDIA_BUNDLE_KEYS) {
			const assetId = values[role];
			if (assetId && !isBuiltinIconRef(assetId)) values[role] = remap(assetId);
		}
	}
}

/**
 * Whether a carrier's bytes reach the device through CommCare HQ's bulk
 * multimedia upload. HQ matches each uploaded file against the app's
 * FORM and MENU media references only — `ApplicationMediaMixin.all_media`
 * leaves app-level media (the logo) out of that set — so an app-level
 * carrier's file is left out of the bulk ZIP, and an image it shares with
 * another carrier still uploads for that carrier. Every other carrier
 * (module/form menu media, field and option media, case-list detail
 * images) DOES carry.
 *
 * The single home for that one CommCare fact: the ZIP a publish uploads
 * and the import file's `multimedia.zip` both filter by it. Today only the
 * app logo is app-level; when CommCare adds another app-level surface,
 * this is the one place to teach.
 */
export function carriesViaBulkUpload(location: MediaRefLocation): boolean {
	return location.kind !== "app_logo";
}

/**
 * Render a media reference's carrier into a human-readable phrase that
 * names the slot + the entity it lives on, in the authoring layer's own
 * nouns (module / form / field / option / logo — never wire vocabulary).
 * The single carrier-naming describer: the deletion-refusal message
 * (`lib/media/assetDeletion.ts`) and the upload-attach warning
 * (`lib/media/uploadOutcome.ts`) both read it, so the same carrier reads
 * the same way everywhere. The validator's `describeLocation` is a
 * separate, location-only variant (it has no `slotKind` and deliberately
 * says "media", not the specific kind, since its job is to flag a
 * wrong-kind asset).
 *
 * The `switch` is exhaustive over `MediaRefLocation.kind`; a new carrier
 * variant fails to compile here until it's described.
 */
export function describeCarrier(ref: AssetRef): string {
	const description = carrierName(ref);
	return ref.location.language
		? `${description} (${ref.location.language})`
		: description;
}

function carrierName(ref: AssetRef): string {
	const loc = ref.location;
	switch (loc.kind) {
		case "app_logo":
			return "the app logo";
		case "module_icon":
			return `the icon on module "${loc.moduleName}"`;
		case "module_audio_label":
			return `the audio label on module "${loc.moduleName}"`;
		case "case_list_icon":
			return `the case-list icon on module "${loc.moduleName}"`;
		case "case_list_audio_label":
			return `the case-list audio label on module "${loc.moduleName}"`;
		case "case_list_lookup_icon":
			return `the lookup button icon on module "${loc.moduleName}"`;
		case "case_list_registration_icon":
		case "case_list_registration_audio_label":
			return loc.keptNotShown
				? `the Register files from CommCare HQ that ${loc.moduleName}'s case list keeps and does not show now`
				: `the Register button on ${loc.moduleName}'s case list`;
		case "form_icon":
			return `the icon on form "${loc.formName}" (module "${loc.moduleName}")`;
		case "form_audio_label":
			return `the audio label on form "${loc.formName}" (module "${loc.moduleName}")`;
		case "field_media_bundle":
			return `the ${ref.role === "videoInline" ? "inline video" : ref.slotKind} on field "${loc.fieldId}"'s ${bundleSlotLabel(loc.bundleKey)} (form "${loc.formName}")`;
		case "option_media":
			return `the ${ref.slotKind} on option "${loc.optionValue}" of field "${loc.fieldId}" (form "${loc.formName}")`;
		case "image_map_mapping":
			return `the image-map row "${loc.rowValue}" in column "${loc.columnHeader}" (module "${loc.moduleName}")`;
	}
}

/** Friendly label for a field message-bundle key, for `describeCarrier`. */
function bundleSlotLabel(bundleKey: FieldMediaBundleKey): string {
	switch (bundleKey) {
		case "label_media":
			return "label";
		case "help_media":
			return "help";
		case "constraintMsg":
			return "validation message";
		case "add-empty-caption":
			return "first repeat button";
		case "add-caption":
			return "repeat button";
		default:
			return bundleKey;
	}
}

/**
 * Adapt a `PersistableDoc` (the on-disk shape, no derived `fieldParent`) into
 * the `BlueprintDoc` the asset walk types against. `walkAssetRefs` traverses
 * only `logo` / `moduleOrder` / `modules` / `formOrder` / `forms` / `fields` /
 * case-list columns — never `fieldParent` — so an empty stand-in is sound, and
 * this avoids rebuilding the field-parent reverse index just to read media refs
 * off a persisted blueprint. The single home for that contract, so the two
 * server callers (the reverse-index sync on save, the delete guard's carrier
 * walk) can't each hand-cast it and drift on whether the cast is safe.
 */
export function asWalkableDoc(doc: PersistableDoc): BlueprintDoc {
	return { ...doc, fieldParent: {} } as BlueprintDoc;
}
