/**
 * Meet one generated app with the app a CommCare HQ target holds.
 *
 * HQ's import replaces every top-level key an update's body carries and
 * keeps every key it leaves out (`models/applications.py::
 * _merge_source_into_app`). Three keys hold Nova's values beside the
 * target's own: `translations`, `add_ons` and `profile`. Each is projected
 * here from one read of the app's source, the publish's last read before
 * its import: Nova's part carries Nova's values, the target's part carries
 * the read's, and a key whose result equals the read is left out of the
 * body, so HQ keeps what it holds there.
 *
 * - `translations`: per language, the target's keys (`appStringKeys.ts`)
 *   kept verbatim, and Nova's values for its own. A generated key HQ holds
 *   is dropped, since it would name the wrong menu or form after a rename,
 *   as is the name of a language the app no longer has. On a deployment
 *   whose app Nova brought in from CommCare HQ (`languageNames: "target"`),
 *   every language's display name is the target's: a name it holds is
 *   carried and an absent one stays absent.
 * - `add_ons`: the needed slugs `true` over the target's map. Nova never
 *   writes `false`.
 * - `profile`: the two settings Nova holds always at Nova's value; the
 *   fifteen seeded constants (`appProfileSettings.ts`) only where the target
 *   holds no value, and never on a deployment whose app Nova brought in
 *   (`seeds: "target"`); the derived custom property as the target's Search
 *   advisory allows; every other key and section kept.
 *
 * - `case_sharing`: Nova's app leaves it out when it shares no cases, so an
 *   update writes `false` over a target that holds `true`.
 *
 * Beside the body it returns the ownership descriptor the drift baseline
 * records: what Nova owns inside the three keys, read from what Nova set
 * and never from the body's bytes, which carry the target's values too.
 *
 * Pure: no I/O.
 */

import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import {
	OWNED_PROFILE_PROPERTY_KEYS,
	SEEDED_PROFILE_PROPERTIES,
} from "./appProfileSettings";
import { translationKeyOwner } from "./appStringKeys";
import { NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS } from "./derivedProfile";
import type { HqAppSource } from "./hq/appSource";
import { hqProfileValueText } from "./targetFacts";
import type { HqApplication, HqApplicationProfile } from "./types";

/** How this app's derived Search profile intent meets one HQ target. */
export type DerivedProfileTargetState =
	| "not-needed"
	| "available"
	| "missing"
	| "unverified";

/**
 * What Nova owns inside the keys HQ holds beside Nova's own. Structurally
 * `lib/deployment/types.ts::AppOwnership`.
 */
export interface TargetOwnership {
	/** A complete app whose menu settings this authoring model has accounted for. */
	readonly menuLayouts?: true;
	readonly addOns: readonly string[];
	readonly profileProperties: readonly string[];
	readonly profileCustomProperties: readonly string[];
	/** Absent on baselines recorded before Nova authored profile features. */
	readonly profileFeatures?: readonly string[];
	readonly autoGpsCapture: boolean;
	/** Absent on baselines recorded before Nova owned case sharing. */
	readonly caseSharing?: boolean;
}

/**
 * Who fills what an app made in CommCare HQ never set. `"target"` on a
 * deployment whose live app mapping is `adopted` (Nova brought the app in),
 * `"nova"` everywhere else.
 */
export type TargetFill = "nova" | "target";

/** Whose display name a language carries on the target. */
export interface TranslationsOverlayOptions {
	readonly languageNames: TargetFill;
}

/** Who writes a seeded setting the target holds no value for. */
export interface ProfileOverlayOptions {
	readonly seeds: TargetFill;
}

type Translations = Record<string, Record<string, string>>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
	return canonicalJsonText(left) === canonicalJsonText(right);
}

/**
 * A setting HQ's build writes nothing for: absent, or a stored value
 * `targetFacts.ts::hqProfileValueText` reads as none (`null`, `""`, `false`,
 * `0`, or no value a setting holds). The `.ccz` reads the project space's
 * settings by the same function, so after a publish seeds every such key the
 * archive and HQ's build of that project space state one profile.
 */
function holdsNoValue(bag: Record<string, unknown>, key: string): boolean {
	return !Object.hasOwn(bag, key) || hqProfileValueText(bag[key]) === null;
}

/**
 * The `translations` an update sends, or `undefined` where it equals the
 * target's. Its languages are Nova's and every one the target holds, and an
 * entry left with no key is left out.
 *
 * A key that is a language's code is that language's display name. With
 * `languageNames: "nova"` Nova writes its own label where it has one and
 * drops every name the target holds; with `"target"`
 * the key is carried as the target holds it, an absent one stays absent,
 * and Nova's label is not written. A key is judged as HQ's build writes it
 * (`appStringKeys.ts::translationKeyOwner`), so one that sets another string
 * than its own name there (` modules.m0`, a key holding `=` or a line break)
 * is never carried.
 */
export function projectTranslationsForTarget(
	application: Pick<HqApplication, "langs" | "translations">,
	current: Pick<HqAppSource, "langs" | "translations">,
	options: TranslationsOverlayOptions,
): Translations | undefined {
	const codes = new Set([...application.langs, ...current.langs]);
	const targetNames = options.languageNames === "target";
	const languages = [
		...new Set([
			...application.langs,
			...Object.keys(application.translations ?? {}),
			...Object.keys(current.translations),
		]),
	];
	const projected: Translations = {};
	for (const language of languages) {
		const entry: Record<string, string> = {};
		for (const [key, value] of Object.entries(
			current.translations[language] ?? {},
		)) {
			const owner = translationKeyOwner(key, codes);
			if (owner === "target" || (targetNames && owner === "language-name")) {
				entry[key] = value;
			}
		}
		for (const [key, value] of Object.entries(
			application.translations?.[language] ?? {},
		)) {
			if (targetNames && translationKeyOwner(key, codes) === "language-name") {
				continue;
			}
			if (value !== "") entry[key] = value;
		}
		if (Object.keys(entry).length > 0) projected[language] = entry;
	}
	return sameJson(projected, current.translations) ? undefined : projected;
}

/**
 * The `add_ons` an update sends, or `undefined` where it equals the
 * target's: the target's map with every needed slug `true`.
 */
export function projectAddOnsForTarget(
	application: Pick<HqApplication, "add_ons">,
	current: Pick<HqAppSource, "addOns">,
): Record<string, boolean> | undefined {
	const projected: Record<string, boolean> = { ...current.addOns };
	for (const slug of neededAddOns(application)) projected[slug] = true;
	return sameJson(projected, current.addOns) ? undefined : projected;
}

/** The slugs the generated body sets, which are exactly the ones it needs. */
function neededAddOns(
	application: Pick<HqApplication, "add_ons">,
): readonly string[] {
	return Object.entries(application.add_ons ?? {})
		.filter(([, on]) => on)
		.map(([slug]) => slug);
}

/** The derived custom properties the generated body carries. */
function derivedProperties(
	application: Pick<HqApplication, "profile">,
): Readonly<Record<string, string>> {
	const generated = application.profile?.custom_properties ?? {};
	return Object.fromEntries(
		NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS.flatMap((key) => {
			const value = generated[key];
			return Object.hasOwn(generated, key) && typeof value === "string"
				? [[key, value]]
				: [];
		}),
	);
}

const SEEDED_KEYS: ReadonlySet<string> = new Set(
	SEEDED_PROFILE_PROPERTIES.map(({ key }) => key),
);

/**
 * The `profile` an update sends, or `undefined` where it equals the
 * target's.
 *
 * `properties`: each of the two settings Nova holds at Nova's value; each
 * seeded constant at the target's value where it holds one, else Nova's
 * under `seeds: "nova"` and left as the target holds it (absent, or a value
 * HQ's build writes nothing for) under `seeds: "target"`; every other key as
 * the target holds it. `custom_properties`: under `unverified` the target's
 * bag unchanged, since an inconclusive advisory cannot justify changing it;
 * otherwise the derived keys set where the state is `available` and removed
 * where it is not. Every other section is kept.
 */
export function projectProfileForTarget(
	application: Pick<HqApplication, "profile">,
	current: HqApplicationProfile,
	targetState: DerivedProfileTargetState,
	options: ProfileOverlayOptions,
): HqApplicationProfile | undefined {
	const generated = application.profile?.properties ?? {};
	const currentProperties = isRecord(current.properties)
		? current.properties
		: {};
	const properties: Record<string, unknown> = { ...currentProperties };
	for (const [key, value] of Object.entries(generated)) {
		if (
			SEEDED_KEYS.has(key) &&
			(options.seeds === "target" || !holdsNoValue(currentProperties, key))
		) {
			continue;
		}
		properties[key] = value;
	}

	const currentCustom = isRecord(current.custom_properties)
		? current.custom_properties
		: {};
	let customProperties: Record<string, unknown> = currentCustom;
	if (targetState !== "unverified") {
		customProperties = { ...currentCustom };
		for (const key of NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS) {
			delete customProperties[key];
		}
		if (targetState === "available") {
			Object.assign(customProperties, derivedProperties(application));
		}
	}

	const projected: HqApplicationProfile = { ...current };
	const currentFeatures = isRecord(current.features) ? current.features : {};
	const packages = application.profile?.features?.dependencies;
	if (Array.isArray(packages) && packages.length > 0) {
		projected.features = { ...currentFeatures, dependencies: packages };
	} else if (
		Object.hasOwn(currentFeatures, "dependencies") &&
		!(
			Array.isArray(currentFeatures.dependencies) &&
			currentFeatures.dependencies.length === 0
		)
	) {
		const features = { ...currentFeatures };
		delete features.dependencies;
		projected.features = features;
	}
	if (
		Object.keys(properties).length > 0 ||
		Object.hasOwn(current, "properties")
	) {
		projected.properties = properties;
	}
	if (
		Object.keys(customProperties).length > 0 ||
		Object.hasOwn(current, "custom_properties")
	) {
		projected.custom_properties = customProperties;
	}
	return sameJson(projected, current) ? undefined : projected;
}

/**
 * The body an update sends and its ownership: `application` with the three
 * keys projected onto `current`, each left out where it equals HQ's, and
 * `_attachments` kept last. `options` says who fills what the target never
 * set: its language names (`projectTranslationsForTarget`) and its seeded
 * settings (`projectProfileForTarget`).
 */
export function projectApplicationForTarget(
	application: HqApplication,
	current: HqAppSource,
	targetState: DerivedProfileTargetState,
	options: TranslationsOverlayOptions &
		ProfileOverlayOptions & { readonly trackSearchResultMode?: boolean },
): {
	readonly application: HqApplication;
	readonly ownership: TargetOwnership;
} {
	const translations = projectTranslationsForTarget(application, current, {
		languageNames: options.languageNames,
	});
	const addOns = projectAddOnsForTarget(application, current);
	const profile = projectProfileForTarget(
		application,
		current.profile,
		targetState,
		{ seeds: options.seeds },
	);
	/* `_attachments` must stay last in serialized HQ JSON. HQ consumes it as
	 * upload bytes rather than ordinary app source, and Nova's stable JSON
	 * tests pin that order. */
	const {
		build_profiles: _buildProfiles,
		translations: _translations,
		add_ons: _addOns,
		profile: _profile,
		_attachments: attachments,
		...rest
	} = application;
	/* An app that doesn't share cases leaves `case_sharing` out, and HQ keeps a
	 * key an update leaves out. Where the target shares cases (Nova shared
	 * them before, or someone turned it on there and the person chose to
	 * publish over it), the update writes the off Nova holds. */
	const caseSharingOff =
		!Object.hasOwn(application, "case_sharing") &&
		current.raw.case_sharing === true;
	const body: HqApplication = {
		...rest,
		...(caseSharingOff && { case_sharing: false }),
		...(translations !== undefined && { translations }),
		...(addOns !== undefined && { add_ons: addOns }),
		...(profile !== undefined && { profile }),
		_attachments: attachments,
	};
	return {
		application: body,
		ownership: {
			menuLayouts: true,
			addOns: [...neededAddOns(application)].sort(),
			profileProperties: [...OWNED_PROFILE_PROPERTY_KEYS],
			profileFeatures: ["dependencies"],
			profileCustomProperties:
				targetState === "available" || options.trackSearchResultMode
					? [...NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS]
					: [],
			autoGpsCapture: Object.hasOwn(application, "auto_gps_capture"),
			// Every update writes case sharing: the app's choice where it holds
			// one, and off over a target that shares cases where it holds none.
			caseSharing: true,
		},
	};
}

/**
 * Nova's part of a profile as one HQ read holds it: the `properties` and
 * `custom_properties` keys `ownership` names, each as HQ holds it, an absent
 * key staying absent. The drift comparison compares this part alone; the
 * rest is the target's, which the overlay carries.
 */
/* HQ's settings page posts an empty multi-select as `[]`, and its profile
 * writes `<dependencies>` only for a non-empty list
 * (`templates/app_manager/profile.xml`), so an empty selection is no selection:
 * a save of that page with nothing chosen changes nothing Nova owns. */
function withoutEmptyDependencies(
	features: Record<string, unknown>,
): Record<string, unknown> {
	const { dependencies, ...rest } = features;
	return Array.isArray(dependencies) && dependencies.length === 0
		? rest
		: features;
}

export function ownedProfilePart(
	profile: unknown,
	ownership: Pick<
		TargetOwnership,
		"profileProperties" | "profileCustomProperties" | "profileFeatures"
	>,
): Record<string, Record<string, unknown>> {
	const bag = isRecord(profile) ? profile : {};
	const pick = (section: unknown, keys: readonly string[]) => {
		const picked: Record<string, unknown> = {};
		if (!isRecord(section)) return picked;
		for (const key of keys) {
			if (Object.hasOwn(section, key)) picked[key] = section[key];
		}
		return picked;
	};
	return {
		properties: pick(bag.properties, ownership.profileProperties),
		...(ownership.profileFeatures && {
			features: withoutEmptyDependencies(
				pick(bag.features, ownership.profileFeatures),
			),
		}),
		custom_properties: pick(
			bag.custom_properties,
			ownership.profileCustomProperties,
		),
	};
}

/**
 * The ownership of the empty shell a first publish creates: no add-on and no
 * profile key, and Auto Capture Location where the shell carries the key. It
 * is recorded with the `create` baseline and decides no comparison, which
 * reads only `modules` while the origin is `create`.
 */
export function shellOwnership(
	shell: Partial<Pick<HqApplication, "auto_gps_capture">>,
): TargetOwnership {
	return {
		addOns: [],
		profileProperties: [],
		profileCustomProperties: [],
		autoGpsCapture: Object.hasOwn(shell, "auto_gps_capture"),
	};
}
