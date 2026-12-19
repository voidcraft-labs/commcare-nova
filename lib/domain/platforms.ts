// lib/domain/platforms.ts
//
// Where an app runs, and what each feature does there. An app declares Web
// Apps, Android or both (`appSettings.runsOnlyOn`, absent for both), and this
// file is the one reader of what that declaration means (`declaredPlatforms`).
//
// `PLATFORM_FEATURES` states, per feature an author can use, whether each
// platform runs it, ignores it, cannot run it or runs it differently, with
// the clause a person reads about it. A feature one declared platform cannot
// run is refused at the commit gate: a structural use by the platform rule
// (`lib/commcare/validator/rules/platforms.ts`), an expression leaf by the
// checker's `platform-unavailable`. The table stands for the surface
// manifest's per-platform readings and is held to them by
// `lib/commcare/surface/__tests__/platformFeatures.test.ts`; the detectors
// that find each use in a document are `platformUses.ts`.
//
// Every string that names one platform inside a sentence builds it from
// `inPlatform` (a worker is in Web Apps and on Android), and every string
// that names a declaration builds it from `platformDeclarationPhrase`.

import type { BlueprintDoc } from "./blueprint";
import type { Expression } from "./expression/types";
import type { FieldKind } from "./fields";
import { nameNeedsWebApps } from "./portableName";
import {
	questionDisplayPlatformIds,
	questionDisplayPlatforms,
} from "./questionDisplayPlatforms";

const connectFormLocation =
	"every form a worker submits includes the device's location if CommCare has location permission and the device gets a GPS fix";

export const CONNECT_LOCATION_ON_ENABLE = `Once the Connect version is installed on Android, ${connectFormLocation}.`;

export const CONNECT_LOCATION_ON_DISABLE =
	"After Connect is turned off, Android follows this app's location settings. Workers see the change after installing the next released version.";

export const PLATFORMS = ["web-apps", "android"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Each platform's name, as Nova says it to people. */
export const PLATFORM_LABELS: Readonly<Record<Platform, string>> = {
	"web-apps": "Web Apps",
	android: "Android",
};

/** The three declarations, by what `runsOnlyOn` holds ("both" is absent). */
export const PLATFORM_DECLARATION_LABELS = {
	both: "Web Apps and Android",
	"web-apps": "Web Apps only",
	android: "Android only",
} as const satisfies Readonly<Record<"both" | Platform, string>>;

/** Where each declaration puts the app's workers, the line under its label
 * wherever a person chooses one: App settings and the review of an app
 * brought in from CommCare HQ. */
export const PLATFORM_DECLARATION_LINES = {
	both: "In a browser on CommCare HQ, and in the CommCare app on phones and tablets",
	"web-apps": "In a browser on CommCare HQ",
	android: "In the CommCare app on phones and tablets",
} as const satisfies Readonly<Record<"both" | Platform, string>>;

const BOTH: readonly Platform[] = Object.freeze(["web-apps", "android"]);
const WEB_APPS_ONLY: readonly Platform[] = Object.freeze(["web-apps"]);
const ANDROID_ONLY: readonly Platform[] = Object.freeze(["android"]);

/** The platforms the app declares, in `PLATFORMS` order: the one reader of
 * what `runsOnlyOn` means. One of three frozen arrays, so a caller may
 * compare by reference. */
export function declaredPlatforms(
	doc: Pick<BlueprintDoc, "appSettings">,
): readonly Platform[] {
	switch (doc.appSettings.runsOnlyOn) {
		case "web-apps":
			return WEB_APPS_ONLY;
		case "android":
			return ANDROID_ONLY;
		default:
			return BOTH;
	}
}

export function declaresWebApps(
	doc: Pick<BlueprintDoc, "appSettings">,
): boolean {
	return declaredPlatforms(doc).includes("web-apps");
}

export function declaresAndroid(
	doc: Pick<BlueprintDoc, "appSettings">,
): boolean {
	return declaredPlatforms(doc).includes("android");
}

function declarationKey(platforms: readonly Platform[]): "both" | Platform {
	const webApps = platforms.includes("web-apps");
	const android = platforms.includes("android");
	if (webApps && android) return "both";
	if (webApps) return "web-apps";
	if (android) return "android";
	throw new Error(
		"A declaration names at least one platform, and this one names none. Pass declaredPlatforms(doc), or a non-empty list of platforms.",
	);
}

/** "Web Apps and Android", "Web Apps only" or "Android only". */
export function platformDeclarationLabel(
	platforms: readonly Platform[],
): string {
	return PLATFORM_DECLARATION_LABELS[declarationKey(platforms)];
}

/** One platform with its own preposition: "in Web Apps" or "on Android". */
export function inPlatform(platform: Platform): "in Web Apps" | "on Android" {
	return platform === "web-apps" ? "in Web Apps" : "on Android";
}

/** The phrase after "runs": "in Web Apps and on Android", "only in Web Apps", "only on Android". */
export function platformDeclarationPhrase(
	platforms: readonly Platform[],
): string {
	const key = declarationKey(platforms);
	return key === "both"
		? `${inPlatform("web-apps")} and ${inPlatform("android")}`
		: `only ${inPlatform(key)}`;
}

function capitalized(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export const PLATFORM_FEATURE_READINGS = [
	"runs",
	"ignored",
	"unavailable",
	"different",
] as const;
export type PlatformFeatureReading = (typeof PLATFORM_FEATURE_READINGS)[number];

export type PlatformBehavior =
	| {
			readonly reading: "runs" | "ignored" | "different";
			/** What the worker meets there, a clause that starts lower case and has no final period. */
			readonly note?: string;
	  }
	| {
			readonly reading: "unavailable";
			readonly note: string;
			/** A whole sentence offering the way that runs on both, when one exists. */
			readonly remedy?: string;
	  };

/** The agent voice of a refusal: present exactly when one reading is `unavailable`. */
export interface PlatformRefusalCopy {
	/** After the subject: "is a date-and-time question". */
	readonly what: string;
	/** One or two sentences: what goes wrong there. */
	readonly why: string;
	/** After "You can": the way that runs on every declared platform. */
	readonly alternative: string;
	/** Replaces the generated narrowing sentence (Connect). */
	readonly closing?: string;
	/** Replaces the generated picker line where the way forward is the feature's own. */
	readonly pickerLine?: string;
}

/**
 * What a project space must have for one platform's reading to hold. The
 * platform's own reading in the row is the satisfied one; `unavailable` is
 * what the worker meets where the project space lacks a requirement. The
 * document gate never reads it: an app is valid whatever project space it
 * is published to. Publishing checks `capability` and asks a person to
 * confirm `planFeature` (their public names are in
 * `lib/publish/projectSpaceCompatibility.ts` and `lib/publish/planFeatures.ts`,
 * which `lib/commcare/__tests__/targetConditions.test.ts` holds these ids
 * to), and Preview reads a confirmation on record where it is bound to a
 * project space.
 */
export interface PlatformTargetCondition {
	/** The platform whose reading depends on the project space. */
	readonly platform: Platform;
	/** Why, as a whole sentence a person reads. */
	readonly reason: string;
	/** The project-space capability a publish checks before it writes. */
	readonly capability: "address-search";
	/** The plan feature a publish asks a person to confirm, since no API key reads a plan. */
	readonly planFeature: "geocoder";
	/** What the worker meets where the project space lacks a requirement. */
	readonly unavailable: {
		readonly reading: "unavailable";
		/** A clause that starts lower case and has no final period. */
		readonly note: string;
	};
}

export interface PlatformFeature {
	readonly label: string;
	/** Whether a feature occurs only in slots or also in expressions. The
	 * platform rule owns slots and the checker owns expression leaves. */
	readonly channel: "structure" | "expression";
	readonly webApps: PlatformBehavior;
	readonly android: PlatformBehavior;
	readonly refusal?: PlatformRefusalCopy;
	/** The question kind this feature is, where it is one. */
	readonly fieldKind?: FieldKind;
	/** Where one platform's reading holds only on a project space that has what it needs. */
	readonly targetCondition?: PlatformTargetCondition;
}

/**
 * What a worker meets in Web Apps after choosing a case from a case list
 * menu entry. Formplayer steps a view command back over the choice
 * (`session/MenuSession.java::getNextScreen`, `isViewCommand` then
 * `stepBack`), and the entry still needs it, so the case list shows again.
 * A menu that chose its case first does not list its own entry, since that
 * case is already chosen (`MenuLoader.addRelevantCommandEntries`).
 */
const CASE_LIST_MENU_ITEM_WEB_APPS_NOTE =
	"choosing a case shows the case list again";

export const PLATFORM_FEATURE_IDS = [
	"datetime-question",
	"answer-name-requires-android",
	"answer-root-name-requires-android",
	"advanced-index-name-requires-android",
	"advanced-case-property-name-requires-android",
	"web-case-property-read",
	"web-case-preload",
	"web-apps-form-behavior",
	"case-list-android-lookup",
	"case-list-icon-actions",
	"saved-form-descriptor",
	"case-list-here",
	"worker-distance",
	"sort-by-distance",
	"forms-read-search",
	"register-after-empty-search",
	"search-on-clear",
	"list-first",
	"several-cases",
	"form-submit-wording",
	"form-submission-confirmation",
	"auto-select-confirm",
	"search-field-single-date",
	"search-field-multiple-choice",
	"connect-app",
	"case-list-search-text",
	"case-list-lookup-count",
	"case-list-lookup-optional-counts",
	"case-list-lookup-values",
	"window-width",
	"location-question",
	"barcode-question",
	"image-question",
	"image-size",
	"audio-question",
	"video-question",
	"question-pages",
	"number-keypad",
	...questionDisplayPlatformIds,
	"android-app-question",
	"android-app-answer",
	"plain-text",
	"choice-media",
	"help-media",
	"label-inline-video",
	"label-qr-code",
	"label-spoken-text",
	"row-starting-value",
	"confirm-message",
	"now",
	"today",
	"random-and-unique-id",
	"pause",
	"date-as-number",
	"json-property",
	"case-conversion",
	"text-pattern",
	"device-id",
	"app-version",
	"clock-drift",
	"app-language",
	"entry-points",
	"case-list-menu-item",
	"case-list-registration-media",
	"menu-badge",
	"named-case-tile",
	"details-tile",
	"search-result-detail-text",
	"raw-custom-tile-field",
	"raw-grouped-tile-body-field",
	"tile-grouping",
	"web-tile-connection-name",
	"case-list-empty-text",
	"case-list-continue-label",
	"case-list-faster-loading",
	"tile-alignment",
	"tile-border-and-shading",
	"column-hidden-from-results",
	"case-list-sort-label",
	"link-column",
	"formatted-case-text",
	"case-image-descriptions",
	"case-map-location",
	"case-map-fallback-locations",
	"case-map-layers",
	"search-screen-text",
	"search-address-picker",
	"search-choice-translation-label",
	"search-field-checks",
	"search-starting-dates",
	"barcode-search-field",
	"search-for-blank",
	"search-field-groups",
	"search-unmatched-heading",
	"search-missing-heading-wording",
	"search-original-validation-context",
	"earlier-search-answers",
	"hidden-search-field",
	"search-first",
	"search",
	"skip-to-results",
	"after-submit-home",
	"first-menu-previous",
	"after-submit-several-destinations",
	"menu-layout",
	"app-logo",
	"required-android-apps",
	"saved-forms",
	"incomplete-forms",
	"connect-location-capture",
] as const;
export type PlatformFeatureId = (typeof PLATFORM_FEATURE_IDS)[number];

/** The features a declaration can refuse, in `PLATFORM_FEATURE_IDS` order. */
export const REFUSABLE_PLATFORM_FEATURE_IDS = [
	"datetime-question",
	"answer-name-requires-android",
	"answer-root-name-requires-android",
	"advanced-index-name-requires-android",
	"advanced-case-property-name-requires-android",
	"web-case-property-read",
	"web-case-preload",
	"case-list-icon-actions",
	"case-list-here",
	"worker-distance",
	"sort-by-distance",
	"list-first",
	"several-cases",
	"auto-select-confirm",
	"search-field-single-date",
	"search-field-multiple-choice",
	"connect-app",
	"case-list-search-text",
	"case-list-lookup-count",
	"window-width",
	"android-app-question",
	"search-result-detail-text",
	"web-tile-connection-name",
	"search-choice-translation-label",
	"search-unmatched-heading",
	"search-missing-heading-wording",
	"search-original-validation-context",
	"earlier-search-answers",
] as const satisfies readonly PlatformFeatureId[];
export type RefusablePlatformFeatureId =
	(typeof REFUSABLE_PLATFORM_FEATURE_IDS)[number];

export const PLATFORM_FEATURES: Readonly<
	Record<PlatformFeatureId, PlatformFeature>
> = {
	"answer-name-requires-android": {
		label: "Answer names reserved in Web Apps",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "it would read this answer as an instruction",
			remedy: "Give the answer a different ID.",
		},
		android: { reading: "runs" },
		refusal: {
			what: "has an answer ID reserved in Web Apps",
			why: "Web Apps would read this answer as an instruction when the worker submits the form.",
			alternative: "give the answer a different ID",
		},
	},
	"answer-root-name-requires-android": {
		label: "Submitted answer roots with non-ASCII characters",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "it cannot open a form with this answer root",
			remedy: "Use an answer root with ASCII characters.",
		},
		android: { reading: "runs" },
		refusal: {
			what: "uses an answer root with non-ASCII characters",
			why: "Web Apps cannot open a form with this answer root.",
			alternative: "use an answer root with ASCII characters",
		},
	},
	"advanced-index-name-requires-android": {
		label: "Case Management connection names with non-ASCII characters",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "it cannot save a form session containing this connection name",
			remedy: "Use a connection name with ASCII characters.",
		},
		android: { reading: "runs" },
		refusal: {
			what: "writes a connection name with non-ASCII characters",
			why: "Web Apps cannot save a form session containing this connection name. A root block fails on opening. A repeated block fails when a row is added.",
			alternative: "use a connection name with ASCII characters",
		},
	},
	"advanced-case-property-name-requires-android": {
		label: "Advanced case property names with non-ASCII characters",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "it cannot open a form that writes this property name",
			remedy: "Use Android for a form that saves this property.",
		},
		android: { reading: "runs" },
		refusal: {
			what: "writes a case property name with non-ASCII characters",
			why: "Web Apps cannot open a form that writes this property.",
			alternative: "run the app on Android",
		},
	},
	"web-case-property-read": {
		label: "A case property name only Web Apps can read",
		channel: "expression",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "some supported Android devices cannot read this property name",
		},
		refusal: {
			what: "reads a case property by a name that needs Web Apps",
			why: "Some supported Android devices cannot read this property name.",
			alternative: "choose a property Android can read",
			pickerLine:
				"Some supported Android devices can't read this name. You can choose another property.",
		},
	},
	"web-case-preload": {
		label: "A starting value only Web Apps can read",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "some supported Android devices cannot read this property name",
		},
		refusal: {
			what: "opens a form with a case property that needs Web Apps",
			why: "Some supported Android devices cannot read the name in a starting value.",
			alternative: "choose a property Android can read",
		},
	},
	"datetime-question": {
		label: "Date and time questions",
		channel: "structure",
		fieldKind: "datetime",
		webApps: {
			reading: "unavailable",
			note: "there's no entry for a date and time, so a worker can't answer one",
			remedy:
				"Ask for a date question and a time question instead, joined in a hidden value as the workflows guide shows.",
		},
		android: { reading: "runs" },
		refusal: {
			what: "is a date-and-time question",
			why: "Web Apps has no entry for a date and time, so a worker there can't answer it, and a form that holds it may not submit.",
			alternative: "ask for a date question and a time question instead",
			pickerLine:
				"Not available in Web Apps. You can ask for a date and a time as two questions, or change where this app runs in App settings.",
		},
	},
	"web-apps-form-behavior": {
		label: "Form behavior in Web Apps",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "the form opens and submits as any other form",
		},
	},
	"case-list-android-lookup": {
		label: "Case lookup with an Android app",
		channel: "structure",
		webApps: {
			reading: "ignored",
			note: "the case list opens without the lookup action",
		},
		android: { reading: "runs" },
	},
	"case-list-icon-actions": {
		label: "Submit from a case list icon",
		channel: "structure",
		webApps: { reading: "runs" },
		android: { reading: "unavailable", note: "raw `jr://` path as text" },
		refusal: {
			what: "has an icon that submits a form",
			why: "Android shows the image path as text and cannot run the action.",
			alternative: "remove the action from the icon",
			pickerLine:
				"Available only in Web Apps. You can change where this app runs in App settings.",
		},
	},
	"saved-form-descriptor": {
		label: "Saved form label",
		channel: "structure",
		webApps: {
			reading: "ignored",
			note: "the form saves as usual without using the label",
		},
		android: { reading: "runs" },
	},
	"case-list-here": {
		label: "here() in a case list",
		channel: "expression",
		webApps: {
			reading: "unavailable",
			note: "the worker's location isn't known there, so here() reads blank, or a fixed place while the list is built",
		},
		android: { reading: "runs" },
		refusal: {
			what: "reads here(), the worker's location",
			why: "Web Apps doesn't know where the worker is, so here() reads blank there, or a fixed place while the list is built.",
			alternative: "take here() out of this value",
		},
	},
	"worker-distance": {
		label: "Distance from worker",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "the worker's current location isn't known there, so a case's distance from it can't be shown",
		},
		android: { reading: "runs" },
		refusal: {
			what: "shows each case's distance from the worker",
			why: "Web Apps doesn't know where the worker is, so it can't show how far away each case is.",
			alternative: "show the saved location instead",
		},
	},
	"sort-by-distance": {
		label: "Case lists ordered by distance",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "the worker's current location isn't known there, so cases can't be ordered by their distance from it",
		},
		android: { reading: "runs" },
		refusal: {
			what: "orders cases by distance from the worker",
			why: "Web Apps doesn't know the worker's current location.",
			alternative:
				"choose a different default order or run this app on Android",
		},
	},
	"forms-read-search": {
		label: "Forms that read the search",
		channel: "structure",
		webApps: {
			reading: "runs",
			note: "a form opened from a link, an entry point or the menu a registration returns to reads each Search field's starting value, not what the worker searched for",
		},
		android: {
			reading: "different",
			note: 'a form opens for a case the phone already holds. Choosing another case ends the session with "Session Refresh Required". The form can read the returned cases. A rule that reaches a Search answer stops the form',
		},
	},
	"register-after-empty-search": {
		label: "Registration after an empty Search",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "an empty search shows a message and offers no registration form",
		},
	},
	"search-on-clear": {
		label: "Search again after clearing",
		channel: "structure",
		webApps: {
			reading: "runs",
			note: "clearing searches again on screens at least 992 pixels wide",
		},
		android: {
			reading: "ignored",
			note: "the search screen has no Clear button",
		},
	},
	"list-first": {
		label: "Case list first",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "a menu that searches can't open on its case list first, and CommCare HQ turns such a menu to Search first when its case list is saved there",
			remedy:
				"You can open the menu on Search first, which Android still opens on its case list.",
		},
		android: { reading: "runs" },
		refusal: {
			what: "opens on its case list before Search",
			why: "CommCare HQ no longer offers the case list first for a menu that searches in Web Apps, and turns such a menu to Search first when its case list is saved there.",
			alternative:
				"open the menu on Search first, which Android still opens on its case list",
			pickerLine:
				"Not available in Web Apps. You can open this menu on Search first, which Android still opens on its case list, or change where this app runs in App settings.",
		},
	},
	"several-cases": {
		label: "Choosing several cases",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "the menu stops at the home screen, so a worker can't reach the form",
			remedy: "You can let workers choose one case at a time.",
		},
		refusal: {
			what: "lets workers choose several cases at once",
			why: "Android can't choose several cases from one list, so a worker there stops at the home screen and never reaches the form.",
			alternative: "let workers choose one case",
		},
	},
	"form-submit-wording": {
		label: "Form submit button wording",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "workers finish with the device's own button",
		},
	},
	"form-submission-confirmation": {
		label: "Form submission confirmation",
		channel: "structure",
		webApps: { reading: "runs" },
		android: { reading: "ignored", note: "standard receipt" },
	},
	"auto-select-confirm": {
		label: "Automatically choosing a record with a confirmation screen",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "a single matching record cannot open its confirmation screen",
			remedy:
				"You can let workers choose the record or run this form on Android.",
		},
		android: { reading: "runs" },
		refusal: {
			what: "automatically chooses a single record before its confirmation screen",
			why: "Web Apps cannot continue when exactly one record matches this list.",
			alternative:
				"let workers choose the record, remove this confirmation, or run the app on Android",
		},
	},
	"search-field-single-date": {
		label: "Single-date Search fields",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "the field isn't shown, so a search runs without it",
			remedy: "A date range Search field runs on both.",
		},
		refusal: {
			what: "asks for a single date",
			why: "Android doesn't show a single-date Search field, so a search there runs without it.",
			alternative: "ask for a date range, which both platforms show",
		},
	},
	"search-field-multiple-choice": {
		label: "Multiple-choice Search fields",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "the field isn't shown, so a search runs without it",
			remedy: "A checkboxes Search field or a single-choice one runs on both.",
		},
		refusal: {
			what: "lets workers pick several choices",
			why: "Android doesn't show a multiple-choice Search field, so a search there runs without it.",
			alternative:
				"show the choices as checkboxes or let workers pick one, which both platforms show",
		},
	},
	"connect-app": {
		label: "CommCare Connect",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "workers sign in to a Connect app only in the Connect app on Android",
		},
		android: {
			reading: "runs",
			note: "the Connect app installs it and signs workers in with PersonalID",
		},
		refusal: {
			what: "is a CommCare Connect app",
			why: "Connect workers open it only in the Connect app on Android: CommCare HQ gives them no password, so they can't sign in to Web Apps.",
			alternative: "turn Connect off",
			closing:
				'You can set the app to run only on Android (updateApp/update_app, runs_only_on "android"), or remove the Connect activities and clear the app’s roles (configureConnect/configure_connect, roles []).',
			pickerLine:
				"Not available for a Connect app. You can turn off Connect, then choose this.",
		},
	},
	"case-list-lookup-count": {
		label: "Companion lookup count",
		channel: "expression",
		webApps: {
			reading: "unavailable",
			note: "the Android companion app cannot return a result in Web Apps",
		},
		android: {
			reading: "runs",
			note: "the number of distinct result keys from the companion app, blank when it supplies no result",
		},
		refusal: {
			what: "reads the companion lookup count",
			why: "Only Android can receive the companion app’s result.",
			alternative: "take the read out",
		},
	},
	"case-list-lookup-optional-counts": {
		label: "Optional companion lookup results",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "the calculation runs without companion results",
		},
		android: {
			reading: "runs",
			note: "the calculation can use any results the companion returned",
		},
	},
	"case-list-lookup-values": {
		label: "Opening value and companion results",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "only the computed opening value is available",
		},
		android: {
			reading: "runs",
			note: "the opening value comes before any returned counts",
		},
	},
	"case-list-search-text": {
		label: "Case list search text",
		channel: "expression",
		webApps: {
			reading: "unavailable",
			note: "the case list keeps no search text, so the read is always blank",
		},
		android: {
			reading: "runs",
			note: "the text the worker typed in the case list's search box, blank when there's none",
		},
		refusal: {
			what: "reads the case list's search text",
			why: "Web Apps keeps no case list search text, so the read is always blank there.",
			alternative: "take the read out",
		},
	},
	"window-width": {
		label: "Window width",
		channel: "expression",
		webApps: {
			reading: "runs",
			note: "the width of the worker's browser window, sent each time a menu or a list loads",
		},
		android: {
			reading: "unavailable",
			note: "there's no window width, so a screen that reads it can't open",
		},
		refusal: {
			what: "reads the window width",
			why: "Android has no window width, so a screen that reads it can't open there.",
			alternative: "take the read out",
		},
	},
	"location-question": {
		label: "Location questions",
		channel: "structure",
		fieldKind: "geopoint",
		webApps: {
			reading: "different",
			note: "the worker places a point on a map, with no altitude or accuracy",
		},
		android: {
			reading: "runs",
			note: "the device records its location, with altitude and accuracy",
		},
	},
	"barcode-question": {
		label: "Barcode questions",
		channel: "structure",
		fieldKind: "barcode",
		webApps: { reading: "different", note: "the worker types the code" },
		android: { reading: "runs", note: "the camera scans it" },
	},
	"image-question": {
		label: "Image questions",
		channel: "structure",
		fieldKind: "image",
		webApps: {
			reading: "different",
			note: "the worker attaches a JPG, JPEG or PNG file of up to 4 MB",
		},
		android: {
			reading: "runs",
			note: "the worker takes a picture with the camera or chooses one, up to 15 MB",
		},
	},
	"image-size": {
		label: "Photo size",
		channel: "structure",
		webApps: { reading: "ignored", note: "the original file is sent" },
		android: {
			reading: "runs",
			note: "larger JPEG and PNG photos are resized before sending",
		},
	},
	"audio-question": {
		label: "Audio questions",
		channel: "structure",
		fieldKind: "audio",
		webApps: {
			reading: "different",
			note: "the worker attaches an MP3, WAV, OGG, AMR, QCP or 3GA file of up to 4 MB",
		},
		android: {
			reading: "runs",
			note: "the worker records it in the app, up to 15 MB",
		},
	},
	"video-question": {
		label: "Video questions",
		channel: "structure",
		fieldKind: "video",
		webApps: {
			reading: "different",
			note: "the worker attaches an MP4, MPG, MPEG, MPG4, MPEG4, M4V, 3GP, 3GPP, 3GP2 or 3G2 file of up to 4 MB",
		},
		android: {
			reading: "runs",
			note: "the worker records a video with the camera or chooses one, up to 15 MB",
		},
	},
	"question-pages": {
		label: "Question pages",
		channel: "structure",
		webApps: { reading: "ignored", note: "the whole form shows on one page" },
		android: { reading: "runs", note: "each page shows on its own screen" },
	},
	...questionDisplayPlatforms,
	"android-app-question": {
		label: "Question answered by an Android app",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "shows a placeholder and cannot open the Android app",
		},
		android: {
			reading: "runs",
			note: "the worker opens an installed app and returns its answer to the form",
		},
		refusal: {
			what: "opens another app on Android",
			why: "Web Apps cannot open the app a worker needs to answer this question.",
			alternative: "let the worker enter the answer directly",
			pickerLine:
				"This question needs Android. You can change where the app runs in App settings.",
		},
	},
	"android-app-answer": {
		label: "Answer from another question’s Android app",
		channel: "structure",
		webApps: {
			reading: "ignored",
			note: "the worker answers the ordinary question",
		},
		android: {
			reading: "runs",
			note: "the worker opens the other question’s app to answer this question",
		},
	},
	"number-keypad": {
		label: "Number keypad",
		channel: "structure",
		webApps: {
			reading: "different",
			note:
				"an answer must be digits, with an optional + or - in front and an optional decimal " +
				"part, so a space or a dash inside it is refused",
		},
		android: {
			reading: "runs",
			note:
				"the keypad offers digits, a period, a dash, a plus and a space; a + or - only " +
				"starts the answer, and it takes one period",
		},
	},
	"plain-text": {
		label: "Text shown as typed",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "a tag in the text shows as formatting, and a choice or a help text still shows its formatting",
		},
		android: { reading: "runs" },
	},
	"choice-media": {
		label: "Pictures and sound on choices",
		channel: "structure",
		webApps: { reading: "ignored", note: "choices show their text only" },
		android: { reading: "runs" },
	},
	"help-media": {
		label: "Help media",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "it shows only when the help has text",
		},
		android: { reading: "runs" },
	},
	"label-inline-video": {
		label: "Inline video on a question",
		channel: "structure",
		webApps: {
			reading: "ignored",
			note: "the question shows no inline video",
		},
		android: {
			reading: "runs",
			note: "it plays inside the question, in the place of its QR code or image",
		},
	},
	"label-qr-code": {
		label: "QR code on a question",
		channel: "structure",
		webApps: { reading: "ignored", note: "the question shows no QR code" },
		android: {
			reading: "runs",
			note: "it takes the place of the question's image",
		},
	},
	"label-spoken-text": {
		label: "Spoken text on a question",
		channel: "structure",
		webApps: { reading: "ignored", note: "the question has no speaker button" },
		android: {
			reading: "different",
			note: "the speaker button shows only when the question has no audio",
		},
	},
	/**
	 * A Hidden Value in a repeat that holds both a starting value and a
	 * calculation. The row's insertion sets the starting value, and Core runs
	 * the row's calculations without the ones that insertion already
	 * triggered (`FormDef.java::createNewRepeat`, `initTriggerablesRootedBy`).
	 * Formplayer loads the form again on each request and runs every
	 * calculation (`FormSession.initialize`); Android keeps the value until
	 * the calculation runs again (`FormEntryActivity.saveAnswersForCurrentScreen`).
	 */
	"row-starting-value": {
		label: "Starting value beside a calculation in a repeat",
		channel: "structure",
		webApps: {
			reading: "different",
			note:
				"the worker's next answer works out the calculation again, so the " +
				"starting value is gone before the form is sent",
		},
		android: {
			reading: "runs",
			note:
				"the starting value stays, and is sent, until the calculation runs " +
				"again: when something it reads changes, or a screen holding an " +
				"answer is saved",
		},
	},
	"confirm-message": {
		label: "Message confirmation",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "the message is confirmed when the worker submits the form",
		},
		android: {
			reading: "runs",
			note: "the worker can check the box to confirm",
		},
	},
	now: {
		label: "now()",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "it reads the server's clock, and a calculated value that uses it changes each time the worker answers a question",
		},
		android: { reading: "runs", note: "it reads the phone's clock" },
	},
	today: {
		label: "today()",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "the day comes from the server's clock, in the browser's time zone",
		},
		android: {
			reading: "runs",
			note: "the day comes from the phone's clock and time zone",
		},
	},
	"random-and-unique-id": {
		label: "random() and uuid()",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "a calculated value that uses them changes each time the worker answers a question",
		},
		android: { reading: "runs" },
	},
	pause: {
		label: "sleep()",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "it pauses each time the worker answers a question",
		},
		android: {
			reading: "runs",
			note: "it pauses only when a value it depends on changes",
		},
	},
	"date-as-number": {
		label: "A date read as a number",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "the number is counted in the server's time zone, UTC, not the worker's",
		},
		android: { reading: "runs" },
	},
	"json-property": {
		label: "json-property()",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "a value that isn't text reads blank",
		},
		android: {
			reading: "different",
			note: "a value that isn't text reads as its JSON text",
		},
	},
	"case-conversion": {
		label: "lower-case() and upper-case()",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "letters change by the server's language rules",
		},
		android: {
			reading: "different",
			note: "letters change by the phone's language rules",
		},
	},
	"text-pattern": {
		label: "Pattern matches and replace()",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "letter and digit classes match only English letters and digits",
		},
		android: {
			reading: "different",
			note: "letter and digit classes match every alphabet, and named groups need Android 8 or later",
		},
	},
	"device-id": {
		label: "Device ID",
		channel: "expression",
		webApps: { reading: "different", note: "it reads Formplayer" },
		android: { reading: "runs", note: "it reads the phone's own ID" },
	},
	"app-version": {
		label: "App version",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "it reads Formplayer's version, not the app's",
		},
		android: {
			reading: "runs",
			note: "it reads the app's version on the phone",
		},
	},
	"clock-drift": {
		label: "Clock drift",
		channel: "expression",
		webApps: { reading: "different", note: "it's always 0" },
		android: {
			reading: "runs",
			note: "the whole hours the phone's clock was ahead of the server's when it last reached the server",
		},
	},
	"app-language": {
		label: "App language",
		channel: "expression",
		webApps: {
			reading: "different",
			note: "it's the worker's language in menus and case lists and when a form opens, and may differ on later answers in a form",
		},
		android: { reading: "runs" },
	},
	"entry-points": {
		label: "Deep links",
		channel: "structure",
		webApps: { reading: "different", note: "a link opens it in the browser" },
		android: {
			reading: "different",
			note: "only another app or CommCare Connect can open it, and it ignores display conditions",
		},
	},
	"case-list-menu-item": {
		label: "Case list menu entries",
		channel: "structure",
		webApps: {
			reading: "different",
			note: CASE_LIST_MENU_ITEM_WEB_APPS_NOTE,
		},
		android: {
			reading: "runs",
			note: "with no case details, choosing a case returns to the home screen, and with them, Done returns to the list",
		},
	},
	"case-list-registration-media": {
		label: "Icon and spoken label on Register",
		channel: "structure",
		webApps: { reading: "ignored", note: "the button shows its text only" },
		android: { reading: "runs" },
	},
	"menu-badge": {
		label: "Menu badges",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "a badge that is empty or reads 0 is hidden, and one longer than three characters shows as 999+ when it reads as a whole number, otherwise as its first three characters and two dots",
		},
	},
	"named-case-tile": {
		label: "Named image and text positions",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "icon fields show the stored image path",
		},
	},
	"details-tile": {
		label: "Tile layout in Details",
		channel: "structure",
		webApps: { reading: "runs" },
		android: { reading: "ignored", note: "the fields appear in ordinary rows" },
	},
	"search-result-detail-text": {
		label: "Columns that need Search to open first or use submitted answers",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "the case list can open before Search and the results carry no submitted answers",
		},
		refusal: {
			what: "needs Search to open first or uses a submitted Search answer",
			why: "Android can open local cases before Search and does not keep submitted answers with the results.",
			alternative: "use a property on the selected case instead",
			pickerLine:
				"Available only in Web Apps. You can change where this app runs in App settings.",
		},
	},
	"raw-custom-tile-field": {
		label: "A raw field in a Results tile",
		channel: "structure",
		webApps: { reading: "runs", note: "the field stays hidden" },
		android: {
			reading: "different",
			note: "the cell displays the stored value",
		},
	},
	"raw-grouped-tile-body-field": {
		label: "A Search Only or address field in a tile group",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "the saved value shows with each case below the heading",
		},
		android: { reading: "runs" },
	},
	"case-list-empty-text": {
		label: "Your own empty case list text",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "an empty list keeps the phone's own wording",
		},
	},
	"case-list-continue-label": {
		label: "Your own Continue label",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "the label shows only on Continue after choosing several cases",
		},
		android: {
			reading: "ignored",
			note: "the phone keeps its own wording for Continue",
		},
	},
	"case-list-faster-loading": {
		label: "Faster case list loading",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "the whole list loads later and nothing is kept between visits",
		},
		android: { reading: "runs" },
	},
	"tile-grouping": {
		label: "Grouped tiles",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "the list shows every case as its own tile",
		},
	},
	"web-tile-connection-name": {
		label: "A grouped tile’s connection name",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "the worker cannot read this connection name",
		},
		refusal: {
			what: "groups tiles by a connection name Android cannot read",
			why: "Android parses the grouping when it reads the app's case list.",
			alternative: "choose a connection name Android can read",
			pickerLine:
				"This connection name is available in Web Apps. You can change where the app runs in App settings.",
		},
	},
	"tile-alignment": {
		label: "Tile cell alignment",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "only Middle vertical alignment takes effect",
		},
	},
	"tile-border-and-shading": {
		label: "Tile borders and shading",
		channel: "structure",
		webApps: { reading: "runs" },
		android: { reading: "ignored", note: "cells show no border or shading" },
	},
	"column-hidden-from-results": {
		label: "Columns hidden from Results",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "workers can still search by it, and sort by it only from Sort by",
		},
		android: { reading: "runs" },
	},
	"case-list-sort-label": {
		label: "Names in Sort by",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "only a case tile list's Sort By lists the column under its name",
		},
		android: { reading: "runs" },
	},
	"case-map-location": {
		label: "Case map locations",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "workers see the location in Results only on a named tile or below the heading in a group of custom tiles. Details shows the coordinates. If the project space has the case list map, workers can see each case's first location on it",
		},
		android: { reading: "runs" },
	},
	"case-image-descriptions": {
		label: "Case image descriptions",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "a case list image shows without its description",
		},
	},
	"case-map-fallback-locations": {
		label: "Several case map locations",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "a case whose first location is blank is marked at the next location that holds one",
		},
	},
	"case-map-layers": {
		label: "Case map boundaries and points",
		channel: "structure",
		webApps: {
			reading: "ignored",
			note: "the map shows case locations without additional boundaries, points or their colors",
		},
		android: { reading: "runs" },
	},
	"formatted-case-text": {
		label: "Formatted case text",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "case lists show the saved Markdown, details format it, and tiles read inline HTML",
		},
	},
	"link-column": {
		label: "Link columns",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "the case list shows the address as plain text rather than a link, and only the case's details show it as a link",
		},
	},
	"search-address-picker": {
		label: "Address search field",
		channel: "structure",
		webApps: {
			reading: "runs",
			note: "chooses an address and fills linked Search fields",
		},
		android: {
			reading: "ignored",
			note: "the address field is absent and linked fields keep their ordinary inputs",
		},
		targetCondition: {
			platform: "web-apps",
			reason:
				"Web Apps searches for addresses only where the project space has advanced case search and the Geocoder plan feature.",
			capability: "address-search",
			planFeature: "geocoder",
			unavailable: {
				reading: "unavailable",
				note: "the address field is unavailable",
			},
		},
	},
	"search-choice-translation-label": {
		label: "Search choices with translation-key labels",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "the choices keep their saved values and show blank labels",
		},
		android: {
			reading: "unavailable",
			note: "it cannot display these Search choices",
		},
		refusal: {
			what: "uses translation keys for the labels of a Search field's choices",
			why: "Android cannot open Search when it shows these choices.",
			alternative: "use a choice label that returns text",
		},
	},
	"search-screen-text": {
		label: "Search screen title, subtitle and hints",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "the Search screen shows none of them",
		},
	},
	"search-field-checks": {
		label: "Required Search fields and checks",
		channel: "structure",
		webApps: {
			reading: "runs",
			note: "the app checks the answer before it searches",
		},
		android: {
			reading: "ignored",
			note: "the search runs without checking the answer",
		},
	},
	"search-starting-dates": {
		label: "Starting dates for Search",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "a calculation uses the server's calendar, and the Search screen needs readable dates",
		},
		android: {
			reading: "different",
			note: "a calculation uses the worker’s time zone, and the Search screen keeps a value it cannot turn into dates",
		},
	},
	"barcode-search-field": {
		label: "Barcode Search fields",
		channel: "structure",
		webApps: { reading: "ignored", note: "it's a plain text box" },
		android: { reading: "runs", note: "the camera can scan a code into it" },
	},
	"search-for-blank": {
		label: "Searching for blank",
		channel: "structure",
		webApps: {
			reading: "runs",
			note: "a box under the field also finds cases where it's blank",
		},
		android: {
			reading: "ignored",
			note: "the Search screen shows the field alone",
		},
	},
	"search-field-groups": {
		label: "Search headings",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "the Search screen shows the fields in order",
		},
	},
	"search-unmatched-heading": {
		label: "Search fields with an unmatched heading",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "the Search screen does not open",
			remedy: "Put each field under a heading.",
		},
		android: {
			reading: "runs",
			note: "the Search screen shows the fields in order",
		},
		refusal: {
			what: "has a Search field assigned to a heading the screen does not have",
			why: "Web Apps does not display this Search screen.",
			alternative: "put the field under a heading",
		},
	},
	"search-missing-heading-wording": {
		label: "Search headings with missing wording",
		channel: "structure",
		webApps: {
			reading: "unavailable",
			note: "the server cannot find the wording for a heading",
			remedy: "Use a heading with its own wording.",
		},
		android: {
			reading: "runs",
			note: "the Search screen shows the fields in order",
		},
		refusal: {
			what: "has a Search heading whose wording cannot be found",
			why: "Formplayer looks for that wording before it opens Search in Web Apps.",
			alternative: "use a heading with its own wording",
		},
	},
	"search-original-validation-context": {
		label: "Search checks that call the original context",
		channel: "expression",
		webApps: {
			reading: "unavailable",
			note: "the server stops Search when it evaluates the check",
			remedy: "Use the field’s current answer in the check.",
		},
		android: {
			reading: "ignored",
			note: "the Search screen sends the answer without running the check",
		},
		refusal: {
			what: "uses the original context in a Search check",
			why: "Formplayer cannot evaluate the saved check.",
			alternative: "check the field’s current answer",
		},
	},
	"earlier-search-answers": {
		label: "Answers from an earlier Search",
		channel: "expression",
		webApps: { reading: "runs" },
		android: {
			reading: "unavailable",
			note: "the phone keeps the results of the earlier Search without its answers",
		},
		refusal: {
			what: "reads answers from an earlier Search",
			why: "Android keeps the results of an earlier Search without the answers the worker entered.",
			alternative:
				"use a property of the selected case or an answer from the current Search",
		},
	},
	"hidden-search-field": {
		label: "Hidden Search values",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "the value shows on the Search screen, and the worker can change it",
		},
	},
	"search-first": {
		label: "Search first",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "the case list opens first, and Search opens the Search screen",
		},
	},
	search: {
		label: "Search",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "different",
			note: "a search that finds nothing stays on the Search screen, and each case a worker opens from the results is followed by a sync",
		},
	},
	"skip-to-results": {
		label: "Results first",
		channel: "structure",
		webApps: { reading: "runs" },
		android: {
			reading: "ignored",
			note: "the case list opens first, and Search opens the Search screen",
		},
	},
	"after-submit-home": {
		label: "App home after submit",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "after submit, App home and First menu both open the app's first menu",
		},
		android: {
			reading: "different",
			note: "after submit, App home opens the CommCare home screen, and First menu opens the app's first menu",
		},
	},
	"first-menu-previous": {
		label: "Selected case on the first menu",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "returning to the first menu opens it with a fresh case choice",
		},
		android: {
			reading: "different",
			note: "returning to the first menu keeps the chosen case for the next form that uses it",
		},
	},
	"after-submit-several-destinations": {
		label: "Several after-submit destinations",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "after submit, only the first destination that applies opens, and when the otherwise applies it opens instead of any destination set to run every time",
		},
		android: { reading: "runs" },
	},
	"menu-layout": {
		label: "Menu layout",
		channel: "structure",
		webApps: {
			reading: "runs",
			note: "grids show text and icons without spoken labels",
		},
		android: {
			reading: "runs",
			note: "workers can press and hold a grid tile to hear its spoken label",
		},
	},
	"app-logo": {
		label: "App logo",
		channel: "structure",
		webApps: { reading: "runs" },
		android: { reading: "ignored", note: "the app shows no logo" },
	},
	"required-android-apps": {
		label: "Required Android apps",
		channel: "structure",
		webApps: {
			reading: "ignored",
			note: "workers can open the app in a browser",
		},
		android: {
			reading: "runs",
			note: "workers need every selected app installed",
		},
	},
	"saved-forms": {
		label: "Saved forms",
		channel: "structure",
		webApps: {
			reading: "ignored",
			note: "workers can't look back at forms they have sent",
		},
		android: {
			reading: "runs",
			note: "workers open them from the home screen",
		},
	},
	"incomplete-forms": {
		label: "Incomplete forms",
		channel: "structure",
		webApps: {
			reading: "different",
			note: "the setting shows or hides the list, and every unfinished form is kept either way",
		},
		android: { reading: "runs" },
	},
	"connect-location-capture": {
		label: "Automatic location",
		channel: "structure",
		webApps: { reading: "ignored", note: "forms are sent with no location" },
		android: {
			reading: "runs",
			note: "includes the device location if the worker allows access and the device gets a fix",
		},
	},
};

export function platformBehavior(
	feature: PlatformFeatureId,
	platform: Platform,
): PlatformBehavior {
	const row = PLATFORM_FEATURES[feature];
	return platform === "web-apps" ? row.webApps : row.android;
}

/** The first platform of `platforms`, in `PLATFORMS` order, where the feature reads `unavailable`. */
export function unavailablePlatform(
	feature: PlatformFeatureId,
	platforms: readonly Platform[],
): Platform | undefined {
	return PLATFORMS.find(
		(platform) =>
			platforms.includes(platform) &&
			platformBehavior(feature, platform).reading === "unavailable",
	);
}

/** Whether a declaration refuses the feature, and where: what every offering site asks. */
export function platformRefusal(
	feature: PlatformFeatureId,
	platforms: readonly Platform[],
):
	| { readonly feature: PlatformFeatureId; readonly platform: Platform }
	| undefined {
	const platform = unavailablePlatform(feature, platforms);
	return platform === undefined ? undefined : { feature, platform };
}

const FEATURE_BY_FIELD_KIND: ReadonlyMap<FieldKind, PlatformFeatureId> =
	new Map(
		PLATFORM_FEATURE_IDS.flatMap((id) => {
			const kind = PLATFORM_FEATURES[id].fieldKind;
			return kind === undefined ? [] : [[kind, id] as const];
		}),
	);

/** The feature a question kind is, if any. */
export function featureForFieldKind(
	kind: FieldKind,
): PlatformFeatureId | undefined {
	return FEATURE_BY_FIELD_KIND.get(kind);
}

/** The feature an expression node is on its own, without typing, if it is
 * one the checker can refuse. */
export function expressionLeafFeature(
	expression: Expression,
): PlatformFeatureId | undefined {
	if (
		expression.kind === "term" &&
		(expression.term.kind === "form-case" ||
			(expression.term.kind === "prop" && !expression.term.searchIndexKey)) &&
		nameNeedsWebApps(expression.term.property)
	)
		return "web-case-property-read";
	if (expression.kind === "here") return "case-list-here";
	if (
		expression.kind === "term" &&
		expression.term.kind === "input" &&
		expression.term.originalSearchContext
	)
		return "search-original-validation-context";
	if (expression.kind === "case-list-lookup-count")
		return "case-list-lookup-count";
	if (
		expression.kind === "case-list-lookup-counts" &&
		expression.includesOpeningValue
	)
		return "case-list-lookup-values";
	if (expression.kind === "case-list-search-text")
		return "case-list-search-text";
	if (
		expression.kind === "term" &&
		expression.term.kind === "session-context" &&
		expression.term.field === "window_width"
	)
		return "window-width";
	return undefined;
}

/**
 * The feature's stated difference on each platform of `platforms`: the
 * guide's per-feature sentence and the builder's note. An unavailable
 * reading speaks its note and remedy; any other reading with a note speaks
 * the note; a reading with no note says nothing.
 */
export function platformSentence(
	feature: PlatformFeatureId,
	platforms: readonly Platform[] = PLATFORMS,
): string {
	const pieces: string[] = [];
	for (const platform of PLATFORMS) {
		if (!platforms.includes(platform)) continue;
		const behavior = platformBehavior(feature, platform);
		if (behavior.reading === "unavailable") {
			pieces.push(`Not available ${inPlatform(platform)}: ${behavior.note}.`);
			if (behavior.remedy !== undefined) pieces.push(behavior.remedy);
		} else if (behavior.note !== undefined)
			pieces.push(`${capitalized(inPlatform(platform))}, ${behavior.note}.`);
		const condition = PLATFORM_FEATURES[feature].targetCondition;
		if (condition?.platform === platform)
			pieces.push(
				`${condition.reason} Where it doesn't, ${condition.unavailable.note}.`,
			);
	}
	return pieces.join(" ");
}

/** A feature whose reading on one platform depends on the project space, with its uses' condition. */
export function targetConditionOf(
	feature: PlatformFeatureId,
): PlatformTargetCondition | undefined {
	return PLATFORM_FEATURES[feature].targetCondition;
}

/** Every feature with a target condition, in table order. */
export const TARGET_CONDITIONED_FEATURES: readonly PlatformFeatureId[] =
	PLATFORM_FEATURE_IDS.filter(
		(id) => PLATFORM_FEATURES[id].targetCondition !== undefined,
	);

/** The line a picker or menu shows beside a choice it withholds: what
 * withholds it, then the way forward. */
export function platformPickerLine(refusal: {
	readonly feature: PlatformFeatureId;
	readonly platform: Platform;
}): string {
	return (
		PLATFORM_FEATURES[refusal.feature].refusal?.pickerLine ??
		`Not available ${inPlatform(refusal.platform)}. You can change where this app runs in App settings.`
	);
}

function otherPlatform(platform: Platform): Platform {
	return platform === "web-apps" ? "android" : "web-apps";
}

/**
 * The agent and MCP voice of a refusal: the validator's message for a
 * feature a declared platform cannot run. Names the subject, the
 * declaration, why the platform can't run it, and both ways forward.
 */
export function platformRefusalMessage(options: {
	readonly feature: PlatformFeatureId;
	readonly platform: Platform;
	readonly platforms: readonly Platform[];
	readonly subject: string;
}): string {
	const row = PLATFORM_FEATURES[options.feature];
	const copy = row.refusal;
	const declaration = platformDeclarationPhrase(options.platforms);
	if (copy === undefined)
		return `${options.subject} uses ${row.label}, which isn't available ${inPlatform(options.platform)}, and the app runs ${declaration}.`;
	const lead = `${options.subject} ${copy.what}, and the app runs ${declaration}. ${copy.why}`;
	if (copy.closing !== undefined) return `${lead} ${copy.closing}`;
	const other = otherPlatform(options.platform);
	const otherAudience =
		other === "web-apps" ? "Web Apps" : "the CommCare app on Android";
	return `${lead} You can ${copy.alternative}, or, if workers use only ${otherAudience}, set the app to run ${platformDeclarationPhrase([other])} (updateApp/update_app, runs_only_on "${other}").`;
}

/**
 * The features the app's declaration refuses, in table order, each as
 * "<label>, not in Web Apps" or "<label>, not on Android": the overview's
 * `notOffered`, so a model reads what it can't use before it tries.
 */
export function featuresNotOffered(
	doc: Pick<BlueprintDoc, "appSettings">,
): string[] {
	const platforms = declaredPlatforms(doc);
	return PLATFORM_FEATURE_IDS.flatMap((id) => {
		const platform = unavailablePlatform(id, platforms);
		return platform === undefined
			? []
			: [`${PLATFORM_FEATURES[id].label}, not ${inPlatform(platform)}`];
	});
}

/** The guide's platform sentence for a question kind, over both platforms,
 * or "" for a kind that is no platform feature. */
export function platformSentenceForFieldKind(kind: FieldKind): string {
	const feature = featureForFieldKind(kind);
	return feature === undefined ? "" : platformSentence(feature, PLATFORMS);
}
