// lib/domain/localization.ts
//
// Persisted app-language vocabulary. Worker-facing strings remain canonical
// on their owning Blueprint entities; this app-level overlay stores only
// target-language values and their review provenance. The effective
// English-only state is derived by `effectiveAppLocalization` and is never
// backfilled.

import { z } from "zod";
import { type ProseTemplate, proseTemplateSchema } from "./prose";
import { ownRecordSchema, recordFromEntries } from "./records";

/**
 * An app language is a three-part identity: which language (ISO 639:2023
 * Set 3, individual living languages only), which writing system when the
 * language is customarily written in more than one (ISO 15924), and which
 * regional conventions when meaningful alternatives exist (ISO 3166-1
 * alpha-2). Names and text direction are derived from the identity through
 * `lib/domain/languageRegistry` and are never stored or authored.
 *
 * These schemas admit shape only; membership in the registry (individual
 * living language, valid script branch, valid region) is enforced at the
 * authoring boundaries — tool schemas, the design contract, and the picker.
 */
const registeredLanguageIdentitySchema = z.strictObject({
	language: z
		.string()
		.regex(
			/^[a-z]{3}$/,
			"Use a lower-case three-letter ISO 639:2023 Set 3 identifier, such as cmn or spa.",
		),
	script: z
		.string()
		.regex(
			/^[A-Z][a-z]{3}$/,
			"Use a four-letter ISO 15924 script identifier in title case, such as Hans.",
		)
		.optional(),
	region: z
		.string()
		.regex(
			/^[A-Z]{2}$/,
			"Use an upper-case two-letter ISO 3166-1 alpha-2 region identifier, such as MX.",
		)
		.optional(),
});
/**
 * CommCare HQ's language-code grammar (`models/applications.py::validate_lang`
 * on HQ's languages page). A language's wire code is an identity the app
 * holds from the moment the language is added: it is minted once by the
 * producer that adds the language and never recomputed, so adding or
 * removing another language never renames a code a deployment holds.
 */
export const languageWireCodeSchema = z
	.string()
	.regex(
		/^[a-z]{2,3}(-[a-z]*)?$/,
		"Use a CommCare language code: two or three lower-case letters, optionally followed by a hyphen and lower-case letters.",
	);

/** A project code is immutable and unique within an app. Keeping it in
 * its own namespace lets two codes that happen to name the same registered
 * language retain their separate worker text, links and language menus. */
export const projectLanguageIdentitySchema = z.strictObject({
	kind: z.literal("project"),
	language: languageWireCodeSchema,
});
export const appLanguageIdentitySchema = z.union([
	registeredLanguageIdentitySchema,
	projectLanguageIdentitySchema,
]);
export type AppLanguageIdentity =
	| (z.infer<typeof registeredLanguageIdentitySchema> & { kind?: never })
	| (z.infer<typeof projectLanguageIdentitySchema> & {
			script?: never;
			region?: never;
	  });

/**
 * The canonical serialized spelling of an `AppLanguageIdentity` — the record
 * key in `AppLocalization`, the reference parameter in mutations, the
 * `?lang=` URL value, and an internal map key. It is never rendered on any
 * UI surface and agents never pass it; tools and the design contract speak
 * the identity object.
 */
export const LANGUAGE_TAG_PATTERN =
	/^(?:[a-z]{3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?|project:[a-z]{2,3}(?:-[a-z]*)?)$/;

export const languageTagSchema = z
	.string()
	.regex(
		LANGUAGE_TAG_PATTERN,
		"Use a canonical language tag: a three-letter ISO 639:2023 Set 3 code, optionally followed by a title-case ISO 15924 script and an upper-case ISO 3166-1 region, joined with hyphens (cmn-Hans-CN).",
	);
export type LanguageTag = z.infer<typeof languageTagSchema>;

export function languageTag(identity: AppLanguageIdentity): LanguageTag {
	if (identity.kind === "project") return `project:${identity.language}`;
	let tag = identity.language;
	if (identity.script !== undefined) tag += `-${identity.script}`;
	if (identity.region !== undefined) tag += `-${identity.region}`;
	return tag;
}

/**
 * Inverts `languageTag`. The three segment shapes are disjoint (lower-case
 * triple, title-case quad, upper-case pair), so the parse is unambiguous.
 */
export function parseLanguageTag(tag: LanguageTag): AppLanguageIdentity {
	const parsed = languageTagSchema.parse(tag);
	if (parsed.startsWith("project:"))
		return { kind: "project", language: parsed.slice("project:".length) };
	const [language = "", ...qualifiers] = parsed.split("-");
	const identity: AppLanguageIdentity = { language };
	for (const qualifier of qualifiers) {
		if (/^[A-Z][a-z]{3}$/.test(qualifier)) identity.script = qualifier;
		else identity.region = qualifier;
	}
	return identity;
}

export const languageDirections = ["ltr", "rtl"] as const;
export type LanguageDirection = (typeof languageDirections)[number];

export const translationUnitIdSchema = z.string().min(1).startsWith("tu1:");
export type TranslationUnitId = z.infer<typeof translationUnitIdSchema>;

export const localizedValueSchema = z.union([z.string(), proseTemplateSchema]);
export type LocalizedValue = string | ProseTemplate;

export const translationOrigins = ["copied", "ai", "human"] as const;
export type TranslationOrigin = (typeof translationOrigins)[number];

export const translationReviews = ["needs-review", "reviewed"] as const;
export type TranslationReview = (typeof translationReviews)[number];

export const translationEntrySchema = z.strictObject({
	value: localizedValueSchema,
	/** This language deliberately shows its own answers or calculations. */
	valueMode: z.literal("independent-values").optional(),
	sourceFingerprint: z.string().min(1),
	/** The former source's effective wording retained for workers across a genuine
	 * source change. It expires on the next change to this unit's source. The
	 * saved translation, its original fingerprint and its authorship stay intact. */
	workerFallback: z
		.strictObject({
			value: localizedValueSchema,
			sourceFingerprint: z.string().min(1),
		})
		.optional(),
	origin: z.enum(translationOrigins),
	review: z.enum(translationReviews),
	/** Historical provenance may name a language later removed from the app. */
	translatedFrom: languageTagSchema,
});
export type TranslationEntry = z.infer<typeof translationEntrySchema>;

const translationMapSchema = ownRecordSchema(
	translationUnitIdSchema,
	translationEntrySchema,
);

/**
 * Materialized multilingual state. The source language owns the ordinary
 * Blueprint strings and therefore never has a duplicate translation map.
 * Language records carry nothing beyond identity — names and direction are
 * derived — so the tags themselves are the complete language catalog.
 */
export const appLocalizationSchema = z
	.strictObject({
		sourceLanguage: languageTagSchema,
		defaultLanguage: languageTagSchema,
		languageOrder: z.array(languageTagSchema).min(1),
		translations: ownRecordSchema(languageTagSchema, translationMapSchema),
		/** Wording belonging to generated units with no authored source slot.
		 * Its language is sourceLanguage; all other languages use their regular maps. */
		generatedSourceWording: translationMapSchema.optional(),
		wireCodes: ownRecordSchema(languageTagSchema, languageWireCodeSchema),
		rtlProjectLanguages: ownRecordSchema(
			languageTagSchema,
			z.literal(true),
		).optional(),
	})
	.superRefine((localization, ctx) => {
		const ordered = new Set<LanguageTag>();
		for (const [index, tag] of localization.languageOrder.entries()) {
			if (ordered.has(tag)) {
				ctx.addIssue({
					code: "custom",
					path: ["languageOrder", index],
					message: `Language ${tag} appears more than once.`,
				});
			}
			ordered.add(tag);
		}

		if (localization.languageOrder[0] !== localization.defaultLanguage) {
			ctx.addIssue({
				code: "custom",
				path: ["languageOrder", 0],
				message: "The runtime default language must be first.",
			});
		}
		if (!ordered.has(localization.sourceLanguage)) {
			ctx.addIssue({
				code: "custom",
				path: ["sourceLanguage"],
				message: "The source language must belong to the app.",
			});
		}
		if (!ordered.has(localization.defaultLanguage)) {
			ctx.addIssue({
				code: "custom",
				path: ["defaultLanguage"],
				message: "The default language must belong to the app.",
			});
		}

		const expectedTargets = localization.languageOrder.filter(
			(tag) => tag !== localization.sourceLanguage,
		);
		const expectedTargetSet = new Set(expectedTargets);
		for (const tag of Object.keys(localization.translations)) {
			if (!expectedTargetSet.has(tag)) {
				ctx.addIssue({
					code: "custom",
					path: ["translations", tag],
					message:
						tag === localization.sourceLanguage
							? "The source language uses canonical Blueprint content and cannot have a translation overlay."
							: `Translation target ${tag} is not an app language.`,
				});
			}
		}
		for (const tag of expectedTargets) {
			if (!Object.hasOwn(localization.translations, tag)) {
				ctx.addIssue({
					code: "custom",
					path: ["translations", tag],
					message: `Target language ${tag} has no translation map.`,
				});
			}
		}

		for (const tag of Object.keys(localization.wireCodes)) {
			if (!ordered.has(tag)) {
				ctx.addIssue({
					code: "custom",
					path: ["wireCodes", tag],
					message: `Language ${tag} has a CommCare code but is not an app language.`,
				});
			}
		}
		if (localization.rtlProjectLanguages !== undefined) {
			const tags = Object.keys(localization.rtlProjectLanguages);
			if (
				tags.length === 0 ||
				tags.some((tag) => !tag.startsWith("project:") || !ordered.has(tag))
			) {
				ctx.addIssue({
					code: "custom",
					path: ["rtlProjectLanguages"],
					message:
						"Choose right-to-left writing for an existing project language.",
				});
			}
		}
		const languageByWireCode = new Map<string, LanguageTag>();
		for (const tag of ordered) {
			if (!Object.hasOwn(localization.wireCodes, tag)) {
				ctx.addIssue({
					code: "custom",
					path: ["wireCodes", tag],
					message: `Language ${tag} has no CommCare code.`,
				});
				continue;
			}
			const wireCode = localization.wireCodes[tag];
			if (wireCode === undefined) continue;
			const identity = parseLanguageTag(tag);
			if (identity.kind === "project" && wireCode !== identity.language)
				ctx.addIssue({
					code: "custom",
					path: ["wireCodes", tag],
					message: "A project language keeps its original spelling.",
				});
			const holder = languageByWireCode.get(wireCode);
			if (holder !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["wireCodes", tag],
					message: `Languages ${holder} and ${tag} both hold the CommCare code ${wireCode}.`,
				});
			}
			languageByWireCode.set(wireCode, tag);
		}
	});
export type AppLocalization = z.infer<typeof appLocalizationSchema>;

export interface EffectiveAppLocalization {
	readonly sourceLanguage: LanguageTag;
	readonly defaultLanguage: LanguageTag;
	readonly languageOrder: readonly LanguageTag[];
	readonly generatedSourceWording?: Readonly<
		Record<TranslationUnitId, TranslationEntry>
	>;
	readonly translations: Readonly<
		Record<LanguageTag, Readonly<Record<TranslationUnitId, TranslationEntry>>>
	>;
	/** Each language's CommCare wire code, keyed by every tag of `languageOrder`. */
	readonly wireCodes: Readonly<Record<LanguageTag, string>>;
	readonly rtlProjectLanguages?: Readonly<Record<LanguageTag, true>>;
}

/**
 * An absent localization root means exactly this English-only state.
 * `apps.localization = NULL` remains its canonical persisted spelling and is
 * never materialized into a stored root.
 */
const ENGLISH_ONLY_LOCALIZATION: EffectiveAppLocalization = {
	sourceLanguage: "eng",
	defaultLanguage: "eng",
	languageOrder: ["eng"],
	translations: {},
	wireCodes: { eng: "en" },
};

/**
 * Whether the effective English-only state must use the absent stored root.
 * A root whose `eng` holds any code but `en` is not that state: it keeps its
 * stored code, which the absent root could not spell.
 */
export function isEnglishOnlyLocalization(
	localization: AppLocalization | undefined,
): boolean {
	return (
		localization?.sourceLanguage === "eng" &&
		localization.defaultLanguage === "eng" &&
		localization.languageOrder.length === 1 &&
		localization.languageOrder[0] === "eng" &&
		Object.keys(localization.translations).length === 0 &&
		Object.keys(localization.generatedSourceWording ?? {}).length === 0 &&
		localization.wireCodes.eng === "en"
	);
}

/** The exact editable entries in a language, including the source's generated wording. */
export function languageEntries(
	localization: EffectiveAppLocalization | undefined,
	language: LanguageTag,
) {
	return language === localization?.sourceLanguage
		? localization.generatedSourceWording
		: localization?.translations[language];
}

/** A mutable document's map of generated source or ordinary target wording.
 * A source map is materialized only for a stored value. */
export function editableLanguageEntries(
	localization: AppLocalization,
	language: LanguageTag,
	create: boolean,
) {
	if (create && language === localization.sourceLanguage)
		localization.generatedSourceWording ??= recordFromEntries([]);
	return language === localization.sourceLanguage
		? localization.generatedSourceWording
		: localization.translations[language];
}
export function effectiveAppLocalization(
	localization: AppLocalization | undefined,
): EffectiveAppLocalization {
	return localization ?? ENGLISH_ONLY_LOCALIZATION;
}

/**
 * Resolve an ambient Builder or Preview language against the exact document
 * snapshot being projected. Multiplayer and local catalog edits can remove a
 * selected target before React updates its provider lens; every snapshot read
 * therefore falls back atomically to that snapshot's runtime default.
 */
export function resolveAppLanguage(
	localization: AppLocalization | undefined,
	requested: LanguageTag | null | undefined,
): LanguageTag {
	const effective = effectiveAppLocalization(localization);
	return requested !== null &&
		requested !== undefined &&
		effective.languageOrder.includes(requested)
		? requested
		: effective.defaultLanguage;
}

/**
 * One injective, synchronous proof of the exact canonical source value. It is
 * intentionally schema-canonical JSON rather than a lossy non-crypto hash.
 * PostgreSQL JSONB and mutation replay can reorder object keys; schema order
 * preserves source identity across those boundaries without ignoring prose
 * order, text, or reference identities.
 */
export function translationSourceFingerprint(
	kind: "text" | "prose",
	value: LocalizedValue,
): string {
	const canonical =
		kind === "text"
			? z.string().parse(value)
			: proseTemplateSchema.parse(value);
	return `source-v1:${kind}:${JSON.stringify(canonical)}`;
}

/** Compare source values, including earlier v1 fingerprints whose JSON keys
 * followed storage order. Invalid encodings fail closed, even when identical.
 * This is only source-currentness; request and revision digests remain exact. */
export function translationSourceFingerprintsEqual(
	left: string,
	right: string,
): boolean {
	const canonical = (fingerprint: string): string | undefined => {
		const prefix = fingerprint.startsWith("source-v1:text:")
			? "source-v1:text:"
			: fingerprint.startsWith("source-v1:prose:")
				? "source-v1:prose:"
				: undefined;
		if (prefix === undefined) return undefined;
		try {
			const value: unknown = JSON.parse(fingerprint.slice(prefix.length));
			const parsed =
				prefix === "source-v1:text:"
					? z.string().safeParse(value)
					: proseTemplateSchema.safeParse(value);
			return parsed.success
				? `${prefix}${JSON.stringify(parsed.data)}`
				: undefined;
		} catch {
			return undefined;
		}
	};
	const canonicalLeft = canonical(left);
	return canonicalLeft !== undefined && canonicalLeft === canonical(right);
}

/**
 * What one wire string resolves to in each language: a single translation
 * unit, or several units whose localized texts are joined by one space. The
 * joined form exists for the one wire slot CommCare cannot split, a search
 * prompt's single validation message, when an authored rule and a compiler
 * guard share it.
 */
export type WireStringSource = TranslationUnitId | readonly TranslationUnitId[];

/** Length-prefixed segments preserve arbitrary semantic keys without escaping. */
export function makeTranslationUnitId(
	...segments: readonly string[]
): TranslationUnitId {
	return translationUnitIdSchema.parse(
		`tu1:${segments.map((segment) => `${segment.length}:${segment}`).join("")}`,
	);
}

/** The segments `makeTranslationUnitId` joined into `id`, read back in
 *  order; nothing for a string it could not have made. */
export function translationUnitIdSegments(
	id: string,
): readonly string[] | undefined {
	if (!id.startsWith("tu1:")) return undefined;
	const segments: string[] = [];
	let at = "tu1:".length;
	while (at < id.length) {
		const colon = id.indexOf(":", at);
		if (colon === -1) return undefined;
		const counted = id.slice(at, colon);
		const length = Number(counted);
		if (
			counted.length === 0 ||
			!Number.isSafeInteger(length) ||
			length < 0 ||
			String(length) !== counted
		)
			return undefined;
		const end = colon + 1 + length;
		if (end > id.length) return undefined;
		segments.push(id.slice(colon + 1, end));
		at = end;
	}
	return segments;
}

/** A renamed code or exchange of codes keeps the corresponding language tags and
 * their text. Verify every previous binding before changing any of them. */
export function reboundLanguageCodes(
	codes: ReadonlyMap<string, string>,
	changes: readonly { language: LanguageTag; from: string; to: string }[],
): Map<string, string> | undefined {
	const result = new Map(codes);
	const changed = new Set<string>();
	for (const { language, from, to } of changes) {
		if (
			language.startsWith("project:") ||
			changed.has(language) ||
			from === to ||
			codes.get(language) !== from
		)
			return undefined;
		changed.add(language);
		result.set(language, to);
	}
	return new Set(result.values()).size === result.size ? result : undefined;
}
