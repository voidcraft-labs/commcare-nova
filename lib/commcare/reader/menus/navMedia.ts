/**
 * Read the image and spoken name of each navigation carrier. Effective files
 * determine the shared value. Sparse entries keep the worker-visible fallback
 * of both the full app and installations limited to selected languages.
 */

import { type Element, isTag } from "domhandler";
import { textContent } from "domutils";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	effectiveAppLocalization,
	type MediaKind,
} from "@/lib/domain";
import { type IconRef, isBuiltinIconRef } from "@/lib/domain/builtinIcons";
import { languageWireCodeSchema } from "@/lib/domain/localization";
import {
	mediaSiteKey,
	type RetainedMediaPlacement,
} from "@/lib/domain/mediaPlacement";
import { type MediaAssetId, mediaAssetIdSchema } from "@/lib/domain/multimedia";
import {
	androidNavigationMediaPath,
	isMountedNavigationAddress,
	isNavigationIconAddress,
	isRelativeNavigationIconAddress,
	isRetainedNavigationAudioAddress,
	isRetainedNavigationIconAddress,
	isUnmappedNavigationRecording,
	isUnresolvedNavigationIconAddress,
	type NavigationMedia,
	navigationAudioAddress,
	navigationIconAddress,
	navigationMediaOverride,
	storedNavigationFile,
} from "@/lib/domain/navigationMedia";
import { ordinaryAssetInInstallation } from "@/lib/domain/navigationPackaging";
import {
	NO_ENTRIES,
	recordFromEntries,
	recordWithValue,
} from "@/lib/domain/records";
import type { HqPlace } from "@/lib/publish/hqFindings";
import { readLocaleValueAsCore } from "../../localeFile";
import { addCaseDetailFiles } from "../../multimedia/hqFileReferences";
import { keyAsVariable } from "../../suite/case-list/keyVariable";
import { uploadedLogoPaths } from "../../targetLogoRefs";
import { chargeWork } from "../../workMeter";
import { applicationReading, type HeldTranslationKey } from "../appShell";
import { withCandidate } from "../candidate";
import {
	account,
	type Claim,
	defineClaims,
	derived,
	refuse,
	take,
} from "../claims";
import {
	type DraftModule,
	draftFormAtSource,
	type ReadContext,
} from "../context";
import {
	generatedKeyOwner,
	type MediaKeyReading,
} from "../generatedTranslationKeys";
import { compareCodePoints } from "../hqText";
import { isJsonObject, type JsonCursor, pointerToken } from "../jsonCursor";
import {
	mediaPlacementCandidates,
	recordMediaPlacementCandidate,
} from "../mediaPlacementCandidates";
import type { PendingMedia, ReaderMediaResolution } from "../types";

const M = "menus-and-case-lists";
const F = "forms-and-case-writes";

/** The classes whose two maps this reader reads. */
type MediaClass =
	| "Module"
	| "AdvancedModule"
	| "ShadowModule"
	| "Form"
	| "AdvancedForm"
	| "ShadowForm"
	| "CaseList"
	| "CaseListForm";

interface ClassClaims {
	readonly image: Claim<"take">;
	readonly audio: Claim<"take">;
	readonly imageDiffers: Claim<"take">;
	readonly audioDiffers: Claim<"take">;
	readonly imageForAll: Claim<"derived">;
	readonly audioForAll: Claim<"derived">;
}

function menuClaims(
	cls: "Module" | "AdvancedModule" | "ShadowModule",
): ClassClaims {
	return {
		image: take(
			`${M}/media-image-media-audio-same-asset-in-every-language`,
			`schema:${cls}.media_image`,
		),
		audio: take(
			`${M}/media-image-media-audio-same-asset-in-every-language`,
			`schema:${cls}.media_audio`,
		),
		imageDiffers: take(
			`${M}/media-image-media-audio-differing-by-language`,
			`schema:${cls}.media_image`,
		),
		audioDiffers: take(
			`${M}/media-image-media-audio-differing-by-language`,
			`schema:${cls}.media_audio`,
		),
		imageForAll: derived(
			`${M}/use-default-image-for-all-use-default-audio-for-all`,
			`schema:${cls}.use_default_image_for_all`,
		),
		audioForAll: derived(
			`${M}/use-default-image-for-all-use-default-audio-for-all`,
			`schema:${cls}.use_default_audio_for_all`,
		),
	};
}

function formClaims(cls: "Form" | "AdvancedForm" | "ShadowForm"): ClassClaims {
	return {
		image: take(
			`${F}/media-image-media-audio-same-asset-every-language`,
			`schema:${cls}.media_image`,
		),
		audio: take(
			`${F}/media-image-media-audio-same-asset-every-language`,
			`schema:${cls}.media_audio`,
		),
		imageDiffers: take(
			`${F}/media-image-media-audio-differing-by-language`,
			`schema:${cls}.media_image`,
		),
		audioDiffers: take(
			`${F}/media-image-media-audio-differing-by-language`,
			`schema:${cls}.media_audio`,
		),
		imageForAll: derived(
			`${F}/use-default-image-for-all-use-default-audio-for-all`,
			`schema:${cls}.use_default_image_for_all`,
		),
		audioForAll: derived(
			`${F}/use-default-image-for-all-use-default-audio-for-all`,
			`schema:${cls}.use_default_audio_for_all`,
		),
	};
}

const CLAIMS: Readonly<Record<MediaClass, ClassClaims>> = {
	Module: menuClaims("Module"),
	AdvancedModule: menuClaims("AdvancedModule"),
	ShadowModule: menuClaims("ShadowModule"),
	Form: formClaims("Form"),
	AdvancedForm: formClaims("AdvancedForm"),
	ShadowForm: formClaims("ShadowForm"),
	CaseList: {
		image: take(
			`${M}/module-case-list-media-image-media-audio`,
			"schema:CaseList.media_image",
		),
		audio: take(
			`${M}/module-case-list-media-image-media-audio`,
			"schema:CaseList.media_audio",
		),
		imageDiffers: take(
			`${M}/media-image-media-audio-differing-by-language`,
			"schema:CaseList.media_image",
		),
		audioDiffers: take(
			`${M}/media-image-media-audio-differing-by-language`,
			"schema:CaseList.media_audio",
		),
		imageForAll: derived(
			`${M}/use-default-image-for-all-use-default-audio-for-all`,
			"schema:CaseList.use_default_image_for_all",
		),
		audioForAll: derived(
			`${M}/use-default-image-for-all-use-default-audio-for-all`,
			"schema:CaseList.use_default_audio_for_all",
		),
	},
	CaseListForm: {
		image: take(
			`${M}/case-list-form-media-image-media-audio`,
			"schema:CaseListForm.media_image",
		),
		audio: take(
			`${M}/case-list-form-media-image-media-audio`,
			"schema:CaseListForm.media_audio",
		),
		imageDiffers: take(
			`${M}/media-image-media-audio-differing-by-language`,
			"schema:CaseListForm.media_image",
		),
		audioDiffers: take(
			`${M}/media-image-media-audio-differing-by-language`,
			"schema:CaseListForm.media_audio",
		),
		imageForAll: derived(
			`${M}/use-default-image-for-all-use-default-audio-for-all`,
			"schema:CaseListForm.use_default_image_for_all",
		),
		audioForAll: derived(
			`${M}/use-default-image-for-all-use-default-audio-for-all`,
			"schema:CaseListForm.use_default_audio_for_all",
		),
	},
};

defineClaims(
	"menus.navMedia",
	recordFromEntries(
		Object.entries(CLAIMS).flatMap(([cls, claims]) =>
			Object.entries(claims).map(([name, one]) => [`${name}@${cls}`, one]),
		),
	) as Record<string, Claim>,
);

function isMediaClass(cls: string): cls is MediaClass {
	return Object.hasOwn(CLAIMS, cls);
}

/** The switch that has every language use the default language's file, by map. */
const FOR_ALL = {
	media_image: "use_default_image_for_all",
	media_audio: "use_default_audio_for_all",
} as const;

/**
 * The path each of the app's languages `langs` shows for one stored media map, as CommCare HQ's
 * build writes it (`models/mixins.py::NavMenuItemMediaMixin`) and a device or Web Apps reads it:
 *
 * - the suite references the media only where some language holds a path of its own
 *   (`uses_image`, `uses_audio`, over the strict lookup), so a map no language holds a path in
 *   shows nothing anywhere, whatever other keys it holds;
 * - a language's own `app_strings.txt` holds its own path (`icon_app_string` without
 *   `for_default`, the strict lookup);
 * - the `default` table holds, over the languages in order, the first path the loose lookup
 *   gives (`app_strings.py::create_default_app_strings`, which never lets a blank overwrite a
 *   path): the language's own, else the value under the map's least key
 *   (`_get_media_by_language`, `sorted(media_dict.items())`);
 * - a language with no path of its own shows the `default` table's, because Core loads the
 *   `default` locale under every locale (`Localizer.getLocaleData`);
 * - `forAll` (`use_default_image_for_all`, `use_default_audio_for_all`) has every lookup read
 *   the first language (`app.default_language`).
 *
 * A language that shows nothing maps to `""`. Undefined where the map stores a value that is
 * neither text nor null, which HQ's `DictProperty(StringProperty)` never holds.
 */
export function shownNavMedia(
	stored: unknown,
	forAll: unknown,
	langs: readonly string[],
): Readonly<Record<string, string>> | undefined {
	const map = isJsonObject(stored) ? stored : NO_ENTRIES;
	for (const value of Object.values(map))
		if (value !== null && typeof value !== "string") return undefined;
	const pathOf = (lang: string): string => {
		const value = map[lang];
		return typeof value === "string" ? value : "";
	};
	const first = langs[0] ?? "en";
	const strict = (lang: string): string =>
		pathOf(forAll === true ? first : lang);
	const out = recordFromEntries<string>([]);
	if (!langs.some((lang) => strict(lang) !== "")) {
		for (const lang of langs) out[lang] = "";
		return out;
	}
	const least = Object.keys(map).sort(compareCodePoints)[0];
	const loose = (lang: string): string =>
		strict(lang) || (least === undefined ? "" : pathOf(least));
	const fallback =
		langs
			.filter((lang) => lang !== "default")
			.map(loose)
			.find((path) => path !== "") ?? "";
	for (const lang of langs) out[lang] = strict(lang) || fallback;
	return out;
}

/**
 * `shownNavMedia` of a block's `key` map under the block's own switch for it, the block read
 * through `get` (a stored object's key, or a cursor's `peek`).
 */
export function shownBlockMedia(
	get: (key: string) => unknown,
	key: "media_image" | "media_audio",
	langs: readonly string[],
): Readonly<Record<string, string>> | undefined {
	return shownNavMedia(get(key), get(FOR_ALL[key]), langs);
}

/** Compare the ordinary media paths the held carrier will write. */
function recordRespelling(
	ctx: ReadContext,
	node: JsonCursor,
	key: "media_image" | "media_audio",
	shown: Readonly<Record<string, string>>,
	same: Claim<"take">,
): void {
	const stored = node.peek(key);
	const map = isJsonObject(stored) ? stored : NO_ENTRIES;
	const printed = Object.entries(shown);
	const exact =
		Object.keys(map).length === printed.length &&
		printed.every(([lang, path]) => map[lang] === path);
	if (stored === null || !exact)
		ctx.facts.sameStateRewrites.push({
			entry: same.entry,
			path: `${node.pointer}/${key}`,
			register: "media-maps-respelled",
		});
}

const generatedMediaClaim = take(
	"application-and-settings/translations-generated-navigation-file",
	"schema:Application.translations",
);
const generatedIconAddress = take(
	"application-and-settings/translations-generated-navigation-icon-address",
	"schema:Application.translations",
);
const generatedRelativeIconAddress = take(
	"application-and-settings/translations-generated-navigation-relative-icon-address",
	"schema:Application.translations",
);
const generatedUnresolvedIconAddress = take(
	"application-and-settings/translations-generated-navigation-unresolved-icon-address",
	"schema:Application.translations",
);
const generatedAudioAddress = take(
	"application-and-settings/translations-generated-navigation-audio-without-local-reference",
	"schema:Application.translations",
);
const generatedRelativeAudioAddress = take(
	"application-and-settings/translations-generated-navigation-relative-audio-address",
	"schema:Application.translations",
);
const generatedMediaNotPackaged = refuse(
	"application-and-settings/translations-generated-navigation-file-not-packaged",
	"schema:Application.translations",
);
const generatedMenuIconWithoutMapping = take(
	"application-and-settings/translations-generated-menu-icon-without-mapping",
	"schema:Application.translations",
);
const generatedMenuIconOnlyInMediaMap = take(
	"application-and-settings/translations-generated-menu-icon-only-in-media-map",
	"schema:Application.translations",
);
const generatedMenuAudioOnlyInMediaMap = take(
	"application-and-settings/translations-generated-menu-audio-only-in-media-map",
	"schema:Application.translations",
);
const generatedMenuAudioOutsideInstallation = take(
	"application-and-settings/translations-generated-menu-audio-outside-installation-languages",
	"schema:Application.translations",
);
const generatedMenuIconOutsideInstallation = take(
	"application-and-settings/translations-generated-menu-icon-outside-installation-languages",
	"schema:Application.translations",
);
const generatedLocalAddress = take(
	"application-and-settings/translations-generated-navigation-local-address-without-file",
	"schema:Application.translations",
);
const generatedInstalledMediaAlias = take(
	"application-and-settings/translations-generated-navigation-installed-media-alias",
	"schema:Application.translations",
);
const generatedMediaNoEffect = account(
	"application-and-settings/translations-generated-key-with-no-effect",
	"schema:Application.translations",
);
defineClaims("menus.navMedia", {
	generatedMediaClaim,
	generatedIconAddress,
	generatedUnresolvedIconAddress,
	generatedRelativeIconAddress,
	generatedAudioAddress,
	generatedRelativeAudioAddress,
	generatedMediaNotPackaged,
	generatedMenuIconWithoutMapping,
	generatedMenuIconOnlyInMediaMap,
	generatedMenuAudioOnlyInMediaMap,
	generatedMenuIconOutsideInstallation,
	generatedMenuAudioOutsideInstallation,
	generatedMediaNoEffect,
	generatedLocalAddress,
	generatedInstalledMediaAlias,
});
type ReadNavigationMediaOverride =
	| { readonly asset: string; readonly iconPackagedByLogo?: true }
	| { readonly address: string };

type LocalOverride = {
	readonly resolution: ReaderMediaResolution;
	readonly occurrence: Omit<PendingMedia, "resolution">;
};

type AcceptedOverride = {
	language: string;
	role: "icon" | "audioLabel";
	path: string;
	place: HqPlace;
	carrierClass: string;
	/** The carrier's ordinary map went whole to the media plan, which leaves its file out. */
	ordinaryLeftOut?: true;
	repeatsStrictAsset?: true;
	iconPackagedByLogo?: true;
	address?: true;
	local?: LocalOverride;
	assetId?: IconRef;
	pending?: PendingMedia;
};

const acceptedOverrides = new WeakMap<HeldTranslationKey, AcceptedOverride>();

type NavigationFileOccurrence = {
	readonly asset: MediaAssetId;
	readonly sourcePath: string;
	readonly place: HqPlace;
	readonly carrierClass: string;
	readonly role: "icon" | "audio";
	readonly language: string;
	readonly layer: "ordinary" | "override";
};

const separateNavFilePaths = new WeakMap<ReadContext, ReadonlySet<string>>();

export function keepsSeparateNavigationPath(
	ctx: ReadContext,
	path: string,
): boolean {
	return separateNavFilePaths.get(ctx)?.has(path) === true;
}

const ordinaryNavigationFiles = new WeakMap<
	ReadContext,
	NavigationFileOccurrence[]
>();

function navigationPlacement(
	ctx: ReadContext,
	ref: NavigationFileOccurrence,
): RetainedMediaPlacement | undefined {
	if (!("menu" in ref.place)) return undefined;
	const place = ref.place;
	const menu = ctx.draft.modules.find((one) => one.index === place.menu);
	if (menu === undefined) return undefined;
	const kind =
		place.kind === "form"
			? "form"
			: ref.carrierClass === "CaseList"
				? "case-list"
				: ref.carrierClass === "CaseListForm"
					? "register"
					: "module";
	const owner =
		place.kind === "form"
			? draftFormAtSource(ctx, place.menu, place.form)?.uuid
			: menu.uuid;
	if (owner === undefined) return undefined;
	return {
		asset: ref.asset,
		sourcePath: ref.sourcePath,
		site: {
			kind,
			owner,
			role: ref.role,
			language: ref.language,
			layer: ref.layer,
		},
	};
}

const installationSignatures = new WeakMap<
	ReadContext,
	{
		readonly byAsset: ReadonlyMap<string, ReadonlySet<string>>;
		readonly byPath: ReadonlyMap<string, string>;
	}
>();

function sourceInstallationSignatures(ctx: ReadContext) {
	const cached = installationSignatures.get(ctx);
	if (cached) return cached;
	const inventory = ordinarySourcePaths(ctx);
	const languages = new Map<string, string[]>();
	for (const [language, paths] of inventory.byLanguage) {
		for (const path of paths) {
			const included = languages.get(path) ?? [];
			included.push(language);
			languages.set(path, included);
		}
	}
	const byPath = new Map<string, string>();
	for (const path of new Set([...inventory.full, ...languages.keys()]))
		byPath.set(
			path,
			JSON.stringify([
				inventory.full.has(path),
				...(languages.get(path) ?? []),
			]),
		);
	const byAsset = new Map<string, Set<string>>();
	for (const { assetId, path } of ctx.facts.mediaReferences) {
		if (assetId === undefined) continue;
		const signatures = byAsset.get(assetId) ?? new Set<string>();
		signatures.add(byPath.get(path) ?? "[false]");
		byAsset.set(assetId, signatures);
	}
	const result = { byAsset, byPath };
	installationSignatures.set(ctx, result);
	return result;
}

export function sourceInstallationSignatureOf(
	ctx: ReadContext,
	path: string,
): string {
	const { full, byLanguage } = ordinarySourcePaths(ctx);
	return JSON.stringify([
		full.has(path),
		...[...byLanguage].flatMap(([code, paths]) =>
			paths.has(path) ? [code] : [],
		),
	]);
}

export function separateInstallationPaths(
	ctx: ReadContext,
	asset: MediaAssetId,
	path: string,
): boolean {
	const { byAsset, byPath } = sourceInstallationSignatures(ctx);
	const signatures = byAsset.get(asset);
	return Boolean(
		signatures?.size &&
			(signatures.size > 1 || !signatures.has(byPath.get(path) ?? "[false]")),
	);
}

export function withSeparateMediaPaths(
	ctx: ReadContext,
	doc: BlueprintDoc,
	assets: ReadonlySet<MediaAssetId>,
): BlueprintDoc {
	if (!assets.size) return doc;
	const placements = new Map(
		(doc.appSettings.retainedMediaPlacements ?? []).map((item) => [
			mediaSiteKey(item.site),
			item,
		]),
	);
	const ordinary = (ordinaryNavigationFiles.get(ctx) ?? []).flatMap((file) => {
		const placement = navigationPlacement(ctx, file);
		return placement ? [placement] : [];
	});
	for (const file of [...ordinary, ...mediaPlacementCandidates(ctx)])
		if (assets.has(file.asset)) placements.set(mediaSiteKey(file.site), file);
	const retained = [...placements.values()];
	separateNavFilePaths.set(
		ctx,
		new Set(retained.map((file) => file.sourcePath)),
	);
	return withCandidate(doc, (draft) => {
		draft.appSettings.retainedMediaPlacements = retained;
	});
}

const ordinaryPathsByLanguage = new WeakMap<
	ReadContext,
	{
		readonly full: ReadonlySet<string>;
		readonly byLanguage: ReadonlyMap<string, ReadonlySet<string>>;
	}
>();

/** HQ gathers the raw ordinary path in each installed language. A fallback
 * or a different path to the same asset does not package this path. */
function ordinarySourcePaths(ctx: ReadContext) {
	const known = ordinaryPathsByLanguage.get(ctx);
	if (known !== undefined) return known;
	const languages = applicationReading(ctx)?.languages;
	const paths = new Map<string, Set<string>>(
		(languages?.codes ?? []).map((code) => [code, new Set<string>()]),
	);
	const full = new Set<string>();
	for (const path of uploadedLogoPaths(ctx.input.source.logoRefs)) {
		full.add(path);
		for (const visible of paths.values()) visible.add(path);
	}
	const codeForTag = new Map(
		[...(languages?.tagOf ?? [])].map(([code, tag]) => [tag, code]),
	);
	const addMap = (value: unknown) => {
		if (!isJsonObject(value)) return;
		for (const [code, path] of Object.entries(value)) {
			if (typeof path !== "string" || !path) continue;
			full.add(path);
			paths.get(code)?.add(path);
		}
	};
	const addCarrier = (value: unknown) => {
		if (!isJsonObject(value)) return;
		addMap(value.media_image);
		addMap(value.media_audio);
	};
	const codes = languages?.codes ?? [];
	// Column pairing runs while modules are still being read. Inventory the
	// saved screens first, since a later screen can carry an earlier alias.
	const addDetails = (pair: unknown, lookupDisplayed: boolean) => {
		addCaseDetailFiles(
			pair,
			codes,
			undefined,
			(path) => full.add(path),
			lookupDisplayed,
		);
		for (const [code, files] of paths)
			addCaseDetailFiles(
				pair,
				codes,
				new Set([code]),
				(path) => files.add(path),
				lookupDisplayed,
			);
	};
	const raw = ctx.input.source.raw.modules;
	if (Array.isArray(raw))
		for (const module of raw) {
			if (!isJsonObject(module)) continue;
			addCarrier(module);
			addDetails(module.case_details, true);
			addDetails(module.ref_details, false);
			addDetails(
				module.product_details,
				ctx.input.source.raw.commtrack_enabled === true,
			);
			const item = module.case_list;
			if (isJsonObject(item) && item.show === true) addCarrier(item);
			const registration = module.case_list_form;
			if (isJsonObject(registration) && registration.form_id)
				addCarrier(registration);
			if (Array.isArray(module.forms))
				for (const form of module.forms) addCarrier(form);
		}
	for (const ref of [...ctx.facts.mediaReferences, ...ctx.facts.pendingMedia]) {
		if (ref.slot === "field_media_bundle" || ref.slot === "option_media") {
			for (const recipient of ref.itextRecipients ?? []) {
				const code = codeForTag.get(recipient.language);
				if (code !== undefined) {
					full.add(ref.path);
					paths.get(code)?.add(ref.path);
				}
			}
		}
	}
	const packaged = { full, byLanguage: paths };
	ordinaryPathsByLanguage.set(ctx, packaged);
	return packaged;
}

/** Whether native full-build media pruning keeps this exact address. */
export function sourceBuildCarriesPath(
	ctx: ReadContext,
	path: string,
): boolean {
	const logos = ctx.input.source.raw.logo_refs;
	return (
		ordinarySourcePaths(ctx).full.has(path) ||
		(isJsonObject(logos) &&
			Object.values(logos).some(
				(logo) => isJsonObject(logo) && logo.path === path,
			))
	);
}

const generatedMediaOverridePaths = new WeakMap<
	ReadContext,
	ReadonlySet<string>
>();

/** A former language can remain the ordinary carrier of a file another
 * screen's generated locale names. Keep that carrier in the full release. */
/** These generated case locales are image values, not textual enum
 * translations that happen to contain the same file name. */
function sourceCaseImageOverrideKeys(ctx: ReadContext): Set<string> {
	const keys = new Set<string>();
	const modules = ctx.input.source.raw.modules;
	if (!Array.isArray(modules)) return keys;
	for (const [moduleIndex, mod] of modules.entries()) {
		if (!isJsonObject(mod) || !isJsonObject(mod.case_details)) continue;
		for (const side of ["short", "long"] as const) {
			const screen = mod.case_details[side];
			if (!isJsonObject(screen) || !Array.isArray(screen.columns)) continue;
			for (const [index, column] of screen.columns.entries()) {
				if (
					!isJsonObject(column) ||
					(column.format !== "enum-image" &&
						column.format !== "clickable-icon") ||
					typeof column.field !== "string" ||
					!Array.isArray(column.enum)
				)
					continue;
				const field = column.field.replace(/[#=]/g, "");
				for (const row of column.enum) {
					if (!isJsonObject(row) || typeof row.key !== "string") continue;
					for (const view of ["case", "search"])
						keys.add(
							`m${moduleIndex}.${view}_${side}.case_${field}_${index + 1}.enum.${keyAsVariable(row.key)}`,
						);
				}
			}
		}
	}
	return keys;
}

/** A generated image or audio key has a native consumer only when the
 * corresponding navigation item already presents that media role. */
export function sourceNavigationMediaReading(
	modules: unknown,
	langs: readonly string[],
	one: Pick<HeldTranslationKey, "key" | "language">,
): MediaKeyReading | undefined {
	const owner = generatedKeyOwner(one.key);
	if (owner.kind === "app") return undefined;
	const menu = Array.isArray(modules) ? modules[owner.menu] : undefined;
	const block = (value: unknown) =>
		isJsonObject(value)
			? (value as Readonly<Record<string, unknown>>)
			: NO_ENTRIES;
	const shows = (
		holder: Readonly<Record<string, unknown>>,
		key: "media_image" | "media_audio",
	): MediaKeyReading => {
		const shown = shownBlockMedia((name) => holder[name], key, langs);
		// A map holding a value that is no path is the media reader's to refuse; the override
		// waits with it.
		if (shown === undefined) return { kind: "read" };
		if (Object.values(shown).every((path) => path === ""))
			return { kind: "unread" };
		return { kind: "shows", value: shown[one.language] ?? "" };
	};
	const mediaOf = (holder: unknown, prefix: string) => {
		if (one.key === `${prefix}.icon`)
			return shows(block(holder), "media_image");
		if (one.key === `${prefix}.audio`)
			return shows(block(holder), "media_audio");
		return undefined;
	};
	if (owner.kind === "form") {
		const forms = block(menu).forms;
		return mediaOf(
			Array.isArray(forms) ? forms[owner.form] : undefined,
			`forms.m${owner.menu}f${owner.form}`,
		);
	}
	const caseList = block(block(menu).case_list);
	const registration = block(block(menu).case_list_form);
	return (
		mediaOf(menu, `modules.m${owner.menu}`) ??
		mediaOf(
			caseList.show === true ? caseList : undefined,
			`case_lists.m${owner.menu}`,
		) ??
		mediaOf(
			registration.form_id &&
				(block(menu).put_in_root !== true || tileMountsRegister(block(menu)))
				? registration
				: undefined,
			`case_list_form.m${owner.menu}`,
		)
	);
}

/** A menu's case list is a tile that shows the Register button itself, so the
 * button shows on a Display Only Forms menu too: HQ adds the register action
 * to every tile but `person_simple` (`case_tiles.py`,
 * `DetailContributor.add_register_action`), and the reader holds only these
 * two templates (`caseList/tile.ts`). */
export function tileMountsRegister(
	menu: Readonly<Record<string, unknown>>,
): boolean {
	const details = isJsonObject(menu.case_details)
		? menu.case_details
		: NO_ENTRIES;
	const short = isJsonObject(details.short) ? details.short : NO_ENTRIES;
	return (
		typeof short.case_tile_template === "string" &&
		["custom", "icon_text_grid"].includes(short.case_tile_template)
	);
}

export function pathsNamedByMediaOverrides(
	ctx: ReadContext,
): ReadonlySet<string> {
	const known = generatedMediaOverridePaths.get(ctx);
	if (known !== undefined) return known;
	const paths = new Set<string>();
	const app = applicationReading(ctx);
	const caseImages = sourceCaseImageOverrideKeys(ctx);
	for (const held of app?.generatedKeys ?? []) {
		if (
			typeof held.value === "string" &&
			held.value &&
			(caseImages.has(held.key) ||
				sourceNavigationMediaReading(
					ctx.input.source.raw.modules,
					app?.languages.codes ?? [],
					held,
				)?.kind === "shows")
		) {
			paths.add(held.value);
			const address = readLocaleValueAsCore("media", held.value);
			if (!address) continue;
			paths.add(address);
			const installed = androidNavigationMediaPath(address);
			if (installed) paths.add(installed);
		}
	}
	generatedMediaOverridePaths.set(ctx, paths);
	return paths;
}

function dormantRegistrationMediaEntries(ctx: ReadContext, raw: unknown) {
	const paths = pathsNamedByMediaOverrides(ctx);
	return isJsonObject(raw)
		? Object.entries(raw).flatMap(([code, path]) => {
				const language = languageWireCodeSchema.safeParse(code);
				return language.success && typeof path === "string" && paths.has(path)
					? [{ code: language.data, path }]
					: [];
			})
		: [];
}

export function registrationSuppliesOtherMedia(
	ctx: ReadContext,
	block: Readonly<Record<string, unknown>>,
) {
	return [block.media_image, block.media_audio].some(
		(value) => dormantRegistrationMediaEntries(ctx, value).length > 0,
	);
}

/** HQ's installer gathers the saved maps on the suppressed Register action.
 * Keep only entries another effective locale actually reads. */
export function readDormantRegistrationMedia(
	ctx: ReadContext,
	node: JsonCursor,
	host: DraftModule,
) {
	const files = new Map<
		string,
		{ icon?: IconRef; audioLabel?: MediaAssetId }
	>();
	for (const [key, kind, role, property, claim, slot] of [
		[
			"media_image",
			"image",
			"icon",
			"icon",
			CLAIMS.CaseListForm.image,
			"case_list_registration_icon",
		],
		[
			"media_audio",
			"audio",
			"audio",
			"audioLabel",
			CLAIMS.CaseListForm.audio,
			"case_list_registration_audio_label",
		],
	] as const) {
		const entries = node.take(key, claim, (raw) =>
			dormantRegistrationMediaEntries(ctx, raw),
		).value;
		for (const { code, path } of entries) {
			const resolved = ctx.input.media.resolve(path);
			const occurrence = {
				path,
				mediaKind: kind,
				place: node.place,
				pointer: `${node.pointer}/${key}/${pointerToken(code)}`,
				slot,
			};
			if (resolved.kind !== "asset") {
				ctx.facts.pendingMedia.push({
					...occurrence,
					resolution: resolved.kind,
				});
				ctx.accounting.handOffAt({ json: node, key }, "media-reference", path);
				continue;
			}
			ctx.facts.mediaReferences.push({
				...occurrence,
				assetId: resolved.assetId,
			});
			const asset = mediaAssetIdSchema.safeParse(resolved.assetId);
			const slots: { icon?: IconRef; audioLabel?: MediaAssetId } =
				files.get(code) ?? recordFromEntries([]);
			if (asset.success) slots[property] = asset.data;
			else if (property === "icon" && isBuiltinIconRef(resolved.assetId))
				slots.icon = resolved.assetId;
			else continue;
			files.set(code, slots);
			if (!asset.success) continue;
			recordMediaPlacementCandidate(ctx, {
				asset: asset.data,
				sourcePath: path,
				site: {
					kind: "register-package",
					owner: host.uuid,
					role,
					language: code,
					layer: "ordinary",
				},
			});
		}
	}
	return recordFromEntries(files);
}

const localImagePath =
	/^jr:\/\/file\/commcare\/image\/[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

const localAudioPath =
	/^jr:\/\/file\/commcare\/audio\/[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

function mappedNavigationFile(
	ctx: ReadContext,
	path: string,
	role: "icon" | "audioLabel",
): boolean {
	const mediaType = role === "icon" ? "CommCareImage" : "CommCareAudio";
	return (
		ctx.input.source.multimediaMap?.some(
			(item) =>
				item.path === path &&
				item.mediaType === mediaType &&
				item.multimediaId !== null,
		) === true
	);
}

/** Where a local media path is named in the source, outside the file
 * inventory: a top-level value, a menu with its forms aside, a part of a
 * form (its image map, its audio map, the rest), or a form's XML. */
type MentionSite =
	| { readonly kind: "root" }
	| { readonly kind: "menu" }
	| {
			readonly kind: "form";
			readonly menu: number;
			readonly form: number;
			readonly part: "media_image" | "media_audio" | "other";
	  }
	| { readonly kind: "xml" };

/** Every local media path named in the source, once per reading: each run
 * that starts at `jr://file/commcare/` and holds only a local path's
 * characters, sorted, with its site. A path a caller asks about is a local
 * image or audio path (`localImagePath`, `localAudioPath`), so a text names
 * it exactly where one of its runs starts with it. */
interface PathMentions {
	readonly runs: readonly {
		readonly text: string;
		readonly site: MentionSite;
	}[];
	/** Every form that holds XML was read, so the XML sites are complete. */
	readonly xmlComplete: boolean;
	/** Every menu is an object whose forms are a list of objects. */
	readonly wellFormedMenus: boolean;
}

const LOCAL_PATH_PREFIX = "jr://file/commcare/";
const localPathCharacter = /[A-Za-z0-9_./-]/;
const pathMentionsOf = new WeakMap<ReadContext, PathMentions>();

function pathMentions(ctx: ReadContext): PathMentions {
	const known = pathMentionsOf.get(ctx);
	if (known !== undefined) return known;
	const runs: { text: string; site: MentionSite }[] = [];
	const add = (text: string | undefined, site: MentionSite) => {
		if (text === undefined) return;
		chargeWork("compare", text.length);
		for (
			let at = text.indexOf(LOCAL_PATH_PREFIX);
			at >= 0;
			at = text.indexOf(LOCAL_PATH_PREFIX, at + 1)
		) {
			let to = at + LOCAL_PATH_PREFIX.length;
			while (to < text.length && localPathCharacter.test(text[to] as string))
				to++;
			runs.push({ text: text.slice(at, to), site });
		}
	};
	const source = ctx.input.source;
	let wellFormedMenus = Array.isArray(source.raw.modules);
	for (const [key, value] of Object.entries(source.raw)) {
		if (fileInventoryKeys.has(key)) continue;
		if (key !== "modules" || !Array.isArray(value)) {
			add(JSON.stringify(value), { kind: "root" });
			continue;
		}
		for (const [menu, module] of value.entries()) {
			if (!isJsonObject(module)) {
				wellFormedMenus = false;
				add(JSON.stringify(module), { kind: "menu" });
				continue;
			}
			const { forms, ...rest } = module;
			add(JSON.stringify(rest), { kind: "menu" });
			if (!Array.isArray(forms)) {
				wellFormedMenus = false;
				add(JSON.stringify(forms), { kind: "menu" });
				continue;
			}
			for (const [form, stored] of forms.entries()) {
				if (!isJsonObject(stored)) {
					wellFormedMenus = false;
					add(JSON.stringify(stored), {
						kind: "form",
						menu,
						form,
						part: "other",
					});
					continue;
				}
				const { media_image, media_audio, ...other } = stored;
				for (const [part, held] of [
					["media_image", media_image],
					["media_audio", media_audio],
					["other", other],
				] as const)
					add(JSON.stringify(held), { kind: "form", menu, form, part });
			}
		}
	}
	let xmlComplete = true;
	source.modules.forEach((stored, index) => {
		const menu = ctx.draft.modules.find((one) => one.index === index);
		stored.forms.forEach((form, formIndex) => {
			if (form.docType === "ShadowForm" && form.attachment === null) return;
			const html = menu?.forms.find((one) => one.index === formIndex)?.xform
				?.parsed.html;
			if (html === undefined) {
				xmlComplete = false;
				return;
			}
			add(textContent(html), { kind: "xml" });
			const elements: Element[] = [html];
			for (let element = elements.pop(); element; element = elements.pop()) {
				chargeWork("visit", 1);
				for (const value of Object.values(element.attribs))
					add(value, { kind: "xml" });
				elements.push(...element.children.filter(isTag));
			}
		});
	});
	runs.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
	const index = { runs, xmlComplete, wellFormedMenus };
	pathMentionsOf.set(ctx, index);
	return index;
}

/** The sites that name `path`, a local image or audio path. */
function sitesNaming(ctx: ReadContext, path: string): MentionSite[] {
	const { runs } = pathMentions(ctx);
	let low = 0;
	let high = runs.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((runs[middle] as { text: string }).text < path) low = middle + 1;
		else high = middle;
	}
	const sites: MentionSite[] = [];
	for (let at = low; at < runs.length; at++) {
		const run = runs[at] as { text: string; site: MentionSite };
		if (!run.text.startsWith(path)) break;
		sites.push(run.site);
	}
	chargeWork("visit", 1 + sites.length);
	return sites;
}

function xmlSourcesExcludeFile(ctx: ReadContext, path: string): boolean {
	return (
		pathMentions(ctx).xmlComplete &&
		!sitesNaming(ctx, path).some((site) => site.kind === "xml")
	);
}

const mentionsPath = (value: unknown, path: string) =>
	JSON.stringify(value)?.includes(path) === true;
const fileInventoryKeys = new Set([
	"translations",
	"multimedia_map",
	"_attachments",
]);

/** HQ prunes a mapped resource only if no ordinary carrier or logo in the
 * full app requests the path. Require a complete source inventory and leave
 * any other mention to its own carrier's reader. */
function noOrdinaryCarrier(ctx: ReadContext, path: string): boolean {
	return pathMentions(ctx).xmlComplete && sitesNaming(ctx, path).length === 0;
}

function menuAudioOnlyInMediaMap(ctx: ReadContext, path: string): boolean {
	return (
		localAudioPath.test(path) &&
		mappedNavigationFile(ctx, path, "audioLabel") &&
		noOrdinaryCarrier(ctx, path)
	);
}

/** The narrow named-package failure witnessed on Android. The translated
 * menu file is requested in the chosen language. The only ordinary carriers
 * for that path are basic forms in languages HQ excluded. */
function menuFileOutsideInstallation(
	ctx: ReadContext,
	path: string,
	code: string,
	place: HqPlace,
	role: "icon" | "audioLabel",
): boolean {
	const source = ctx.input.source;
	if (!mappedNavigationFile(ctx, path, role) || !("menu" in place))
		return false;
	const relevantProfiles = source.buildProfiles.filter(
		(profile) =>
			(role === "audioLabel" || profile.langs.length === 1) &&
			profile.langs.includes(code) &&
			profile.practiceWorkerId === undefined,
	);
	if (relevantProfiles.length === 0) return false;
	const modules = source.raw.modules;
	if (!Array.isArray(modules)) return false;
	const key = role === "icon" ? "media_image" : "media_audio";
	const selected = modules[place.menu];
	if (!isJsonObject(selected) || selected[FOR_ALL[key]] === true) return false;
	const selectedFiles = selected[key];
	if (
		!isJsonObject(selectedFiles) ||
		typeof selectedFiles[code] !== "string" ||
		!selectedFiles[code]
	)
		return false;
	if (!pathMentions(ctx).wellFormedMenus) return false;
	const carriers = new Set<string>();
	for (const site of sitesNaming(ctx, path)) {
		if (site.kind === "xml") continue;
		if (site.kind !== "form" || site.part !== key) return false;
		carriers.add(`${site.menu}/${site.form}`);
	}
	const carrierLanguages = new Set<string>();
	for (const carrier of carriers) {
		const [menuIndex, formIndex] = carrier.split("/").map(Number);
		const menu = modules[menuIndex as number] as Readonly<
			Record<string, unknown>
		>;
		const form = (menu.forms as readonly Readonly<Record<string, unknown>>[])[
			formIndex as number
		] as Readonly<Record<string, unknown>>;
		const files = form[key];
		if (
			menu.doc_type !== "Module" ||
			form.doc_type !== "Form" ||
			form[FOR_ALL[key]] === true ||
			!isJsonObject(files)
		)
			return false;
		for (const [language, value] of Object.entries(files)) {
			if (!mentionsPath(value, path)) continue;
			if (
				value !== path ||
				language === code ||
				!source.langs.includes(language)
			)
				return false;
			carrierLanguages.add(language);
		}
	}
	return (
		carrierLanguages.size > 0 &&
		relevantProfiles.some((profile) =>
			profile.langs.every((language) => !carrierLanguages.has(language)),
		) &&
		xmlSourcesExcludeFile(ctx, path)
	);
}

/** HQ keeps the raw App Strings value. Only Core's read controls which
 * physical path a worker on Android can open. */
export function installedAndroidMediaPath(ctx: ReadContext, raw: string) {
	const address = readLocaleValueAsCore("media", raw);
	const path =
		address === undefined ? undefined : androidNavigationMediaPath(address);
	return path !== undefined && path !== raw && sourceBuildCarriesPath(ctx, path)
		? path
		: undefined;
}

function retainedLocalNavigationAddress(
	ctx: ReadContext,
	override: AcceptedOverride,
): Claim<"take"> {
	const { carrierClass, role, local } = override;
	const path = readLocaleValueAsCore("media", override.path) ?? "";
	if (installedAndroidMediaPath(ctx, override.path))
		return generatedInstalledMediaAlias;
	if (
		carrierClass === "Module" &&
		role === "icon" &&
		localImagePath.test(path)
	) {
		if (local?.resolution.kind === "no-entry")
			return generatedMenuIconWithoutMapping;
		if (mappedNavigationFile(ctx, path, role) && noOrdinaryCarrier(ctx, path))
			return generatedMenuIconOnlyInMediaMap;
	}
	if (
		carrierClass === "Module" &&
		role === "audioLabel" &&
		menuAudioOnlyInMediaMap(ctx, path)
	)
		return generatedMenuAudioOnlyInMediaMap;
	return generatedLocalAddress;
}

function packagedNavigationClaim(
	ctx: ReadContext,
	held: HeldTranslationKey,
	{ carrierClass, role, path, place }: AcceptedOverride,
): Claim<"take"> {
	if (
		carrierClass === "Module" &&
		(role === "icon" ? localImagePath : localAudioPath).test(path) &&
		menuFileOutsideInstallation(ctx, path, held.language, place, role)
	)
		return role === "icon"
			? generatedMenuIconOutsideInstallation
			: generatedMenuAudioOutsideInstallation;
	return generatedMediaClaim;
}

function adoptedNavigationCarrier(
	ctx: ReadContext,
	doc: BlueprintDocShape,
	{ place, carrierClass }: Pick<AcceptedOverride, "place" | "carrierClass">,
) {
	const menu =
		"menu" in place
			? ctx.draft.modules.find((one) => one.index === place.menu)
			: undefined;
	const module = menu === undefined ? undefined : doc.modules[menu.uuid];
	if (place.kind === "form") {
		const form = draftFormAtSource(ctx, place.menu, place.form);
		return form === undefined ? undefined : doc.forms[form.uuid];
	}
	const registration = module?.caseListRegistrationForm;
	if (carrierClass === "CaseList") return module?.caseListMenuItem;
	if (carrierClass === "CaseListForm") return registration;
	return module;
}

/** Resolve the generated locale against the final inventory of ordinary carriers.
 * Keeping the address provisionally lets it survive even if nothing in the full build
 * installs bytes at that exact path. An alias of an installed asset can still be absent. */
export function withReadNavigationMediaFiles(
	ctx: ReadContext,
	doc: BlueprintDoc,
): BlueprintDoc {
	const files: {
		override: AcceptedOverride;
		assetId: IconRef;
		audioId?: MediaAssetId;
	}[] = [];
	const preservePaths = new Set(
		mediaPlacementCandidates(ctx)
			.filter(({ site }) => site.kind === "register-package")
			.map(({ asset }) => asset),
	);
	for (const ref of ctx.facts.mediaReferences) {
		const asset = mediaAssetIdSchema.safeParse(ref.assetId);
		if (
			asset.success &&
			!preservePaths.has(asset.data) &&
			separateInstallationPaths(ctx, asset.data, ref.path)
		)
			preservePaths.add(asset.data);
	}
	const generatedFiles: NavigationFileOccurrence[] = [];
	const app = effectiveAppLocalization(doc.localization);
	for (const held of applicationReading(ctx)?.generatedKeys ?? []) {
		const override = acceptedOverrides.get(held);
		if (override?.ordinaryLeftOut) continue;
		const local = override?.local;
		const translated =
			override && installedAndroidMediaPath(ctx, override.path);
		if (translated) {
			const resolved = ctx.input.media.resolve(translated);
			if (resolved.kind === "asset") {
				const asset = mediaAssetIdSchema.safeParse(resolved.assetId);
				if (asset.success) preservePaths.add(asset.data);
			}
		}
		if (!override || !local || !sourceBuildCarriesPath(ctx, override.path))
			continue;
		const { resolution, occurrence } = local;
		if (resolution.kind !== "asset") {
			if (resolution.kind !== "no-entry")
				override.pending = { ...occurrence, resolution: resolution.kind };
			continue;
		}
		if (resolution.mediaKind !== occurrence.mediaKind) continue;
		const uploaded = mediaAssetIdSchema.safeParse(resolution.assetId);
		const assetId = uploaded.success
			? uploaded.data
			: override.role === "icon" && isBuiltinIconRef(resolution.assetId)
				? resolution.assetId
				: undefined;
		if (assetId === undefined) continue;
		const carrier = adoptedNavigationCarrier(ctx, doc, override);
		if (
			!carrier ||
			(!override.iconPackagedByLogo &&
				!ordinaryAssetInInstallation(doc, app, override.role, assetId))
		)
			continue;
		if (
			uploaded.success &&
			separateInstallationPaths(ctx, uploaded.data, override.path)
		) {
			preservePaths.add(uploaded.data);
			delete override.repeatsStrictAsset;
		}
		if (!override.repeatsStrictAsset)
			ctx.facts.mediaReferences.push({ ...occurrence, assetId });
		const code = app.wireCodes[override.language];
		if (code !== undefined && uploaded.success) {
			generatedFiles.push({
				asset: uploaded.data,
				sourcePath: override.path,
				place: override.place,
				carrierClass: override.carrierClass,
				role: override.role === "icon" ? "icon" : "audio",
				language: code,
				layer: "override",
			});
		}
		files.push({
			override,
			assetId,
			...(uploaded.success && { audioId: uploaded.data }),
		});
	}
	for (const file of generatedFiles) {
		const placement = navigationPlacement(ctx, file);
		if (placement) recordMediaPlacementCandidate(ctx, placement);
	}
	const carried =
		files.length === 0
			? doc
			: withCandidate(doc, (draft) => {
					for (const { override, assetId, audioId } of files) {
						const carrier: NavigationMedia | undefined =
							adoptedNavigationCarrier(ctx, draft, override);
						if (!carrier) continue;
						const { language, role } = override;
						const slots = { ...carrier.mediaByLanguage?.[language] };
						if (role === "icon") {
							delete slots.iconAddressOverride;
							if (!override.repeatsStrictAsset) {
								slots.iconOverride = assetId;
								if (override.iconPackagedByLogo)
									slots.iconPackagedByLogo = true;
							}
						} else {
							delete slots.audioAddressOverride;
							if (!override.repeatsStrictAsset && audioId !== undefined)
								slots.audioLabelOverride = audioId;
						}
						carrier.mediaByLanguage = recordWithValue(
							carrier.mediaByLanguage,
							language,
							slots,
						);
						override.assetId = assetId;
						delete override.address;
					}
				});
	return withSeparateMediaPaths(ctx, carried, preservePaths);
}

export function accountNavigationMediaOverride(
	ctx: ReadContext,
	doc: BlueprintDoc,
	held: HeldTranslationKey,
): boolean {
	const override = acceptedOverrides.get(held);
	if (override === undefined) return false;
	if (override.ordinaryLeftOut) {
		held.json.refuse(held.key, generatedMediaNotPackaged, { name: held.key });
		return true;
	}
	if (override.address && override.pending === undefined) {
		const carrier = adoptedNavigationCarrier(ctx, doc, override);
		const audio = override.role === "audioLabel";
		const readAddress = audio ? navigationAudioAddress : navigationIconAddress;
		const shownAddress = readLocaleValueAsCore("media", override.path) ?? "";
		if (carrier && readAddress(carrier, override.language) === override.path) {
			held.json.take(
				held.key,
				override.local
					? retainedLocalNavigationAddress(ctx, override)
					: audio
						? isRelativeNavigationIconAddress(override.path)
							? generatedRelativeAudioAddress
							: generatedAudioAddress
						: isNavigationIconAddress(shownAddress)
							? generatedIconAddress
							: isRelativeNavigationIconAddress(shownAddress)
								? generatedRelativeIconAddress
								: generatedUnresolvedIconAddress,
				() => override.path,
			).value;
		} else {
			held.json.refuse(held.key, generatedMediaNotPackaged, { name: held.key });
		}
		return true;
	}
	if (
		override.local === undefined &&
		!override.iconPackagedByLogo &&
		!sourceBuildCarriesPath(ctx, override.path)
	) {
		held.json.refuse(held.key, generatedMediaNotPackaged, { name: held.key });
		return true;
	}
	if (override.pending !== undefined) {
		ctx.accounting.handOffAt(held, "media-reference", override.path);
		ctx.facts.pendingMedia.push(override.pending);
	}
	if (override.assetId !== undefined) {
		const { role, language, assetId } = override;
		const carrier = adoptedNavigationCarrier(ctx, doc, override);
		const carrierAsset =
			carrier === undefined
				? undefined
				: override.repeatsStrictAsset
					? storedNavigationFile(carrier, role, language)
					: navigationMediaOverride(carrier, role, language);
		if (
			carrierAsset !== assetId ||
			(!override.iconPackagedByLogo &&
				!ordinaryAssetInInstallation(
					doc,
					effectiveAppLocalization(doc.localization),
					role,
					assetId,
				))
		) {
			held.json.refuse(held.key, generatedMediaNotPackaged, { name: held.key });
			return true;
		}
		if (override.repeatsStrictAsset) {
			held.json.account(held.key, generatedMediaNoEffect);
			return true;
		}
	}
	held.json.take(
		held.key,
		packagedNavigationClaim(ctx, held, override),
		() => override.path,
	).value;
	return true;
}

function navigationLocale(
	node: JsonCursor,
	place: HqPlace,
): string | undefined {
	if (place.kind === "form") return `forms.m${place.menu}f${place.form}`;
	if (!("menu" in place)) return undefined;
	if (node.cls === "CaseList") return `case_lists.m${place.menu}`;
	if (node.cls === "CaseListForm") return `case_list_form.m${place.menu}`;
	return `modules.m${place.menu}`;
}

const generatedKeysByName = new WeakMap<
	ReadContext,
	ReadonlyMap<string, readonly HeldTranslationKey[]>
>();

/** The held generated keys named `key`, from one index of them a reading
 * builds once: each carrier asks for its own key. */
function generatedKeysNamed(
	ctx: ReadContext,
	key: string,
): readonly HeldTranslationKey[] {
	let index = generatedKeysByName.get(ctx);
	if (index === undefined) {
		const reading = applicationReading(ctx);
		if (reading === undefined) return [];
		const built = new Map<string, HeldTranslationKey[]>();
		chargeWork("visit", reading.generatedKeys.length);
		for (const one of reading.generatedKeys) {
			const named = built.get(one.key);
			if (named === undefined) built.set(one.key, [one]);
			else named.push(one);
		}
		index = built;
		generatedKeysByName.set(ctx, index);
	}
	return index.get(key) ?? [];
}

/** Resolve authored locale overrides separately from the map whose default
 * remains active when the installation omits the override's language. */
function readOverrides(
	ctx: ReadContext,
	locale: string,
	carrierClass: string,
	shown: Readonly<Record<string, string>>,
	strictFile: (code: string) => unknown,
	mediaKind: MediaKind,
	slot: string,
	place: HqPlace,
): Map<string, ReadNavigationMediaOverride> {
	const overrides = new Map<string, ReadNavigationMediaOverride>();
	if (!Object.values(shown).some(Boolean)) return overrides;
	const app = applicationReading(ctx);
	const key = `${locale}.${mediaKind === "image" ? "icon" : "audio"}`;
	const logoPaths = uploadedLogoPaths(ctx.input.source.logoRefs);
	for (const held of generatedKeysNamed(ctx, key)) {
		if (
			typeof held.value !== "string" ||
			!held.value ||
			held.value === strictFile(held.language)
		)
			continue;
		const tag = app?.languages.tagOf.get(held.language);
		if (tag === undefined) continue;
		const path = held.value;
		const iconPackagedByLogo = mediaKind === "image" && logoPaths.has(path);
		const resolution = ctx.input.media.resolve(path);
		const installedAlias = installedAndroidMediaPath(ctx, path);
		const address = readLocaleValueAsCore("media", path) ?? "";
		const local =
			isUnmappedNavigationRecording(address) ||
			isMountedNavigationAddress(address);
		const retainsAddress =
			mediaKind === "audio"
				? isRetainedNavigationAudioAddress(path) ||
					isRetainedNavigationIconAddress(path)
				: isNavigationIconAddress(path) ||
					isRelativeNavigationIconAddress(path) ||
					isUnresolvedNavigationIconAddress(path) ||
					(path.includes("\r") && isRetainedNavigationIconAddress(path));
		// HQ's build prunes a mapped path no ordinary carrier or logo requests
		// (`ApplicationMediaMixin.remove_unused_mappings`), so a worker meets
		// the locale value as an address without a file, mapped or not.
		if (
			(resolution.kind === "no-entry" ||
				!(iconPackagedByLogo || sourceBuildCarriesPath(ctx, path))) &&
			retainsAddress &&
			!installedAlias &&
			!local
		) {
			overrides.set(tag, { address: path });
			acceptedOverrides.set(held, {
				language: tag,
				role: mediaKind === "audio" ? "audioLabel" : "icon",
				path,
				place,
				carrierClass,
				address: true,
			});
			continue;
		}

		const strictPath = strictFile(held.language);
		const strict =
			typeof strictPath === "string" && strictPath
				? ctx.input.media.resolve(strictPath)
				: undefined;
		// A second path to the strict asset has no independent override,
		// provided HQ really packs that exact path on an ordinary carrier.
		const repeatsStrictAsset =
			resolution.kind === "asset" &&
			strict?.kind === "asset" &&
			strict.assetId === resolution.assetId &&
			strict.mediaKind === resolution.mediaKind;
		const occurrence = {
			path,
			mediaKind,
			place,
			pointer: `${held.json.pointer}/${pointerToken(held.key)}`,
			slot,
		};
		if (installedAlias || local) {
			overrides.set(tag, { address: path });
			acceptedOverrides.set(held, {
				language: tag,
				role: mediaKind === "image" ? "icon" : "audioLabel",
				path,
				place,
				carrierClass,
				address: true,
				local: {
					resolution:
						local && address !== path
							? ctx.input.media.resolve(address)
							: resolution,
					occurrence,
				},
				...(repeatsStrictAsset && { repeatsStrictAsset: true }),
				...(iconPackagedByLogo && { iconPackagedByLogo: true }),
			});
			continue;
		}
		if (resolution.kind === "asset") {
			if (!repeatsStrictAsset) {
				overrides.set(tag, {
					asset: resolution.assetId,
					...(iconPackagedByLogo && { iconPackagedByLogo: true }),
				});
				ctx.facts.mediaReferences.push({
					...occurrence,
					assetId: resolution.assetId,
				});
			}
		}
		acceptedOverrides.set(held, {
			language: tag,
			role: mediaKind === "image" ? "icon" : "audioLabel",
			path,
			place,
			carrierClass,
			...(repeatsStrictAsset && { repeatsStrictAsset: true }),
			...(iconPackagedByLogo && { iconPackagedByLogo: true }),
			...(resolution.kind === "asset"
				? { assetId: resolution.assetId as IconRef }
				: { pending: { ...occurrence, resolution: resolution.kind } }),
		});
	}
	return overrides;
}

/** Resolve every visible file through the Project index, keeping a missing
 * or blank language separate when a named installation's default can differ. */
function readMap(
	ctx: ReadContext,
	node: JsonCursor,
	key: "media_image" | "media_audio",
	slot: string,
	mediaKind: MediaKind,
	place: HqPlace,
	same: Claim<"take">,
	differs: Claim<"take">,
): {
	asset?: string;
	translations?: Map<string, string | null>;
	overrides?: Map<string, ReadNavigationMediaOverride>;
	former?: ReadonlyMap<string, string>;
	ordinaryAddresses?: ReadonlyMap<string, string>;
	formerAddresses?: ReadonlyMap<string, string>;
} {
	if (!node.used(key)) return {};
	const languages = applicationReading(ctx)?.languages;
	if (!languages?.source) return {};
	const codes = languages.codes;
	const raw = node.peek(key);
	// Older HQ apps hold a null dictionary. HQ builds it as no media.
	const stored = raw === null ? NO_ENTRIES : raw;
	const shown = shownBlockMedia((one) => node.peek(one), key, codes);
	if (!shown || !isJsonObject(stored)) return {}; // The cursor retains the unreadable map for its close.
	const all = node.peek(FOR_ALL[key]) === true;
	const physical = all
		? recordFromEntries(
				codes.flatMap((code) => {
					const path = stored[code];
					return typeof path === "string" ? [[code, path] as const] : [];
				}),
			)
		: shown;
	const locale = navigationLocale(node, place);
	const resolved = new Map<string, string>();
	const missing = new Set<string>();
	const unresolved: PendingMedia[] = [];
	const formerCarriers = new Map<string, string>();
	const translatedPaths = pathsNamedByMediaOverrides(ctx);
	for (const [code, path] of Object.entries(stored)) {
		if (
			!codes.includes(code) &&
			typeof path === "string" &&
			translatedPaths.has(path)
		)
			formerCarriers.set(code, path);
	}
	for (const path of new Set([
		...Object.values(physical),
		...Object.values(shown),
		...formerCarriers.values(),
	])) {
		if (!path) continue;
		const value = ctx.input.media.resolve(path);
		if (value.kind === "asset") {
			resolved.set(path, value.assetId);
			ctx.facts.mediaReferences.push({
				path,
				assetId: value.assetId,
				mediaKind,
				place,
				pointer: `${node.pointer}/${key}`,
				slot,
			});
		} else {
			missing.add(path);
			unresolved.push({
				path,
				mediaKind,
				place,
				pointer: `${node.pointer}/${key}`,
				slot,
				resolution: value.kind,
			});
		}
	}
	const overrides =
		locale === undefined
			? undefined
			: readOverrides(
					ctx,
					locale,
					node.cls,
					shown,
					(code) => stored[all ? (codes[0] ?? "en") : code],
					mediaKind,
					slot,
					place,
				);
	const retainsAddress = [...(overrides?.values() ?? [])].some(
		(override) => "address" in override,
	);
	const keepsUnmappedIcon =
		mediaKind === "image" &&
		retainsAddress &&
		unresolved.every(
			({ path, resolution }) =>
				resolution === "no-entry" &&
				!ctx.input.source.multimediaMap?.some((mapped) => mapped.path === path),
		);
	const keepsOrdinaryAddresses =
		missing.size > 0 &&
		(mediaKind === "audio" || keepsUnmappedIcon) &&
		[...missing].every(isUnmappedNavigationRecording);
	if (unresolved.length > 0 && !(keepsUnmappedIcon && keepsOrdinaryAddresses)) {
		ctx.accounting.handOffAt(
			{ json: node, key },
			"media-reference",
			unresolved[0].path,
		);
		ctx.facts.pendingMedia.push(...unresolved);
	}
	if (missing.size && !keepsOrdinaryAddresses) {
		/* The files go to the media plan; the map itself is read here, by the
		 * paths it shows, as the map of one file or of a file a language. */
		const paths = new Set(Object.values(shown).filter(Boolean));
		node.take(key, paths.size > 1 ? differs : same, () => undefined).value;
		// Without the ordinary file no language reads the generated key after a
		// publish (`NavMenuItemMediaMixin.uses_image`), so no override stands.
		// Only this carrier's own key holds its overrides (`readOverrides`).
		const own =
			locale === undefined
				? []
				: generatedKeysNamed(
						ctx,
						`${locale}.${mediaKind === "image" ? "icon" : "audio"}`,
					);
		for (const held of own) {
			const override = acceptedOverrides.get(held);
			if (
				override?.place === place &&
				override.carrierClass === node.cls &&
				override.role === (mediaKind === "image" ? "icon" : "audioLabel")
			)
				override.ordinaryLeftOut = true;
		}
		return {};
	}
	const asset =
		resolved.get(physical[languages.source] ?? "") ??
		(all || retainsAddress || keepsOrdinaryAddresses
			? resolved.values().next().value
			: undefined);
	const translations = new Map<string, string | null>();
	const ordinaryAddresses = new Map<string, string>();
	const printed = recordFromEntries<string>([]);
	for (const code of codes) {
		const tag = languages.tagOf.get(code);
		if (!tag || (!asset && !keepsOrdinaryAddresses)) continue;
		const original = stored[code];
		const path = physical[code] ?? "";
		const own = resolved.get(path);
		if (!original) {
			if (asset)
				translations.set(tag, Object.hasOwn(stored, code) ? "blank" : null);
			if (Object.hasOwn(stored, code)) printed[code] = "";
		} else if (own) {
			printed[code] = path;
			if (own !== asset) translations.set(tag, own);
		} else if (missing.has(path)) {
			// Keep the address that activates the navigation locale without inventing an asset.
			ordinaryAddresses.set(tag, path);
			printed[code] = path;
		}
	}
	const former = new Map<string, string>();
	const formerAddresses = new Map<string, string>();
	const least = Object.keys(stored).sort(compareCodePoints)[0];
	if (!all && least !== undefined && !codes.includes(least)) {
		const current = recordFromEntries(
			codes
				.filter((code) => Object.hasOwn(stored, code))
				.map((code) => [code, stored[code]]),
		);
		const without = shownNavMedia(current, false, codes);
		if (without && codes.some((code) => without[code] !== shown[code])) {
			const raw = stored[least],
				file = typeof raw === "string" && raw ? resolved.get(raw) : "blank";
			if (file) {
				former.set(least, file);
				printed[least] = typeof raw === "string" ? raw : "";
			} else if (
				keepsOrdinaryAddresses &&
				typeof raw === "string" &&
				missing.has(raw)
			) {
				formerAddresses.set(least, raw);
				printed[least] = raw;
			}
		}
	}
	for (const [code, path] of formerCarriers) {
		const file = resolved.get(path);
		if (file !== undefined) {
			former.set(code, file);
			printed[code] = path;
		}
	}
	const placements = ordinaryNavigationFiles.get(ctx) ?? [];
	for (const [code, path] of Object.entries(printed)) {
		const file = mediaAssetIdSchema.safeParse(resolved.get(path));
		if (!file.success) continue;
		placements.push({
			asset: file.data,
			sourcePath: path,
			place,
			carrierClass: node.cls,
			role: mediaKind === "image" ? "icon" : "audio",
			language: code,
			layer: "ordinary",
		});
	}
	ordinaryNavigationFiles.set(ctx, placements);
	recordRespelling(ctx, node, key, printed, same);
	return node.take(
		key,
		new Set(
			Object.values(shown)
				.filter(Boolean)
				.map((path) => (keepsOrdinaryAddresses ? path : resolved.get(path)))
				.filter(Boolean),
		).size > 1
			? differs
			: same,
		() => ({
			asset,
			translations,
			overrides,
			former,
			ordinaryAddresses,
			formerAddresses,
		}),
	).value;
}

/** The two media maps of one menu, list item, form or registration block, each read into the
 *  one asset it names. `slots` are the two `MediaRefLocation` kinds the maps stand in. */
export function readNavMedia(
	ctx: ReadContext,
	node: JsonCursor,
	slots: { readonly image: string; readonly audio: string },
	place: HqPlace,
): {
	readonly icon?: string;
	readonly audioLabel?: string;
	readonly sharedMediaInAllLanguages?: {
		readonly icon?: true;
		readonly audioLabel?: true;
	};
	readonly mediaByLanguage?: Record<
		string,
		{
			icon?: string | null;
			audioLabel?: string | null;
			iconOverride?: string;
			iconAddressOverride?: string;
			ordinaryIconAddress?: string;
			audioLabelOverride?: string;
			audioAddressOverride?: string;
			ordinaryAudioAddress?: string;
		}
	>;
	readonly mediaByFormerCode?: Record<
		string,
		{
			icon?: string;
			audioLabel?: string;
			ordinaryIconAddress?: string;
			ordinaryAudioAddress?: string;
		}
	>;
} {
	if (!isMediaClass(node.cls))
		throw new Error(
			`The reader asked for the menu media of a ${node.cls}, which holds none. Read menu media only on a menu, a case list menu item, a form or a registration block.`,
		);
	const claims = CLAIMS[node.cls];
	const icon = readMap(
		ctx,
		node,
		"media_image",
		slots.image,
		"image",
		place,
		claims.image,
		claims.imageDiffers,
	);
	const audioLabel = readMap(
		ctx,
		node,
		"media_audio",
		slots.audio,
		"audio",
		place,
		claims.audio,
		claims.audioDiffers,
	);
	// The switch affects display. CommCare still packages the saved files.
	const sharedMediaInAllLanguages = {
		...(node.peek("use_default_image_for_all") === true && {
			icon: true as const,
		}),
		...(node.peek("use_default_audio_for_all") === true && {
			audioLabel: true as const,
		}),
	};
	node.derived("use_default_image_for_all", claims.imageForAll);
	node.derived("use_default_audio_for_all", claims.audioForAll);
	const byLanguage = recordFromEntries<{
		icon?: string | null;
		audioLabel?: string | null;
		iconOverride?: string;
		iconAddressOverride?: string;
		ordinaryIconAddress?: string;
		iconPackagedByLogo?: true;
		audioLabelOverride?: string;
		audioAddressOverride?: string;
		ordinaryAudioAddress?: string;
	}>([]);
	for (const [tag, file] of icon.translations ?? []) {
		byLanguage[tag] = { icon: file };
	}
	for (const [tag, file] of audioLabel.translations ?? []) {
		byLanguage[tag] = { ...byLanguage[tag], audioLabel: file };
	}
	for (const [tag, ordinaryIconAddress] of icon.ordinaryAddresses ?? [])
		byLanguage[tag] = { ...byLanguage[tag], ordinaryIconAddress };
	for (const [tag, ordinaryAudioAddress] of audioLabel.ordinaryAddresses ?? [])
		byLanguage[tag] = { ...byLanguage[tag], ordinaryAudioAddress };
	for (const [tag, file] of icon.overrides ?? [])
		byLanguage[tag] = {
			...byLanguage[tag],
			...("address" in file
				? { iconAddressOverride: file.address }
				: {
						iconOverride: file.asset,
						...(file.iconPackagedByLogo && { iconPackagedByLogo: true }),
					}),
		};
	for (const [tag, file] of audioLabel.overrides ?? [])
		byLanguage[tag] = {
			...byLanguage[tag],
			...("address" in file
				? { audioAddressOverride: file.address }
				: { audioLabelOverride: file.asset }),
		};
	const former = recordFromEntries<{
		icon?: string;
		audioLabel?: string;
		ordinaryIconAddress?: string;
		ordinaryAudioAddress?: string;
	}>([]);
	for (const [code, file] of icon.former ?? []) {
		former[code] = { icon: file };
	}
	for (const [code, file] of audioLabel.former ?? []) {
		former[code] = { ...former[code], audioLabel: file };
	}
	for (const [code, ordinaryIconAddress] of icon.formerAddresses ?? [])
		former[code] = { ...former[code], ordinaryIconAddress };
	for (const [code, ordinaryAudioAddress] of audioLabel.formerAddresses ?? []) {
		former[code] = { ...former[code], ordinaryAudioAddress };
	}
	return {
		...(Object.keys(sharedMediaInAllLanguages).length && {
			sharedMediaInAllLanguages,
		}),
		...(Object.keys(former).length && { mediaByFormerCode: former }),
		...(icon.asset && { icon: icon.asset }),
		...(audioLabel.asset && { audioLabel: audioLabel.asset }),
		...(Object.keys(byLanguage).length && { mediaByLanguage: byLanguage }),
	};
}
