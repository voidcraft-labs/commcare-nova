// lib/commcare/localization.ts
//
// Read-only Blueprint localization projection for CommCare wire emitters.
// Domain translation units remain the authority for identity, freshness, and
// fallback. Emitters ask this object for one unit in one/all app languages;
// they never walk the overlay or reinterpret review state themselves. The
// facade reads the language wire plan once, from the codes the document
// stores, and speaks WIRE CODES on its entire public surface — Nova's
// canonical language tags stay behind it.

import {
	type BlueprintDoc,
	effectiveAppLocalization,
	filledProse,
	installationLanguages,
	type LanguageTag,
	localizeTranslationUnit,
	makeTranslationUnitId,
	type ProseTemplate,
	printProseTemplate,
	snapshotTranslationUnits,
	TRANSLATION_FILL_ROLES,
	type TranslationUnitId,
	type Uuid,
	type WireStringSource,
} from "@/lib/domain";
import type { IconRef } from "@/lib/domain/builtinIcons";
import {
	activeRetainedMediaPlacements,
	formMediaSiteOwners,
	type MediaSite,
	mediaSiteKey,
	type NavigationMediaSite,
	navigationMediaSiteOwners,
} from "@/lib/domain/mediaPlacement";
import type { CalculatedSort, SearchInputGroup } from "@/lib/domain/modules";
import {
	type Media,
	type MediaAssetId,
	type MediaRole,
	type MediaValues,
	storedFormMedia,
} from "@/lib/domain/multimedia";
import {
	effectiveNavigationMediaLanguage,
	type NavigationMedia,
	navigationAudioAddress,
	navigationFilesInLanguage,
	navigationIconAddress,
	navigationMediaOverride,
	ordinaryNavigationAudioAddress,
	ordinaryNavigationIconAddress,
	storedNavigationFile,
} from "@/lib/domain/navigationMedia";
import { documentValue, isDeeplySettled } from "@/lib/domain/settled";
import {
	calculatedSortBaseWording,
	calculatedSortLabelTexts,
	searchGroupLabelIn,
	searchGroupLabels,
	searchInputGroupHintUnitId,
	searchInputGroupLabelUnitId,
} from "@/lib/domain/translationUnits";
import { planLanguageWire } from "./languageWire";
import {
	lookupHeadingLocale,
	lookupHeadingTexts,
} from "./lookupHeadingWording";
import {
	type NavigationLocaleFile,
	type NavigationLocaleRole,
	navigationMediaLocale,
} from "./multimedia/navigationMediaLocale";

export type WireLanguageMap = Record<string, string>;

export interface CommCareLocalization {
	/** Wire codes in `languageOrder` order. */
	readonly languages: readonly string[];
	readonly defaultLanguage: string;
	navigationMedia<T extends IconRef>(
		code: string,
		carrier: NavigationMedia<T>,
	): Pick<NavigationMedia<T>, "icon" | "audioLabel"> & {
		iconSourcePath?: string;
		audioSourcePath?: string;
		iconAddress?: string;
		audioAddress?: string;
	};
	formMediaSourcePath(
		code: string,
		bundle: Media | undefined,
		role: MediaRole,
	): string | undefined;
	retainedMediaSourcePath(site: MediaSite): string | undefined;
	navigationSourcePath(
		code: string,
		carrier: NavigationMedia,
		role: NavigationMediaSite["role"],
		layer: NavigationMediaSite["layer"],
	): string | undefined;
	menuMediaOverride(
		code: string,
		carrier: NavigationMedia,
	): Pick<NavigationMedia, "icon" | "audioLabel"> & {
		iconAddress?: string;
		audioAddress?: string;
	};
	storedMenuMedia(
		code: string,
		carrier: NavigationMedia,
	): {
		icon: ReturnType<typeof storedNavigationFile>;
		iconAddress?: string;
		audioLabel: ReturnType<typeof storedNavigationFile>;
		audioAddress?: string;
	};
	menuFileLocale(
		code: string,
		carrier: NavigationMedia,
		role: NavigationLocaleRole,
		forDefault: boolean,
		selected?: (wireCode: string, layer: "ordinary" | "override") => void,
	): NavigationLocaleFile | undefined;
	ordinaryMenuMedia(
		code: string,
		carrier: NavigationMedia,
	): {
		readonly icon?: IconRef | "blank" | null;
		readonly iconAddress?: string;
		readonly iconSourcePath?: string;
		readonly audioLabel?: MediaAssetId | "blank" | null;
		readonly audioAddress?: string;
	};
	media(wireCode: string, bundle: Media | undefined): MediaValues | undefined;
	/** The device language picker's label row for one wire code. */
	languageName(wireCode: string): string;
	wireText(wireCode: string, unitId: TranslationUnitId): string;
	/** `wireText` over a source that may join several units with one space. */
	wireTextFor(wireCode: string, source: WireStringSource): string;
	text(wireCode: string, unitId: TranslationUnitId): string;
	/** A prose unit in one language. */
	prose(wireCode: string, unitId: TranslationUnitId): ProseTemplate;
	/** Only configured languages. A missing submit label has the worker's
	 * own fixed default, independently of the app's source language. */
	formSubmitLabels(uuid: import("@/lib/domain").Uuid): WireLanguageMap;
	formSubmissionConfirmations(
		uuid: import("@/lib/domain").Uuid,
	): WireLanguageMap;
	searchGroupTextMap(
		group: SearchInputGroup,
		slot: "label" | "hint",
	): WireLanguageMap;
	/** The base text of a Search heading in a named or default locale. */
	searchGroupText(
		wireCode: string,
		unitId: TranslationUnitId,
		forDefault: boolean,
	): string | undefined;
	calculatedSortTextMap(sort: CalculatedSort): WireLanguageMap;
	calculatedSortText(
		wireCode: string,
		unitId: TranslationUnitId,
		forDefault: boolean,
	): string | undefined;
	textMap(unitId: TranslationUnitId): WireLanguageMap;
	lookupHeadingTextMap(
		unitId: TranslationUnitId,
	): Record<string, string | null>;
	lookupHeadingText(
		wireCode: string,
		unitId: TranslationUnitId,
		forDefault: boolean,
	): string | undefined;
	/** `textMap` over a source that may join several units with one space. */
	textMapFor(source: WireStringSource): WireLanguageMap;
	proseTextMap(unitId: TranslationUnitId): WireLanguageMap;
	proseOrSourceMap(
		unitId: TranslationUnitId | undefined,
		source: ProseTemplate,
	): Readonly<Record<string, ProseTemplate>>;
}

/**
 * Build one immutable lookup facade for an emission run. Missing and stale
 * entries intentionally resolve through `localizeTranslationUnit` to the
 * canonical source, which is Nova's authored fallback contract. A form's
 * itext (a label, hint, help text, validation message or option label) then
 * takes the fill HQ's form builder applies on every save
 * (`lib/domain/translationFill.ts::filledProse`), so a save changes no value
 * Nova wrote; every method reads one unit the same way.
 */
/** Each settled document's facade, by build profile. The facade only reads
 * the document, and an emitter builds one per form, so a document settled
 * all the way down (`isDeeplySettled`) keeps the one it was given; a document
 * with any part still open to a write gets a fresh one. */
const settledLocalizations = new WeakMap<
	BlueprintDoc,
	Map<Uuid | undefined, CommCareLocalization>
>();

export function commCareLocalization(
	given: BlueprintDoc,
	profileUuid?: Uuid,
): CommCareLocalization {
	const doc = documentValue(given);
	if (!isDeeplySettled(doc)) return localizationOf(doc, profileUuid);
	let byProfile = settledLocalizations.get(doc);
	if (byProfile === undefined) {
		byProfile = new Map();
		settledLocalizations.set(doc, byProfile);
	}
	const known = byProfile.get(profileUuid);
	if (known !== undefined) return known;
	const localization = localizationOf(doc, profileUuid);
	byProfile.set(profileUuid, localization);
	return localization;
}

function localizationOf(
	doc: BlueprintDoc,
	profileUuid?: Uuid,
): CommCareLocalization {
	const effective = effectiveAppLocalization(doc.localization);
	const order = installationLanguages(doc, profileUuid);
	const plan = planLanguageWire({
		...effective,
		languageOrder: order,
		defaultLanguage: order[0],
	});
	const tagByWireCode = new Map<string, LanguageTag>(
		[...plan.wireCodeByTag].map(([tag, code]) => [code, tag]),
	);
	const tagFor = (wireCode: string): LanguageTag => {
		const tag = tagByWireCode.get(wireCode);
		if (tag === undefined) {
			throw new Error(
				`CommCare localization was asked about wire code ${wireCode}, which the language wire plan did not assign. Read codes from this facade's own languages list.`,
			);
		}
		return tag;
	};

	const retainedFiles = activeRetainedMediaPlacements(doc);
	const navigationOwners = navigationMediaSiteOwners(doc);
	const formMediaOwners = formMediaSiteOwners(doc);
	const navigationSourcePath: CommCareLocalization["navigationSourcePath"] = (
		code,
		carrier,
		role,
		layer,
	) => {
		const owner = navigationOwners.get(carrier);
		if (!owner) return undefined;
		return retainedFiles.get(
			mediaSiteKey({ ...owner, role, language: code, layer }),
		)?.sourcePath;
	};

	const units = snapshotTranslationUnits(doc);
	const searchGroupByUnit = new Map(
		Object.values(doc.modules).flatMap((module) =>
			(module.caseListConfig?.searchInputGroups ?? []).flatMap((group) => [
				[searchInputGroupLabelUnitId(group.uuid), group] as const,
				...(group.hint === undefined
					? []
					: [[searchInputGroupHintUnitId(group.uuid), group] as const]),
			]),
		),
	);
	const requireUnit = (unitId: TranslationUnitId) => {
		const unit = units.get(unitId);
		if (unit === undefined) {
			throw new Error(
				`CommCare localization references unknown unit ${unitId}.`,
			);
		}
		return unit;
	};
	// A form's itext unit reads the form builder's fill on every method, so
	// each spelling of one unit in one language agrees.
	const value = (wireCode: string, unitId: TranslationUnitId) => {
		const unit = requireUnit(unitId);
		return TRANSLATION_FILL_ROLES.has(unit.role)
			? filledProse(doc, unit, tagFor(wireCode))
			: localizeTranslationUnit(doc, tagFor(wireCode), unit).effective;
	};

	const text = (wireCode: string, unitId: TranslationUnitId): string => {
		const localized = value(wireCode, unitId);
		if (typeof localized !== "string") {
			throw new Error(`CommCare localization expected text for ${unitId}.`);
		}
		return localized;
	};
	const prose = (
		wireCode: string,
		unitId: TranslationUnitId,
	): ProseTemplate => {
		const localized = value(wireCode, unitId);
		if (typeof localized === "string") {
			throw new Error(`CommCare localization expected prose for ${unitId}.`);
		}
		return localized;
	};
	const wireText = (wireCode: string, unitId: TranslationUnitId): string => {
		const localized = value(wireCode, unitId);
		return typeof localized === "string"
			? localized
			: printProseTemplate(localized, doc);
	};
	const wireTextFor = (wireCode: string, source: WireStringSource): string =>
		typeof source === "string"
			? wireText(wireCode, source)
			: source.map((unitId) => wireText(wireCode, unitId)).join(" ");
	const textFor = (wireCode: string, source: WireStringSource): string =>
		typeof source === "string"
			? text(wireCode, source)
			: source.map((unitId) => text(wireCode, unitId)).join(" ");

	return {
		languages: plan.languages,
		defaultLanguage: plan.defaultLanguage,
		navigationMedia(code, carrier) {
			const physical: { iconSourcePath?: string; audioSourcePath?: string } =
				{};
			const files = navigationFilesInLanguage(
				carrier,
				tagFor(code),
				effective,
				profileUuid === undefined ? undefined : order,
				({ role, wireCode, layer }) => {
					const slot = role === "icon" ? "iconSourcePath" : "audioSourcePath";
					physical[slot] = navigationSourcePath(
						wireCode,
						carrier,
						role === "icon" ? "icon" : "audio",
						layer,
					);
				},
			);
			return { ...files, ...physical };
		},
		formMediaSourcePath(code, bundle, role) {
			const owner = bundle && formMediaOwners.get(bundle);
			return (
				owner &&
				retainedFiles.get(mediaSiteKey({ ...owner, language: code, role }))
					?.sourcePath
			);
		},
		retainedMediaSourcePath: (site) =>
			retainedFiles.get(mediaSiteKey(site))?.sourcePath,
		navigationSourcePath,
		menuMediaOverride(code, carrier) {
			const tag = tagFor(code);
			return {
				icon: navigationMediaOverride(carrier, "icon", tag),
				iconAddress: navigationIconAddress(carrier, tag),
				audioLabel: navigationMediaOverride(carrier, "audioLabel", tag),
				audioAddress: navigationAudioAddress(carrier, tag),
			};
		},
		storedMenuMedia(code, carrier) {
			const tag = tagFor(code);
			return {
				icon: storedNavigationFile(carrier, "icon", tag),
				iconAddress: ordinaryNavigationIconAddress(carrier, tag),
				audioLabel: storedNavigationFile(carrier, "audioLabel", tag),
				audioAddress: ordinaryNavigationAudioAddress(carrier, tag),
			};
		},
		menuFileLocale(code, carrier, role, forDefault, selected) {
			return navigationMediaLocale(
				role,
				carrier,
				effective,
				tagFor(code),
				profileUuid === undefined ? undefined : order,
				forDefault,
				selected,
			);
		},
		ordinaryMenuMedia(code, carrier) {
			const tag = tagFor(code);
			const icon = effectiveNavigationMediaLanguage(
				carrier,
				"icon",
				tag,
				effective,
			);
			const audio = effectiveNavigationMediaLanguage(
				carrier,
				"audioLabel",
				tag,
				effective,
			);
			return {
				icon: storedNavigationFile(carrier, "icon", icon),
				iconAddress: ordinaryNavigationIconAddress(carrier, icon),
				iconSourcePath: navigationSourcePath(
					effective.wireCodes[icon] ?? icon,
					carrier,
					"icon",
					"ordinary",
				),
				audioLabel: storedNavigationFile(carrier, "audioLabel", audio),
				audioAddress: ordinaryNavigationAudioAddress(carrier, audio),
			};
		},
		media(wireCode, bundle) {
			return storedFormMedia(
				bundle,
				tagFor(wireCode),
				effective.defaultLanguage,
			);
		},
		languageName(wireCode) {
			const name = plan.nameByWireCode.get(wireCode);
			if (name === undefined) {
				throw new Error(
					`CommCare localization has no picker label for wire code ${wireCode}. Read codes from this facade's own languages list.`,
				);
			}
			return name;
		},
		wireText,
		wireTextFor,
		text,
		prose,
		formSubmitLabels(uuid) {
			const label = doc.forms[uuid]?.submitLabel;
			if (label === undefined) return {};
			const unitId = makeTranslationUnitId("form", uuid, "submit-label");
			return Object.fromEntries(
				plan.languages.flatMap((code) => {
					const tag = tagFor(code);
					const explicit =
						tag === effective.sourceLanguage
							? label.text
							: effective.translations[tag]?.[unitId]?.value;
					return typeof explicit === "string" ? [[code, explicit]] : [];
				}),
			);
		},
		formSubmissionConfirmations(uuid) {
			const confirmation = doc.forms[uuid]?.submissionConfirmation;
			if (confirmation === undefined) return {};
			const unit = makeTranslationUnitId(
				"form",
				uuid,
				"submission-confirmation",
			);
			const entries = Object.entries(confirmation.otherAccountLanguages ?? {});
			for (const code of plan.languages) {
				const tag = tagFor(code);
				const explicit =
					tag === effective.sourceLanguage
						? confirmation.text
						: effective.translations[tag]?.[unit]?.value;
				if (typeof explicit === "string") entries.push([code, explicit]);
			}
			return Object.fromEntries(entries);
		},
		searchGroupTextMap(group, slot) {
			const unit = requireUnit(
				slot === "hint"
					? searchInputGroupHintUnitId(group.uuid)
					: searchInputGroupLabelUnitId(group.uuid),
			);
			return Object.fromEntries(
				[...searchGroupLabels(doc, group, unit)].flatMap(([tag, label]) => {
					const code = effective.wireCodes[tag];
					return code === undefined ? [] : [[code, label]];
				}),
			);
		},
		searchGroupText(wireCode, unitId, forDefault) {
			const group = searchGroupByUnit.get(unitId);
			if (group === undefined) return undefined;
			const unit = requireUnit(unitId);
			const fallbacks =
				unit.role === "search-input-group-hint"
					? group.hintFallbacks
					: group.labelFallbacks;
			if (fallbacks === undefined) return undefined;
			const labels = searchGroupLabels(doc, group, unit);
			return searchGroupLabelIn(
				labels,
				tagFor(wireCode),
				forDefault ? order : effective.languageOrder,
				effective.wireCodes,
			);
		},
		calculatedSortTextMap(sort) {
			const unit = requireUnit(
				makeTranslationUnitId("case-sort", sort.uuid, "label"),
			);
			return calculatedSortLabelTexts(doc, sort, unit);
		},
		calculatedSortText(wireCode, unitId, forDefault) {
			return calculatedSortBaseWording(
				doc,
				requireUnit(unitId),
				tagFor(wireCode),
				forDefault ? order : effective.languageOrder,
			);
		},
		textMap(unitId) {
			return Object.fromEntries(
				plan.languages.map((wireCode) => [wireCode, text(wireCode, unitId)]),
			);
		},
		lookupHeadingTextMap(unitId) {
			return (
				lookupHeadingTexts(doc, requireUnit(unitId)) ??
				Object.fromEntries(
					plan.languages.map((wireCode) => [wireCode, text(wireCode, unitId)]),
				)
			);
		},
		lookupHeadingText(wireCode, unitId, forDefault) {
			const texts = lookupHeadingTexts(doc, requireUnit(unitId));
			return texts === undefined
				? undefined
				: lookupHeadingLocale(
						texts,
						wireCode,
						(forDefault ? order : effective.languageOrder).map(
							(tag) => effective.wireCodes[tag],
						),
					);
		},
		textMapFor(source) {
			return Object.fromEntries(
				plan.languages.map((wireCode) => [wireCode, textFor(wireCode, source)]),
			);
		},
		proseTextMap(unitId) {
			return Object.fromEntries(
				plan.languages.map((wireCode) => [
					wireCode,
					printProseTemplate(prose(wireCode, unitId), doc),
				]),
			);
		},
		proseOrSourceMap(unitId, source) {
			return Object.fromEntries(
				plan.languages.map((wireCode) => [
					wireCode,
					unitId === undefined ? source : prose(wireCode, unitId),
				]),
			);
		},
	};
}

/** Repeat one language-neutral wire value into every configured locale. */
export function repeatForLanguages(
	wireCodes: readonly string[],
	value: string,
): WireLanguageMap {
	return Object.fromEntries(wireCodes.map((wireCode) => [wireCode, value]));
}
