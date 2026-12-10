/**
 * A menu's or a form's media map read as CommCare HQ's build shows it in each language.
 *
 * Contract: HQ's page stores an icon or an audio label only under the language being edited
 * (`views/media_utils.py::handle_media_edits`), and HQ's build shows a language with no path of
 * its own the path of its `default` table (`models/mixins.py::NavMenuItemMediaMixin`,
 * `app_strings.py::create_default_app_strings`, Core's `Localizer.getLocaleData`). So a map
 * that shows one file in every language reads as that one asset, whichever languages store it,
 * and only a map that shows two files differs by language; a map no app language holds a path
 * in shows nothing (`uses_image` is false), and `use_default_image_for_all` shows the first
 * language's path everywhere.
 *
 * Plausible failures: a map stored in one language refused as differing by language, though
 * every language shows its file; a reading that takes a stored path no language shows; the
 * acceptance comparing the stored map with Nova's map of every language and calling the
 * reading unrecognized.
 */

import { produce } from "immer";
import { describe, expect, it, vi } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { caseListRegistrationMutations } from "@/lib/doc/caseListRegistrationForm";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { planFormTypeChange } from "@/lib/doc/formTypeMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { effectiveAppLocalization, proseText } from "@/lib/domain";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { installationArchiveIssue } from "@/lib/domain/installationProfiles";
import { activeRetainedMediaPlacements } from "@/lib/domain/mediaPlacement";
import {
	navigationFilesInLanguage,
	storedNavigationFile,
} from "@/lib/domain/navigationMedia";
import { ordinaryAssetInInstallation } from "@/lib/domain/navigationPackaging";
import { contentRunsOn } from "@/lib/domain/platformUses";
import { workerCaseImageFile } from "@/lib/preview/engine/caseImageFile";
import { previewNavigationMedia } from "@/lib/preview/engine/navigationMedia";
import { projectWorkerModule } from "@/lib/preview/workerModule";
import { manifestFor } from "../../../__tests__/fixtureMediaManifest";
import { noMatchesDoc } from "../../../__tests__/noMatchesWireFixture";
import { localAppStringTable } from "../../../appStrings";
import { compileCczParts } from "../../../compiler";
import { expandDoc } from "../../../expander";
import { localeFileText, readLocaleFileAsCore } from "../../../localeFile";
import {
	type AssetManifest,
	jrFileRef,
} from "../../../multimedia/assetWirePath";
import { bulkUploadAssets } from "../../../multimedia/hqJsonExportArchive";
import { workerNavigationAudio } from "../../../multimedia/navigationMediaLocale";
import { mediaUploadBatches } from "../../../multimedia/uploadBatches";
import { missingTargetLogoCarriers } from "../../../targetLogoRefs";
import { runValidation } from "../../../validator/runner";
import {
	readerInput,
	retainedSourceBody,
	sourceFromBody,
} from "../../__tests__/readerInput";
import { readHqApp } from "../../index";
import type { ReaderMediaResolution } from "../../types";
import { shownNavMedia, sourceNavigationMediaReading } from "../navMedia";
import { type AppJson, formNamed, inSpanish, moduleNamed } from "./menuReading";

const MENU_ICON = "jr://file/commcare/image/menu.png";
const OTHER_ICON = "jr://file/commcare/image/other.png";
const LOGO_SLOT = "hq_logo_android_home";
const LOGO_ICON = `jr://file/commcare/logo/data/${LOGO_SLOT}.png`;
const MENU_ICON_ALIAS = "jr://file/commcare/image/menu-alias.png";
const FORM_AUDIO = "jr://file/commcare/audio/visit.mp3";
const OTHER_AUDIO = "jr://file/commcare/audio/translated.mp3";

const ASSETS: Readonly<Record<string, ReaderMediaResolution>> = {
	[MENU_ICON]: {
		kind: "asset",
		assetId: testMediaAssetId("menu-icon"),
		mediaKind: "image",
	},
	[MENU_ICON_ALIAS]: {
		kind: "asset",
		assetId: testMediaAssetId("menu-icon"),
		mediaKind: "image",
	},
	[OTHER_ICON]: {
		kind: "asset",
		assetId: testMediaAssetId("other-icon"),
		mediaKind: "image",
	},
	[LOGO_ICON]: {
		kind: "asset",
		assetId: testMediaAssetId("other-icon"),
		mediaKind: "image",
	},
	[OTHER_AUDIO]: {
		kind: "asset",
		assetId: testMediaAssetId("other-audio"),
		mediaKind: "audio",
	},
	[FORM_AUDIO]: {
		kind: "asset",
		assetId: testMediaAssetId("form-audio"),
		mediaKind: "audio",
	},
};

describe("the path each language shows", () => {
	const langs = ["en", "fr"];
	it.each([
		["a path stored in the first language only", { en: "a" }, "a", "a"],
		["a path stored in the second language only", { fr: "a" }, "a", "a"],
		["a path left blank in the first language", { en: "", fr: "a" }, "a", "a"],
		["a null beside a path", { en: null, fr: "a" }, "a", "a"],
		["the same path in both", { en: "a", fr: "a" }, "a", "a"],
		["two paths", { en: "a", fr: "b" }, "a", "b"],
		// The first language's own blank takes the map's least key in the default table.
		["a blank beside a stale language", { de: "b", en: "", fr: "a" }, "b", "a"],
		// No app language holds a path, so the suite references none.
		["a stale language alone", { de: "a" }, "", ""],
		["an empty map", {}, "", ""],
	])("%s", (_, stored, en, fr) => {
		expect(shownNavMedia(stored, false, langs)).toEqual({ en, fr });
	});

	it("shows the first language's path everywhere under the switch, and nothing where it holds none", () => {
		expect(shownNavMedia({ en: "a", fr: "b" }, true, langs)).toEqual({
			en: "a",
			fr: "a",
		});
		expect(shownNavMedia({ en: "", fr: "b" }, true, langs)).toEqual({
			en: "",
			fr: "",
		});
	});

	it("knows no path for a value HQ's string map never holds", () => {
		expect(shownNavMedia({ en: 5 }, false, langs)).toBeUndefined();
	});
});

/** A two-language app of one menu with one form. */
function app(): BlueprintDoc {
	return inSpanish(
		buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [f({ kind: "text", id: "q", label: proseText("Q") })],
						},
					],
				},
			],
		}),
		new Map(),
	);
}

/** These witnesses use distinct installed addresses for their two pictures. */
function manifestWithIconPaths(doc: BlueprintDoc): AssetManifest {
	const manifest = new Map(manifestFor(doc));
	for (const [key, path] of [
		["menu-icon", MENU_ICON],
		["other-icon", OTHER_ICON],
	] as const) {
		const id = testMediaAssetId(key);
		const asset = manifest.get(id);
		if (asset) manifest.set(id, { ...asset, wirePath: path.slice(10) });
	}
	return manifest;
}

/** `doc` emitted on HQ's shell, `edit` applied as HQ's page stores it, and read back, with the
 *  app strings Nova's build gives the document read beside it, so a generated key is judged. */
async function readWithMedia(
	doc: BlueprintDoc,
	edit: (app: AppJson) => void,
	assets?: AssetManifest,
	retainedMedia: Readonly<Record<string, ReaderMediaResolution>> = ASSETS,
): Promise<ReturnType<typeof readHqApp>> {
	const emitted = expandDoc(doc, { assets });
	const json = JSON.parse(
		JSON.stringify({
			...retainedSourceBody("shell/app-source"),
			langs: emitted.langs,
			modules: emitted.modules,
			_attachments: emitted._attachments,
		}),
	) as AppJson;
	edit(json);
	const input = readerInput(await sourceFromBody(json), {
		media: (path) => retainedMedia[path] ?? { kind: "no-entry" },
	});
	return readHqApp(
		{
			...input,
			recordDialect: recordDialectRoundTrip,
			appStrings: (read) => localAppStringTable(read, []),
		},
		{ claims: "full" },
	);
}

/** The entries the reading accounted each `translations` key under, by key. */
function translationEntries(outcome: ReturnType<typeof readHqApp>): string[] {
	return [...outcome.claims.records()]
		.filter(
			(record) =>
				record.artifact === "app.json" && record.where === "/translations",
		)
		.map((record) => record.entry.slice(record.entry.indexOf("/") + 1));
}

/** HQ's `translations` with `overrides` added in English. */
function overriding(json: AppJson, overrides: Record<string, string>): void {
	const translations = (json.translations ?? {}) as Record<
		string,
		Record<string, string>
	>;
	json.translations = {
		...translations,
		en: { ...(translations.en ?? {}), ...overrides },
	};
}

it.each([
	[
		"icon",
		"media_image",
		MENU_ICON,
		OTHER_ICON,
		testMediaAssetId("other-icon"),
		false,
		false,
	],
	[
		"audioLabel",
		"media_audio",
		FORM_AUDIO,
		OTHER_AUDIO,
		testMediaAssetId("other-audio"),
		true,
		false,
	],
	[
		"icon",
		"media_image",
		MENU_ICON,
		OTHER_ICON,
		builtinIconRef("register"),
		false,
		true,
	],
] as const)(
	"keeps a %s supplied by an inactive Register action",
	async (role, field, ordinary, supplied, asset, nested, builtin) => {
		const doc = inSpanish(
			buildDoc({
				modules: [
					{
						name: "Register people",
						caseType: "patient",
						forms: [
							{
								name: "Register",
								type: "registration",
								fields: [
									f({
										kind: "text",
										id: "name",
										caseWrite: { caseType: "patient", property: "case_name" },
									}),
								],
							},
						],
					},
					{
						name: "People",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								name: "Visit",
								type: "followup",
								fields: [f({ kind: "text", id: "notes" })],
							},
						],
					},
				],
			}),
			new Map(),
		);
		const key = role === "icon" ? "modules.m0.icon" : "modules.m0.audio";
		const outcome = await readWithMedia(
			doc,
			(json) => {
				const [menu, host] = json.modules;
				menu[field] = { en: ordinary, es: ordinary };
				host.put_in_root = true;
				if (nested) host.root_module_id = menu.unique_id;
				host.case_list_form = {
					doc_type: "CaseListForm",
					form_id: menu.forms[0].unique_id,
					label: { en: "Register another worker" },
					post_form_workflow: "case_list",
					use_default_image_for_all: true,
					use_default_audio_for_all: true,
					[field]: { en: supplied },
				};
				overriding(json, { [key]: supplied });
			},
			undefined,
			builtin
				? {
						...ASSETS,
						[OTHER_ICON]: { kind: "asset", assetId: asset, mediaKind: "image" },
					}
				: ASSETS,
		);

		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menus did not read.");
		const read = outcome.draft.doc;
		const [menuUuid, hostUuid] = read.moduleOrder;
		const host = read.modules[hostUuid];
		const [registerUuid] = read.formOrder[menuUuid];
		expect(host.caseListRegistrationForm).toBeUndefined();
		expect(host.dormantRegistrationMedia).toEqual({
			formUuid: registerUuid,
			postSubmit: "case-list",
			filesByCode: { en: { [role]: asset } },
		});
		const source = read.modules[menuUuid];
		const preview = previewNavigationMedia(read, "eng", undefined, "web-apps");
		expect(
			role === "icon"
				? preview.projected(source).icon
				: preview.audioAt(source).audioLabel,
		).toBe(asset);

		const assets = new Map(manifestFor(read));
		if (builtin) {
			const file = assets.get(asset);
			if (!file) throw new Error("The published built-in icon needs its file.");
			assets.set(asset, {
				...file,
				wirePath: supplied.slice("jr://file/".length),
			});
		}
		const emitted = expandDoc(read, { assets });
		expect(emitted.modules[1].put_in_root).toBe(true);
		expect(emitted.modules[1].case_list_form.form_id).toBe(
			emitted.modules[0].forms[0].unique_id,
		);
		expect(emitted.modules[1].case_list_form[field]).toEqual({ en: supplied });
		expect(emitted.translations?.en?.[key]).toBe(supplied);
		expect(
			[...bulkUploadAssets(read, assets, emitted).values()].map((file) =>
				jrFileRef(file.wirePath),
			),
		).toContain(supplied);
		const change = planFormTypeChange(read, registerUuid, "survey");
		if (!change.ok) throw new Error(change.message);
		const changed = mutationCommitVerdict(
			read,
			change.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(changed.ok).toBe(false);
		if (changed.ok)
			throw new Error("HQ can no longer build the registration carrier.");
		expect(changed.findings.map((finding) => finding.code)).toEqual([
			"DORMANT_REGISTRATION_MEDIA_INVALID",
		]);
	},
);

function findings(outcome: ReturnType<typeof readHqApp>): string[] {
	return outcome.kind === "account"
		? outcome.findings.map((one) =>
				one.code === "unrecognized"
					? `unrecognized:${one.detail.name ?? ""}`
					: one.code,
			)
		: [];
}

describe("a menu's and a form's media read as HQ shows them", () => {
	it("reads a path stored in one language as the one asset every language shows", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0] as AppJson["modules"][number];
			menu.media_image = { en: MENU_ICON };
			(menu.forms[0] as Record<string, unknown>).media_audio = {
				es: FORM_AUDIO,
			};
		});
		expect(outcome.defects).toEqual([]);
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const read = outcome.draft.doc;
		expect(moduleNamed(read, "Visits").icon).toBe(
			testMediaAssetId("menu-icon"),
		);
		expect(formNamed(read, "Visit").audioLabel).toBe(
			testMediaAssetId("form-audio"),
		);
		// A profile restricted to the other language can show no image. Keeping
		// the sparse dictionary preserves that choice on the original target.
		const mod = moduleNamed(read, "Visits");
		const localization = effectiveAppLocalization(read.localization);
		expect(navigationFilesInLanguage(mod, "spa", localization).icon).toBe(
			testMediaAssetId("menu-icon"),
		);
		expect(
			navigationFilesInLanguage(mod, "spa", localization, ["spa"]).icon,
		).toBeUndefined();
		expect(
			outcome.draft.facts.sameStateRewrites
				.filter((one) => one.register === "media-maps-respelled")
				.map((one) => one.path),
		).toEqual([]);
	});

	it("reads null navigation dictionaries from saved HQ apps as no media", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0];
			const form = menu.forms[0];
			for (const carrier of [menu, form] as Record<string, unknown>[]) {
				carrier.media_image = null;
				carrier.media_audio = null;
			}
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const { doc, facts } = outcome.draft;
		expect(moduleNamed(doc, "Visits").icon).toBeUndefined();
		expect(moduleNamed(doc, "Visits").audioLabel).toBeUndefined();
		expect(formNamed(doc, "Visit").icon).toBeUndefined();
		expect(formNamed(doc, "Visit").audioLabel).toBeUndefined();
		expect(
			facts.sameStateRewrites
				.filter((rewrite) => rewrite.register === "media-maps-respelled")
				.map(({ path }) => path),
		).toEqual(
			expect.arrayContaining([
				"/modules/0/media_image",
				"/modules/0/media_audio",
				"/modules/0/forms/0/media_image",
				"/modules/0/forms/0/media_audio",
			]),
		);
	});

	it("records no rewrite of a map stored as Nova writes it", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			(json.modules[0] as AppJson["modules"][number]).media_image = {
				en: MENU_ICON,
				es: MENU_ICON,
			};
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		expect(
			outcome.draft.facts.sameStateRewrites.filter(
				(one) => one.register === "media-maps-respelled",
			),
		).toEqual([]);
	});

	it("reads a restored-case count in a menu and the worker record in a form from the saved app", async () => {
		const outcome = await readWithMedia(caseListApp(), (json) => {
			const menu = json.modules[1] as AppJson["modules"][number];
			menu.module_filter =
				"count(instance('casedb')/casedb/case[@case_type = 'patient']) > 0";
			menu.forms[0].form_filter = "#user/district = 'north'";
		});
		expect(outcome.defects).toEqual([]);
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		expect(
			moduleNamed(outcome.draft.doc, "Patients").displayCondition?.kind,
		).toBe("gt");
		const forms = Object.values(outcome.draft.doc.forms);
		expect(forms.some((form) => form.displayCondition?.kind === "eq")).toBe(
			true,
		);
	});

	it("reads the menu's translated badge and the form's calculation from the same app", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0] as AppJson["modules"][number];
			menu.custom_icons = [
				{
					doc_type: "CustomIcon",
					form: "badge",
					xpath: null,
					text: { en: "New", es: "Hoy" },
				},
			];
			(menu.forms[0] as Record<string, unknown>).custom_icons = [
				{ doc_type: "CustomIcon", form: "badge", xpath: "4", text: {} },
			];
		});
		expect(outcome.defects).toEqual([]);
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const doc = outcome.draft.doc;
		expect(moduleNamed(doc, "Visits").badge).toEqual({
			kind: "text",
			text: "New",
		});
		expect(formNamed(doc, "Visit").badge).toEqual({
			kind: "calculation",
			expression: { kind: "term", term: { kind: "literal", value: 4 } },
		});
	});

	it("refuses a badge that holds no text in any language and no calculation, as HQ's build writes no text for it", async () => {
		// An empty text map sits at its default, so the refusal is of the icon.
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0] as AppJson["modules"][number];
			menu.custom_icons = [
				{ doc_type: "CustomIcon", form: "badge", xpath: null, text: {} },
			];
		});
		expect(outcome.kind).toBe("account");
		expect(JSON.stringify(outcome)).toContain(
			"menus-and-case-lists/badge-missing-localized-text",
		);
	});

	it("reads a list item and its action when their inherited badge fields contain text and an expression", async () => {
		const outcome = await readWithMedia(caseListApp(), (json) => {
			const { item, register } = listBlocks(json);
			item.custom_icons = [{ doc_type: "CustomIcon", text: { en: "Inbox" } }];
			register.custom_icons = [{ doc_type: "CustomIcon", xpath: "3 + 1" }];
		});
		expect(outcome.defects).toEqual([]);
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const patients = moduleNamed(outcome.draft.doc, "Patients");
		expect(patients.caseListMenuItem).toBeDefined();
		expect(patients.caseListRegistrationForm?.kind).toBe("always");
	});

	it("reads the first language's path under the switch, though another stores a second", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0] as AppJson["modules"][number];
			menu.media_image = { en: MENU_ICON, es: OTHER_ICON };
			menu.use_default_image_for_all = true;
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const visits = moduleNamed(outcome.draft.doc, "Visits");
		expect(visits.icon).toBe(testMediaAssetId("menu-icon"));
		expect(visits.sharedMediaInAllLanguages).toEqual({ icon: true });
		expect(visits.mediaByLanguage?.spa?.icon).toBe(
			testMediaAssetId("other-icon"),
		);
		expect(
			outcome.draft.facts.sameStateRewrites
				.filter((one) => one.register === "media-maps-respelled")
				.map((one) => one.path),
		).toEqual([]);
	});

	it("edits each language’s recording while the default file is shown", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			json.modules[0].media_audio = { en: FORM_AUDIO, es: OTHER_AUDIO };
		});
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(findings(outcome)));
		const doc = outcome.draft.doc;
		const uuid = doc.moduleOrder[0];
		const appLanguages = effectiveAppLocalization(doc.localization);
		const spanish = appLanguages.languageOrder.find(
			(tag) => tag !== appLanguages.sourceLanguage,
		);
		if (spanish === undefined)
			throw new Error("The app needs a translated recording.");
		const shared = testMediaAssetId("form-audio");
		const translated = testMediaAssetId("other-audio");
		const change = (prior: BlueprintDoc, enabled: boolean) => {
			const result = mutationCommitVerdict(
				prior,
				[
					{
						kind: "setModuleMedia",
						uuid,
						useDefaultFile: { audioLabel: enabled },
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!result.ok) throw new Error(JSON.stringify(result.findings));
			return result.nextDoc;
		};
		const masked = change(doc, true);
		expect(masked.modules[uuid].mediaByLanguage?.[spanish]?.audioLabel).toBe(
			translated,
		);
		expect(
			workerNavigationAudio(masked.modules[uuid], appLanguages, spanish),
		).toEqual({ audioLabel: shared });
		const edited = mutationCommitVerdict(
			masked,
			[{ kind: "setModuleMedia", uuid, language: spanish, audioLabel: null }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		expect(
			edited.nextDoc.modules[uuid].mediaByLanguage?.[spanish]?.audioLabel,
		).toBeUndefined();
		expect(
			workerNavigationAudio(
				edited.nextDoc.modules[uuid],
				appLanguages,
				spanish,
			),
		).toEqual({ audioLabel: shared });
		const normal = change(masked, false);
		expect(
			workerNavigationAudio(normal.modules[uuid], appLanguages, spanish),
		).toEqual({ audioLabel: translated });
		expect(
			expandDoc(masked, { assets: manifestFor(masked) }).modules[0],
		).toHaveProperty("use_default_audio_for_all", true);
	});

	it("reads a path no app language stores as no media", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			(json.modules[0] as AppJson["modules"][number]).media_image = {
				de: MENU_ICON,
			};
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		expect(moduleNamed(outcome.draft.doc, "Visits").icon).toBeUndefined();
	});

	it("keeps a former language that still supplies the full app fallback, but not a named installation", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const mod = json.modules[0] as AppJson["modules"][number];
			mod.media_image = { de: OTHER_ICON, en: "", es: MENU_ICON };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const mod = moduleNamed(outcome.draft.doc, "Visits");
		const localization = effectiveAppLocalization(
			outcome.draft.doc.localization,
		);
		expect(navigationFilesInLanguage(mod, "eng", localization).icon).toBe(
			testMediaAssetId("other-icon"),
		);
		expect(
			navigationFilesInLanguage(mod, "eng", localization, ["eng", "spa"]).icon,
		).toBe(testMediaAssetId("menu-icon"));
		expect(
			navigationFilesInLanguage(mod, "eng", localization, ["eng"]).icon,
		).toBeUndefined();
	});

	it("reads distinct files", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			(json.modules[0] as AppJson["modules"][number]).media_image = {
				en: MENU_ICON,
				es: OTHER_ICON,
			};
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const mod = moduleNamed(outcome.draft.doc, "Visits");
		expect(mod.mediaByLanguage?.spa?.icon).toBe(testMediaAssetId("other-icon"));
		expect(mod.icon).toBe(testMediaAssetId("menu-icon"));
	});

	it("reads a map whose file goes to the media plan by the paths it shows", async () => {
		const missing = "jr://file/commcare/image/missing.png";
		const entriesAt = (outcome: ReturnType<typeof readHqApp>, where: string) =>
			[...outcome.claims.records()]
				.filter((one) => one.artifact === "app.json" && one.where === where)
				.map((one) => `${one.key} ${one.entry}`);
		const one = await readWithMedia(app(), (json) => {
			(json.modules[0] as AppJson["modules"][number]).media_image = {
				en: missing,
			};
		});
		expect(entriesAt(one, "/modules/0/media_image")).toEqual([
			"schema:Module.media_image menus-and-case-lists/media-image-media-audio-same-asset-in-every-language",
		]);
		const two = await readWithMedia(app(), (json) => {
			(json.modules[0] as AppJson["modules"][number]).media_image = {
				en: missing,
				es: MENU_ICON,
			};
		});
		expect(entriesAt(two, "/modules/0/media_image")).toEqual([
			"schema:Module.media_image menus-and-case-lists/media-image-media-audio-differing-by-language",
		]);
	});
});

const registerForm = {
	uuid: "reg",
	name: "Register",
	type: "registration" as const,
	fields: [
		f({
			kind: "text",
			id: "name",
			caseWrite: { caseType: "patient", property: "case_name" },
		}),
	],
};

const visitForm = {
	name: "Visit",
	type: "followup" as const,
	fields: [
		f({
			kind: "text",
			id: "notes",
			caseWrite: { caseType: "patient", property: "notes" },
		}),
	],
};

/** A two-language app whose second menu offers a case list menu item and always offers the
 *  first menu's registration on its list (a Register button). */
function caseListApp(): BlueprintDoc {
	const doc = buildDoc({
		modules: [
			{ name: "Registration", caseType: "patient", forms: [registerForm] },
			{
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				forms: [visitForm],
			},
		],
	});
	return inSpanish(
		produce(doc, (draft) => {
			const host = Object.values(draft.modules).find(
				(one) => one.name === "Patients",
			);
			if (host !== undefined)
				host.caseListRegistrationForm = {
					kind: "always",
					formUuid: testUuid("reg"),
					afterSubmit: "case-list",
				};
		}),
		new Map(),
	);
}

/** The second menu's case list item and Register blocks of an app's JSON. */
function listBlocks(json: AppJson): {
	readonly item: Record<string, unknown>;
	readonly register: Record<string, unknown>;
} {
	const menu = json.modules[1] as AppJson["modules"][number];
	return {
		item: menu.case_list as Record<string, unknown>,
		register: menu.case_list_form as Record<string, unknown>,
	};
}

describe("a case list menu item's and a Register button's media read as HQ shows them", () => {
	// HQ's menu page sets both switches on both blocks (`views/modules.py` calls
	// `handle_media_edits` with the `case_list-menu_item_` and `case_list_form_` prefixes), and
	// both are `NavMenuItemMediaMixin`s, so the build reads them as a menu's.

	it("reads the first language's path under the switch, though another stores a second", async () => {
		const outcome = await readWithMedia(caseListApp(), (json) => {
			const { item, register } = listBlocks(json);
			item.media_image = { en: MENU_ICON, es: OTHER_ICON };
			item.use_default_image_for_all = true;
			register.media_image = { en: MENU_ICON, es: OTHER_ICON };
			register.use_default_image_for_all = true;
		});
		expect(outcome.defects).toEqual([]);
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const patients = moduleNamed(outcome.draft.doc, "Patients");
		expect(patients.caseListMenuItem?.icon).toBe(testMediaAssetId("menu-icon"));
		const registration = patients.caseListRegistrationForm;
		expect(registration?.kind === "always" && registration.icon).toBe(
			testMediaAssetId("menu-icon"),
		);
		for (const carrier of [patients.caseListMenuItem, registration]) {
			if (carrier && "mediaByLanguage" in carrier) {
				expect(carrier.sharedMediaInAllLanguages).toEqual({ icon: true });
				expect(carrier.mediaByLanguage?.spa?.icon).toBe(
					testMediaAssetId("other-icon"),
				);
			} else {
				throw new Error("The media carrier was dropped.");
			}
		}
		expect(
			outcome.draft.facts.sameStateRewrites
				.filter((one) => one.register === "media-maps-respelled")
				.map((one) => one.path)
				.sort(),
		).toEqual([]);
	});

	it("reads distinct files on a case list menu item", async () => {
		const outcome = await readWithMedia(caseListApp(), (json) => {
			listBlocks(json).item.media_image = { en: MENU_ICON, es: OTHER_ICON };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		expect(
			moduleNamed(outcome.draft.doc, "Patients").caseListMenuItem
				?.mediaByLanguage?.spa?.icon,
		).toBe(testMediaAssetId("other-icon"));
	});

	it("carries ordinary files and generated media on the Register button after an empty search", async () => {
		const alias = "jr://file/commcare/image/./menu.png";
		const outcome = await readWithMedia(
			noMatchesDoc({ secondList: true }),
			(json) => {
				json.modules[0].media_image = { en: OTHER_ICON };
				const action = json.modules[0].case_list_form as Record<
					string,
					unknown
				>;
				action.media_image = { en: MENU_ICON };
				action.media_audio = { en: FORM_AUDIO };
				json.modules[1].media_image = { en: OTHER_ICON };
				json.modules[2].forms[0].media_image = { en: OTHER_ICON };
				overriding(json, {
					"case_list_form.m0.icon": OTHER_ICON,
					"modules.m1.icon": alias,
					"forms.m2f0.icon": MENU_ICON,
					"forms.m2f0.submit_label": "Save this patient",
				});
			},
		);
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The registration action did not read.");
		const doc = outcome.draft.doc;
		const slot = doc.modules[doc.moduleOrder[0]].caseListRegistrationForm;
		expect(slot).toMatchObject({
			kind: "after-empty-search",
			icon: testMediaAssetId("menu-icon"),
			audioLabel: testMediaAssetId("form-audio"),
			mediaByLanguage: {
				eng: { iconOverride: testMediaAssetId("other-icon") },
			},
		});
		if (!slot) throw new Error("The registration slot was dropped.");
		const edited = mutationCommitVerdict(
			doc,
			caseListRegistrationMutations(doc, doc.moduleOrder[0], slot.formUuid, {
				label: "Add this patient",
			}),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(edited.ok).toBe(true);
		if (!edited.ok) throw new Error(JSON.stringify(edited));
		const candidate = edited.nextDoc;
		expect(
			candidate.forms[slot.formUuid].mediaByLanguage?.eng?.iconOverride,
		).toBe(testMediaAssetId("menu-icon"));
		expect([
			...activeRetainedMediaPlacements(candidate).values(),
		]).toContainEqual(
			expect.objectContaining({
				asset: testMediaAssetId("menu-icon"),
				sourcePath: MENU_ICON,
				site: expect.objectContaining({
					kind: "register",
					owner: doc.moduleOrder[0],
				}),
			}),
		);
		expect(
			previewNavigationMedia(candidate, "eng", undefined, "android").projected(
				candidate.modules[candidate.moduleOrder[1]],
			).icon,
		).toBe(testMediaAssetId("menu-icon"));
		const assets = manifestWithIconPaths(candidate);
		const emitted = expandDoc(candidate, { assets });
		expect(emitted.modules[0].case_list_form.label.en).toBe("Add this patient");
		expect(emitted.modules[0].case_list_form.media_image?.en).toBe(MENU_ICON);
		expect(emitted.translations?.en["case_list_form.m0.icon"]).toBe(OTHER_ICON);
		const { files, installedMedia, tables } = compileCczParts(
			emitted,
			candidate.appName,
			candidate,
			{
				assets,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: doc.appId,
				},
			},
		);
		expect(tables.en.get("case_list_form.m0.icon")).toBe(OTHER_ICON);
		expect(tables.en.get("forms.m2f0.icon")).toBe(MENU_ICON);
		expect(tables.en.get("forms.m2f0.submit_label")).toBe("Save this patient");
		expect(tables.en.get("case_list_form.m0.audio")).toBe(
			emitted.modules[0].case_list_form.media_audio?.en,
		);
		expect(files["suite.xml"]).toContain(
			'<locale id="case_list_form.m0.icon"/>',
		);
		expect(
			[...installedMedia.values()].map((file) => jrFileRef(file.wirePath)),
		).toEqual(
			expect.arrayContaining([
				MENU_ICON,
				tables.en.get("case_list_form.m0.audio"),
				OTHER_ICON,
			]),
		);
	});

	it("reads distinct files on a Register button", async () => {
		const outcome = await readWithMedia(caseListApp(), (json) => {
			listBlocks(json).register.media_image = {
				en: MENU_ICON,
				es: OTHER_ICON,
			};
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The app did not read.");
		const register = moduleNamed(
			outcome.draft.doc,
			"Patients",
		).caseListRegistrationForm;
		expect(
			register?.kind === "always" && register.mediaByLanguage?.spa?.icon,
		).toBe(testMediaAssetId("other-icon"));
	});
});

describe("an override of a generated media key in `translations`", () => {
	// HQ's build writes a language's override over the string it generates
	// (`app_strings.py::SelectKnownAppStrings.app_strings_parts`), and the suite reads a menu's or
	// a form's icon and audio through those strings (`suite_xml/sections/menus.py`,
	// `entries.py`, `image_locale_id`), so the override is the file a worker sees there.
	it("holds an override naming the file the language already shows as inert", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			(json.modules[0] as AppJson["modules"][number]).media_image = {
				en: MENU_ICON,
			};
			overriding(json, { "modules.m0.icon": MENU_ICON });
		});
		expect(findings(outcome)).toEqual([]);
		expect(translationEntries(outcome)).toContain(
			"translations-generated-key-with-no-effect",
		);
	});

	it("keeps a menu's generated icon and original map independently", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0];
			menu.media_image = { en: MENU_ICON };
			(menu.forms[0] as Record<string, unknown>).media_image = {
				en: OTHER_ICON,
			};
			overriding(json, { "modules.m0.icon": OTHER_ICON });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const doc = outcome.draft.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		expect(menu.icon).toBe(testMediaAssetId("menu-icon"));
		expect(menu.mediaByLanguage?.eng?.iconOverride).toBe(
			testMediaAssetId("other-icon"),
		);
		const appLanguages = effectiveAppLocalization(doc.localization);
		expect(
			navigationFilesInLanguage(menu, appLanguages.sourceLanguage, appLanguages)
				.icon,
		).toBe(testMediaAssetId("other-icon"));
		expect(translationEntries(outcome)).toContain(
			"translations-generated-navigation-file",
		);
		const assets = new Map(manifestFor(doc));
		for (const [path, id] of [
			[MENU_ICON, testMediaAssetId("menu-icon")],
			[OTHER_ICON, testMediaAssetId("other-icon")],
		] as const) {
			const asset = assets.get(id);
			if (asset)
				assets.set(id, {
					...asset,
					wirePath: path.replace("jr://file/", ""),
				});
		}
		const body = expandDoc(doc, { assets });
		expect(body.modules[0].media_image.en).toBe(MENU_ICON);
		expect(body.translations?.en["modules.m0.icon"]).toBe(OTHER_ICON);
	});

	it("holds a translated icon delivered only by the target's uploaded logo", async () => {
		const mapped = {
			media_type: "CommCareImage",
			multimedia_id: "uploaded-image",
		};
		const logoRefs = {
			[LOGO_SLOT]: { path: LOGO_ICON, m_id: "uploaded-image" },
		};
		const outcome = await readWithMedia(app(), (json) => {
			json.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
			json.multimedia_map = { [LOGO_ICON]: mapped };
			(json as Record<string, unknown>).logo_refs = logoRefs;
			overriding(json, { "modules.m0.icon": LOGO_ICON });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const doc = outcome.draft.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		const assetId = testMediaAssetId("other-icon");
		expect(menu.mediaByLanguage?.eng).toMatchObject({
			iconOverride: assetId,
			iconPackagedByLogo: true,
		});
		const languages = effectiveAppLocalization(doc.localization);
		expect(
			navigationFilesInLanguage(menu, "eng", languages, ["eng"]).icon,
		).toBe(assetId);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const manifest = new Map(manifestFor(doc));
		const asset = manifest.get(assetId);
		if (!asset)
			throw new Error("The translated icon needs its packaged bytes.");
		manifest.set(assetId, {
			...asset,
			wirePath: LOGO_ICON.replace("jr://file/", ""),
		});
		expect(
			expandDoc(doc, { assets: manifest }).translations?.en["modules.m0.icon"],
		).toBe(LOGO_ICON);
		const source = await sourceFromBody({
			...retainedSourceBody("shell/app-source"),
			logo_refs: logoRefs,
			multimedia_map: { [LOGO_ICON]: mapped },
		});
		expect(missingTargetLogoCarriers(doc, manifest, source)).toEqual([]);
		expect(
			missingTargetLogoCarriers(doc, manifest, { ...source, logoRefs: {} }),
		).toHaveLength(1);
		expect(
			missingTargetLogoCarriers(doc, manifest, {
				...source,
				multimediaMap: [],
			}),
		).toHaveLength(1);
		expect(
			missingTargetLogoCarriers(doc, manifest, source, new Set([LOGO_ICON])),
		).toHaveLength(1);
	});

	it("requires a target logo when an English installation excludes its ordinary Spanish carrier", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			json.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
			json.multimedia_map = {
				[LOGO_ICON]: {
					media_type: "CommCareImage",
					multimedia_id: "target-logo",
				},
			};
			(json as Record<string, unknown>).logo_refs = {
				[LOGO_SLOT]: { path: LOGO_ICON, m_id: "target-logo" },
			};
			overriding(json, { "modules.m0.icon": LOGO_ICON });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const moduleUuid = outcome.draft.doc.moduleOrder[0];
		const formUuid = outcome.draft.doc.formOrder[moduleUuid][0];
		const id = testMediaAssetId("other-icon");
		const profile = testUuid("english installation");
		const all = produce(outcome.draft.doc, (draft) => {
			draft.forms[formUuid].mediaByLanguage = { spa: { icon: id } };
			draft.appSettings.retainedMediaPlacements = [
				{
					asset: id,
					sourcePath: LOGO_ICON,
					site: {
						kind: "form",
						owner: formUuid,
						role: "icon",
						language: "es",
						layer: "ordinary",
					},
				},
				{
					asset: id,
					sourcePath: LOGO_ICON,
					site: {
						kind: "module",
						owner: moduleUuid,
						role: "icon",
						language: "en",
						layer: "override",
					},
				},
			];
		});
		const onlyEnglish = produce(all, (draft) => {
			draft.appSettings.installationProfiles = {
				[profile]: {
					uuid: profile,
					name: "English",
					languages: ["eng"],
					requiresPracticeWorker: false,
				},
			};
		});
		const assets = manifestFor(onlyEnglish);
		expect(missingTargetLogoCarriers(all, assets, null)).toEqual([]);
		expect(missingTargetLogoCarriers(onlyEnglish, assets, null)).toHaveLength(
			1,
		);
	});

	it("packages only the retained logo file when a named installation has no other use for its bytes", () => {
		const id = testMediaAssetId("menu-icon");
		const profile = testUuid("english release");
		const spanish = testUuid("spanish release");
		const doc = produce(app(), (draft) => {
			const moduleUuid = draft.moduleOrder[0];
			const formUuid = draft.formOrder[moduleUuid][0];
			draft.logo = id;
			draft.modules[moduleUuid].mediaByLanguage = { spa: { icon: id } };
			draft.forms[formUuid].mediaByLanguage = { spa: { icon: id } };
			draft.appSettings.installationProfiles = {
				[profile]: {
					uuid: profile,
					name: "English",
					languages: ["eng"],
					requiresPracticeWorker: false,
				},
				[spanish]: {
					uuid: spanish,
					name: "Spanish",
					languages: ["spa"],
					requiresPracticeWorker: false,
				},
			};
			draft.appSettings.retainedMediaPlacements = [
				{ asset: id, sourcePath: LOGO_ICON, site: { kind: "logo" } },
				{
					asset: id,
					sourcePath: MENU_ICON,
					site: {
						kind: "form",
						owner: formUuid,
						role: "icon",
						language: "es",
						layer: "ordinary",
					},
				},
			];
		});
		const assets = manifestFor(doc);
		const body = expandDoc(doc, { assets });
		const compileInstallation = (installationProfileUuid?: Uuid) =>
			compileCczParts(body, doc.appName, doc, {
				assets,
				installationProfileUuid,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: doc.appId,
				},
			});
		const { files, installedMedia } = compileInstallation(profile);
		expect(files["profile.ccpr"]).toContain(LOGO_ICON);
		expect(
			[...installedMedia.values()].map((asset) => jrFileRef(asset.wirePath)),
		).toEqual([LOGO_ICON]);
		const ordinaryPath = jrFileRef(assets.get(id)?.wirePath ?? "");
		for (const installation of [spanish, undefined]) {
			expect(
				new Set(
					[...compileInstallation(installation).installedMedia.values()].map(
						(asset) => jrFileRef(asset.wirePath),
					),
				),
			).toEqual(new Set([LOGO_ICON, MENU_ICON, ordinaryPath]));
		}
	});

	it("reads the same document after publishing two paths mapped to the same strict asset", async () => {
		const original = await readWithMedia(app(), (json) => {
			const menu = json.modules[0];
			menu.media_image = { en: MENU_ICON };
			// The form carries the alternate path as an ordinary resource, so HQ can
			// install both paths even though they own one media file.
			(menu.forms[0] as Record<string, unknown>).media_image = {
				en: MENU_ICON_ALIAS,
			};
			overriding(json, { "modules.m0.icon": MENU_ICON_ALIAS });
		});
		expect(findings(original)).toEqual([]);
		if (original.kind !== "read") throw new Error("The source did not read.");
		const doc = original.draft.doc;
		const id = testMediaAssetId("menu-icon");
		const assets = new Map(manifestFor(doc));
		const asset = assets.get(id);
		if (!asset) throw new Error("The source lost its icon.");
		assets.set(id, { ...asset, wirePath: MENU_ICON.replace("jr://file/", "") });
		const emitted = expandDoc(doc, { assets });
		expect(emitted.modules[0].media_image.en).toBe(MENU_ICON);
		const reread = await readWithMedia(doc, (json) => {
			json.modules = JSON.parse(
				JSON.stringify(emitted.modules),
			) as AppJson["modules"];
			json.translations = emitted.translations;
		});
		expect(findings(reread)).toEqual([]);
		if (reread.kind !== "read") throw new Error("The export did not read.");
		const own = (candidate: BlueprintDoc) =>
			candidate.modules[candidate.moduleOrder[0]].mediaByLanguage?.eng
				?.iconOverride;
		expect(own(reread.draft.doc)).toBe(own(doc));
		expect(own(doc)).toBeUndefined();
		expect(translationEntries(original)).toContain(
			"translations-generated-key-with-no-effect",
		);
	});

	it("keeps the missing result of an unpackaged alias of an installed icon", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			json.modules[0].media_image = { en: MENU_ICON };
			overriding(json, { "modules.m0.icon": MENU_ICON_ALIAS });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The alias did not read.");
		const doc = outcome.draft.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		const media = previewNavigationMedia(doc, "eng");
		expect(menu.mediaByLanguage?.eng?.iconAddressOverride).toBe(
			MENU_ICON_ALIAS,
		);
		expect(media.projected(menu).icon).toBeUndefined();
		expect(media.iconAddressAt(menu)).toBeUndefined();
		const assets = manifestFor(doc);
		const emitted = expandDoc(doc, { assets });
		expect(emitted.translations?.en["modules.m0.icon"]).toBe(MENU_ICON_ALIAS);
		expect(emitted.modules[0].media_image.en).not.toBe(MENU_ICON_ALIAS);
	});

	it("counts the ordinary file in a full installation and checks each named profile", async () => {
		const read = (separate: boolean) =>
			readWithMedia(app(), (json) => {
				const menu = json.modules[0];
				menu.media_image = { en: MENU_ICON, es: MENU_ICON };
				const form = menu.forms[0] as Record<string, unknown>;
				form.media_image = { en: OTHER_ICON };
				form.use_default_image_for_all = true;
				json.translations = { es: { "modules.m0.icon": OTHER_ICON } };
				if (separate)
					json.build_profiles = {
						spanish: { name: "Spanish", langs: ["es"] },
					};
			});
		expect(findings(await read(false))).toEqual([]);
		const limited = await read(true);
		expect(findings(limited)).toEqual([]);
		if (limited.kind !== "read") throw new Error("The named app did not read.");
		const doc = limited.draft.doc;
		const module = doc.modules[doc.moduleOrder[0]];
		const [profile] = Object.values(doc.appSettings.installationProfiles ?? {});
		expect(previewNavigationMedia(doc, "spa").projected(module).icon).toBe(
			testMediaAssetId("other-icon"),
		);
		expect(
			previewNavigationMedia(doc, "spa", profile.uuid).projected(module).icon,
		).toBeUndefined();
	});

	it.each([
		["icon", "media_image", MENU_ICON, OTHER_ICON, "other-icon"],
		["audioLabel", "media_audio", FORM_AUDIO, OTHER_AUDIO, "other-audio"],
	] as const)(
		"keeps a former language's only file when its generated %s address has locale whitespace",
		async (role, field, original, file, assetName) => {
			const key = role === "icon" ? "modules.m0.icon" : "modules.m0.audio";
			const address = `${file} `;
			const outcome = await readWithMedia(app(), (json) => {
				const menu = json.modules[0];
				menu[field] = { en: original, es: original };
				(menu.forms[0] as Record<string, unknown>)[field] = {
					en: original,
					fr: file,
				};
				overriding(json, { [key]: address });
				json.build_profiles = { field: { name: "Field", langs: ["en"] } };
			});
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The menu did not read.");
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			const form = doc.forms[doc.formOrder[menu.uuid][0]];
			const asset = testMediaAssetId(assetName);
			expect(form.mediaByFormerCode?.fr?.[role]).toBe(asset);
			const [profile] = Object.values(
				doc.appSettings.installationProfiles ?? {},
			);
			for (const platform of ["web-apps", "android"] as const) {
				const full = previewNavigationMedia(doc, "eng", undefined, platform);
				expect(
					role === "icon"
						? full.projected(menu).icon
						: full.audioAt(menu).audioLabel,
				).toBe(asset);
				const named = previewNavigationMedia(
					doc,
					"eng",
					profile.uuid,
					platform,
				);
				expect(
					role === "icon"
						? named.projected(menu).icon
						: named.audioAt(menu).audioLabel,
				).toBeUndefined();
			}
			const emitted = expandDoc(doc, { assets: manifestFor(doc) });
			expect(emitted.modules[0].forms[0][field]?.fr).toBe(file);
			expect(emitted.translations?.en?.[key]).toBe(address);
		},
	);

	it.each([
		["icon", "media_image", MENU_ICON, OTHER_ICON, "other-icon"],
		["audioLabel", "media_audio", FORM_AUDIO, OTHER_AUDIO, "other-audio"],
	] as const)(
		"keeps a former language's ordinary carrier for a generated %s",
		async (role, field, original, replacement, assetName) => {
			const key = role === "icon" ? "modules.m0.icon" : "modules.m0.audio";
			const edit = (json: AppJson) => {
				const menu = json.modules[0];
				menu[field] = { en: original, es: original };
				(menu.forms[0] as Record<string, unknown>)[field] = {
					en: original,
					fr: replacement,
				};
				overriding(json, { [key]: replacement });
			};
			const outcome = await readWithMedia(app(), edit);
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The menu did not read.");
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			const form = doc.forms[doc.formOrder[menu.uuid][0]];
			const translatedFile = testMediaAssetId(assetName);
			expect(form.mediaByFormerCode?.fr?.[role]).toBe(translatedFile);
			expect(menu.mediaByLanguage?.eng?.[`${role}Override`]).toBe(
				translatedFile,
			);
			const emitted = expandDoc(doc, { assets: manifestFor(doc) });
			const packagedPath = emitted.modules[0].forms[0][field]?.fr;
			expect(packagedPath).toBeTruthy();
			expect(emitted.translations?.en?.[key]).toBe(packagedPath);
			const named = await readWithMedia(app(), (json) => {
				edit(json);
				json.build_profiles = { field: { name: "Field", langs: ["en"] } };
			});
			expect(findings(named)).toEqual([]);
			if (named.kind !== "read") throw new Error("The named app did not read.");
			const namedDoc = named.draft.doc;
			const [profile] = Object.values(
				namedDoc.appSettings.installationProfiles ?? {},
			);
			expect(
				previewNavigationMedia(namedDoc, "eng", profile.uuid).projected(
					namedDoc.modules[namedDoc.moduleOrder[0]],
				)[role],
			).toBeUndefined();
		},
	);

	it("keeps an override equal to the full-app fallback for a limited installation", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			json.langs = [...(json.langs as string[]), "fr"];
			const menu = json.modules[0];
			menu.media_image = { en: MENU_ICON, es: OTHER_ICON };
			(menu.forms[0] as Record<string, unknown>).media_image = {
				fr: MENU_ICON,
			};
			json.translations = { fr: { "modules.m0.icon": MENU_ICON } };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const doc = outcome.draft.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		const localization = effectiveAppLocalization(doc.localization);
		expect(menu.mediaByLanguage?.fra?.iconOverride).toBe(
			testMediaAssetId("menu-icon"),
		);
		expect(
			navigationFilesInLanguage(menu, "fra", localization, ["fra", "spa"]).icon,
		).toBe(testMediaAssetId("menu-icon"));
	});

	it("counts media stored on a case list's ordinary menu item", async () => {
		const outcome = await readWithMedia(caseListApp(), (json) => {
			json.modules[0].media_image = { en: MENU_ICON };
			listBlocks(json).item.media_image = { en: OTHER_ICON };
			overriding(json, { "modules.m0.icon": OTHER_ICON });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		expect(
			outcome.draft.doc.modules[outcome.draft.doc.moduleOrder[0]]
				.mediaByLanguage?.eng?.iconOverride,
		).toBe(testMediaAssetId("other-icon"));
	});

	it("counts the exact path on a question's ordinary media in that language", async () => {
		const doc = app();
		const id = testMediaAssetId("other-icon");
		const withMedia = produce(doc, (draft) => {
			const field = Object.values(draft.fields)[0];
			if (field?.kind !== "text") throw new Error("Missing question.");
			field.label_media = { image: id };
		});
		const assets = new Map(manifestFor(withMedia));
		const asset = assets.get(id);
		if (!asset) throw new Error("Missing fixture image.");
		assets.set(id, {
			...asset,
			wirePath: OTHER_ICON.replace("jr://file/", ""),
		});
		const outcome = await readWithMedia(
			withMedia,
			(json) => {
				json.modules[0].media_image = { en: MENU_ICON };
				overriding(json, { "modules.m0.icon": OTHER_ICON });
			},
			assets,
		);
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		expect(
			outcome.draft.doc.modules[outcome.draft.doc.moduleOrder[0]]
				.mediaByLanguage?.eng?.iconOverride,
		).toBe(id);
	});

	it("follows the last emitted carrier when its validation is removed", () => {
		const image = testMediaAssetId("other-icon");
		const doc = produce(app(), (draft) => {
			const menu = draft.modules[draft.moduleOrder[0]];
			menu.icon = testMediaAssetId("menu-icon");
			menu.mediaByLanguage = { eng: { iconOverride: image } };
			const question = Object.values(draft.fields)[0];
			if (question?.kind !== "text") throw new Error("Missing Text question.");
			question.validate = { kind: "match-none" };
			question.validate_msg = proseText("Check the answer");
			question.retainedMedia = { constraintMsg: { image } };
		});
		const first = Object.values(doc.fields)[0];
		const packaging = (candidate: BlueprintDoc) =>
			ordinaryAssetInInstallation(
				candidate,
				effectiveAppLocalization(candidate.localization),
				"icon",
				image,
			);
		expect(packaging(doc)).toBe(true);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const cleared = produce(doc, (draft) => {
			const question = draft.fields[first.uuid];
			if (question.kind !== "text") throw new Error("Missing Text question.");
			delete question.validate;
		});
		expect(packaging(cleared)).toBe(false);
		expect(runValidation(cleared, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({ code: "MENU_MEDIA_LANGUAGE" }),
		);
		const restored = produce(cleared, (draft) => {
			const question = draft.fields[first.uuid];
			if (question.kind !== "text") throw new Error("Missing Text question.");
			question.label_media = { image };
		});
		expect(packaging(restored)).toBe(true);
		expect(runValidation(restored, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("does not substitute a different address to the same bytes after a carrier is removed", () => {
		const asset = testMediaAssetId("other-icon");
		const doc = produce(app(), (draft) => {
			const menu = draft.modules[draft.moduleOrder[0]];
			const form = draft.forms[draft.formOrder[menu.uuid][0]];
			const question = Object.values(draft.fields)[0];
			if (question?.kind !== "text") throw new Error("Missing Text question.");
			menu.icon = testMediaAssetId("menu-icon");
			menu.mediaByLanguage = { eng: { iconOverride: asset } };
			form.icon = asset;
			question.validate = { kind: "match-none" };
			question.validate_msg = proseText("Check the answer");
			question.retainedMedia = { constraintMsg: { image: asset } };
			draft.appSettings.retainedMediaPlacements = [
				{
					asset,
					site: {
						kind: "module",
						owner: menu.uuid,
						role: "icon",
						language: "en",
						layer: "override",
					},
					sourcePath: OTHER_ICON,
				},
				{
					asset,
					site: {
						kind: "question",
						owner: question.uuid,
						role: "image",
						language: "en",
						slot: "constraintMsg",
					},
					sourcePath: OTHER_ICON,
				},
				{
					asset,
					site: {
						kind: "form",
						owner: form.uuid,
						role: "icon",
						language: "en",
						layer: "ordinary",
					},
					sourcePath: "jr://file/commcare/image/other-copy.png",
				},
			];
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const cleared = produce(doc, (draft) => {
			const question = Object.values(draft.fields)[0];
			if (question?.kind !== "text") throw new Error("Missing Text question.");
			delete question.validate;
		});
		expect(
			ordinaryAssetInInstallation(
				cleared,
				effectiveAppLocalization(cleared.localization),
				"icon",
				asset,
			),
		).toBe(true);
		expect(runValidation(cleared, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({ code: "MENU_MEDIA_LANGUAGE" }),
		);
	});

	it("keeps a form's generated spoken label on that form and locale", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0] as AppJson["modules"][number];
			(menu.forms[0] as Record<string, unknown>).media_audio = {
				en: FORM_AUDIO,
			};
			menu.media_audio = { en: OTHER_AUDIO };
			overriding(json, { "forms.m0f0.audio": OTHER_AUDIO });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The form did not read.");
		const doc = outcome.draft.doc;
		const form = doc.forms[doc.formOrder[doc.moduleOrder[0]][0]];
		expect(form.audioLabel).toBe(testMediaAssetId("form-audio"));
		expect(form.mediaByLanguage?.eng?.audioLabelOverride).toBe(
			testMediaAssetId("other-audio"),
		);
	});

	it("looks for each translated menu recording's other carriers without walking the whole app again", async () => {
		// Each override asks where else the app names its file; the answer comes
		// from one index of the source a reading builds once, so the source
		// text a reading writes out grows with the app, not with its square.
		const menus = (count: number) =>
			inSpanish(
				buildDoc({
					modules: Array.from({ length: count }, (_, index) => ({
						name: `Visits ${index}`,
						forms: [
							{
								name: `Visit ${index}`,
								type: "survey" as const,
								fields: [f({ kind: "text", id: "q", label: proseText("Q") })],
							},
						],
					})),
				}),
				new Map(),
			);
		const written = async (count: number) => {
			const stringify = JSON.stringify;
			let characters = 0;
			const spy = vi
				.spyOn(JSON, "stringify")
				.mockImplementation((...args: Parameters<typeof stringify>) => {
					const text = stringify(...args);
					characters += text?.length ?? 0;
					return text;
				});
			try {
				const outcome = await readWithMedia(menus(count), (json) => {
					json.langs = ["en", "es"];
					const overrides: Record<string, string> = {};
					json.modules.forEach((menu, index) => {
						menu.media_audio = { en: OTHER_AUDIO };
						(menu.forms[0] as Record<string, unknown>).media_audio = {
							es: FORM_AUDIO,
						};
						overrides[`modules.m${index}.audio`] = FORM_AUDIO;
					});
					json.multimedia_map = {
						[FORM_AUDIO]: {
							media_type: "CommCareAudio",
							multimedia_id: "mapped-audio",
						},
					};
					Object.assign(json, {
						build_profiles: { field: { name: "Field", langs: ["en"] } },
					});
					overriding(json, overrides);
				});
				expect(findings(outcome)).toEqual([]);
				return characters;
			} finally {
				spy.mockRestore();
			}
		};
		const small = await written(6);
		const large = await written(24);
		expect(large).toBeLessThanOrEqual(5 * small);
	});

	it.each([
		[["en", "es"], true],
		[["es"], true],
		[["en"], false],
		[["en", "fr"], false],
		[["en", "fr", "es"], true],
	] as const)(
		"keeps the Spanish form carrier for an English menu recording in %j",
		async (languages, carriesRecording) => {
			const outcome = await readWithMedia(app(), (json) => {
				json.langs = ["en", "es", "fr"];
				const menu = json.modules[0];
				menu.media_audio = { en: OTHER_AUDIO };
				(menu.forms[0] as Record<string, unknown>).media_audio = {
					es: FORM_AUDIO,
				};
				json.multimedia_map = {
					[FORM_AUDIO]: {
						media_type: "CommCareAudio",
						multimedia_id: "mapped-audio",
					},
				};
				Object.assign(json, {
					build_profiles: { field: { name: "Field", langs: languages } },
				});
				overriding(json, { "modules.m0.audio": FORM_AUDIO });
			});
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The menu did not read.");
			const doc = outcome.draft.doc;
			const module = doc.modules[doc.moduleOrder[0]];
			const form = doc.forms[doc.formOrder[module.uuid][0]];
			const id = testMediaAssetId("form-audio");
			expect(module.mediaByLanguage?.eng?.audioLabelOverride).toBe(id);
			expect(storedNavigationFile(form, "audioLabel", "spa")).toBe(id);
			const assets = new Map(manifestFor(doc));
			const recording = assets.get(id);
			if (!recording) throw new Error("The carrier lost its recording.");
			assets.set(id, {
				...recording,
				wirePath: FORM_AUDIO.replace("jr://file/", ""),
			});
			const emitted = expandDoc(doc, { assets });
			expect(emitted.modules[0].forms[0].media_audio).toEqual({
				es: FORM_AUDIO,
			});
			expect(emitted.translations?.en["modules.m0.audio"]).toBe(FORM_AUDIO);
			const [profile] = Object.values(
				doc.appSettings.installationProfiles ?? {},
			);
			const { installedMedia, tables } = compileCczParts(
				emitted,
				doc.appName,
				doc,
				{
					assets,
					installationProfileUuid: profile.uuid,
					runtimeTarget: {
						server: "production",
						domain: "media-proof",
						appId: doc.appId,
					},
				},
			);
			expect(installedMedia.has(id)).toBe(carriesRecording);
			if (languages.some((language) => language === "en")) {
				expect(tables.en.get("modules.m0.audio")).toBe(FORM_AUDIO);
				expect(
					previewNavigationMedia(doc, "eng", profile.uuid).audioAt(module)
						.audioLabel,
				).toBe(carriesRecording ? id : undefined);
			}
		},
	);

	it.each([[undefined], ["es"]])(
		"distinguishes a mapped icon from another language's carrier (%s)",
		async (carrier) => {
			const outcome = await readWithMedia(app(), (json) => {
				const menu = json.modules[0];
				menu.media_image = { en: MENU_ICON };
				json.multimedia_map = {
					[OTHER_ICON]: {
						media_type: "CommCareImage",
						multimedia_id: "mapped-icon",
					},
				};
				if (carrier)
					(menu.forms[0] as Record<string, unknown>).media_image = {
						[carrier]: OTHER_ICON,
					};
				overriding(json, { "modules.m0.icon": OTHER_ICON });
			});
			expect(findings(outcome)).toEqual([]);
			if (carrier) {
				if (outcome.kind !== "read") throw new Error("The menu did not read.");
				const doc = outcome.draft.doc;
				const menuUuid = doc.moduleOrder[0];
				expect(doc.modules[menuUuid].icon).toBe(testMediaAssetId("menu-icon"));
				expect(doc.modules[menuUuid].mediaByLanguage?.eng?.iconOverride).toBe(
					testMediaAssetId("other-icon"),
				);
				const formUuid = doc.formOrder[menuUuid][0];
				const otherIcon = testMediaAssetId("other-icon");
				expect(storedNavigationFile(doc.forms[formUuid], "icon", "spa")).toBe(
					otherIcon,
				);
				const assets = new Map(manifestFor(doc));
				const source = assets.get(otherIcon);
				if (source === undefined) throw new Error("The carrier lost its file.");
				assets.set(otherIcon, {
					...source,
					wirePath: OTHER_ICON.replace("jr://file/", ""),
				});
				const emitted = expandDoc(doc, { assets });
				expect(emitted.modules[0].forms[0].media_image).toEqual({
					es: OTHER_ICON,
				});
				expect(emitted.translations?.en["modules.m0.icon"]).toBe(OTHER_ICON);

				const unavailable = produce(doc, (candidate) => {
					const profile = testUuid("english-only");
					candidate.appSettings.installationProfiles = {
						[profile]: {
							uuid: profile,
							name: "English",
							languages: ["eng"],
							requiresPracticeWorker: false,
						},
					};
				});
				expect(runValidation(unavailable, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual(
					[],
				);
				const { installedMedia, tables } = compileCczParts(
					emitted,
					doc.appName,
					unavailable,
					{
						assets,
						installationProfileUuid: testUuid("english-only"),
						runtimeTarget: {
							server: "production",
							domain: "media-proof",
							appId: doc.appId,
						},
					},
				);
				expect(installedMedia.has(otherIcon)).toBe(false);
				expect(tables.en.get("modules.m0.icon")).toBe(OTHER_ICON);
			} else {
				if (outcome.kind !== "read") throw new Error("The menu did not read.");
				const doc = outcome.draft.doc;
				expect(
					doc.modules[doc.moduleOrder[0]].mediaByLanguage?.eng
						?.iconAddressOverride,
				).toBe(OTHER_ICON);
			}
		},
	);

	it.each([
		[["en"], "es", false],
		[["en", "es"], "es", true],
		[["es"], "es", true],
		[["en"], "en", true],
	] as const)(
		"accounts for an icon in a named %j installation with its carrier in %s",
		async (languages, carrier, carriesIcon) => {
			const outcome = await readWithMedia(app(), (json) => {
				const menu = json.modules[0];
				menu.media_image = { en: MENU_ICON };
				(menu.forms[0] as Record<string, unknown>).media_image = {
					[carrier]: OTHER_ICON,
				};
				json.multimedia_map = {
					[OTHER_ICON]: {
						media_type: "CommCareImage",
						multimedia_id: "mapped-icon",
					},
				};
				Object.assign(json, {
					build_profiles: { field: { name: "Field", langs: languages } },
				});
				overriding(json, { "modules.m0.icon": OTHER_ICON });
			});
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error("The named app did not read.");
			const doc = outcome.draft.doc;
			const assets = manifestWithIconPaths(doc);
			const [profile] = Object.values(
				doc.appSettings.installationProfiles ?? {},
			);
			const { installedMedia } = compileCczParts(
				expandDoc(doc, { assets }),
				doc.appName,
				doc,
				{
					assets,
					installationProfileUuid: profile.uuid,
					runtimeTarget: {
						server: "production",
						domain: "media-proof",
						appId: doc.appId,
					},
				},
			);
			expect(installedMedia.has(testMediaAssetId("other-icon"))).toBe(
				carriesIcon,
			);
		},
	);

	it.each([
		["jr://media/site/menu.png", false, false],
		["jr://media/site/menu.png", true, false],
		["jr://file/commcare/media/site/menu.png ", true, true],
	] as const)(
		"keeps the translated address %s and its separately installed file (%s, Web Apps %s)",
		async (address, packaged, webResolves) => {
			const installedPath = "jr://file/commcare/media/site/menu.png";
			const outcome = await readWithMedia(
				app(),
				(json) => {
					json.modules[0].media_image = { en: MENU_ICON };
					if (packaged) {
						(json.modules[0].forms[0] as Record<string, unknown>).media_image =
							{
								en: installedPath,
							};
						json.multimedia_map = {
							[installedPath]: {
								media_type: "CommCareImage",
								multimedia_id: "installed-image",
							},
						};
					}
					overriding(json, { "modules.m0.icon": address });
				},
				undefined,
				{ ...ASSETS, [installedPath]: ASSETS[OTHER_ICON] },
			);
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The menu did not read.");
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			const assets = manifestFor(doc);
			const runtimeTarget = {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			} as const;
			const expanded = expandDoc(doc, { assets, runtimeTarget });
			expect(expanded.translations?.en["modules.m0.icon"]).toBe(address);
			if (packaged)
				expect(expanded.modules[0].forms[0].media_image?.en).toBe(
					installedPath,
				);
			expect(
				previewNavigationMedia(doc, "eng", undefined, "web-apps").projected(
					menu,
				).icon,
			).toBe(webResolves ? testMediaAssetId("other-icon") : undefined);
			expect(
				previewNavigationMedia(doc, "eng", undefined, "android").projected(menu)
					.icon,
			).toBe(packaged ? testMediaAssetId("other-icon") : undefined);
			expect(translationEntries(outcome)).toContain(
				packaged
					? "translations-generated-navigation-installed-media-alias"
					: "translations-generated-navigation-local-address-without-file",
			);
		},
	);

	it.each([
		["jr://media/site/visit.mp3", "jr://file/commcare/media/site/visit.mp3"],
		["JR://FILE/commcare/audio/translated.mp3", OTHER_AUDIO],
		["jr://file/commcare/audio/./translated.mp3", OTHER_AUDIO],
	])(
		"resolves Android's translated recording %s against the installed file",
		async (address, path) => {
			const key = "modules.m0.audio";
			const outcome = await readWithMedia(
				app(),
				(json) => {
					json.modules[0].media_audio = { en: FORM_AUDIO };
					(json.modules[0].forms[0] as Record<string, unknown>).media_audio = {
						en: path,
					};
					json.multimedia_map = {
						[path]: {
							media_type: "CommCareAudio",
							multimedia_id: "installed-audio",
						},
					};
					overriding(json, { [key]: address });
				},
				undefined,
				{ ...ASSETS, [path]: ASSETS[OTHER_AUDIO] },
			);
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error("The recording did not read.");
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			const assets = manifestFor(doc);
			const wire = expandDoc(doc, { assets });
			expect(wire.translations?.en[key]).toBe(address);
			expect(wire.modules[0].forms[0].media_audio?.en).toBe(path);
			expect(
				previewNavigationMedia(doc, "eng", undefined, "web-apps").audioAt(menu),
			).toEqual({ audioAddress: address });
			expect(
				previewNavigationMedia(doc, "eng", undefined, "android").audioAt(menu),
			).toEqual({ audioLabel: testMediaAssetId("other-audio") });
			expect(translationEntries(outcome)).toContain(
				"translations-generated-navigation-installed-media-alias",
			);
		},
	);

	it("keeps a generated override whose file HQ leaves out of the installation", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			json.modules[0].media_image = { en: MENU_ICON };
			overriding(json, { "modules.m0.icon": OTHER_ICON });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const doc = outcome.draft.doc;
		const assets = manifestFor(doc);
		const { tables } = compileCczParts(
			expandDoc(doc, { assets }),
			doc.appName,
			doc,
			{
				assets,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: doc.appId,
				},
			},
		);
		expect(tables.en.get("modules.m0.icon")).toBe(OTHER_ICON);
		expect(tables.default.get("modules.m0.icon")).toBe(OTHER_ICON);
	});

	it.each([
		[
			"jr://file/commcare/image/unmapped.png",
			"translations-generated-menu-icon-without-mapping",
		],
		[
			"not-an-installation-file",
			"translations-generated-navigation-unresolved-icon-address",
		],
		["./icon.png", "translations-generated-navigation-relative-icon-address"],
	])(
		"keeps an unresolved generated navigation icon without a file hand-off (%s)",
		async (path, entry) => {
			const outcome = await readWithMedia(app(), (json) => {
				json.modules[0].media_image = { en: MENU_ICON };
				overriding(json, { "modules.m0.icon": path });
			});
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The menu did not read.");
			const doc = outcome.draft.doc;
			expect(
				doc.modules[doc.moduleOrder[0]].mediaByLanguage?.eng
					?.iconAddressOverride,
			).toBe(path);
			expect(translationEntries(outcome)).toContain(entry);
			expect(outcome.claims.handOffs.map((ref) => ref.subject)).not.toContain(
				path,
			);
			expect(translationEntries(outcome)).not.toContain(
				"translations-generated-navigation-file",
			);
			const assets = manifestFor(doc);
			const runtimeTarget = {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			} as const;
			const { tables } = compileCczParts(
				expandDoc(doc, { assets, runtimeTarget }),
				doc.appName,
				doc,
				{ assets, runtimeTarget },
			);
			expect(tables.en.get("modules.m0.icon")).toBe(path);
			const menu = doc.modules[doc.moduleOrder[0]];
			expect(
				previewNavigationMedia(doc, "eng", undefined, "android").iconAddressAt(
					menu,
				),
			).toBe(path.startsWith("./") ? path : undefined);
			expect(
				previewNavigationMedia(doc, "eng", undefined, "web-apps").iconAddressAt(
					menu,
				),
			).toBeUndefined();
		},
	);

	// HQ's build prunes a `multimedia_map` key no ordinary carrier or logo requests before
	// its media suite would raise for a key outside `jr://file/`
	// (`ApplicationMediaMixin.remove_unused_mappings`, `MediaSuiteGenerator.media_resources`;
	// `proof/hq/test_generated_navigation_media.py`), so the locale names an address with no
	// installed file, as the same value with no map entry does.
	it.each([
		[
			"media_image",
			MENU_ICON,
			"modules.m0.icon",
			"commcare/image/translated.png",
			"image",
			"iconAddressOverride",
			"translations-generated-navigation-unresolved-icon-address",
		],
		[
			"media_audio",
			FORM_AUDIO,
			"modules.m0.audio",
			"commcare/audio/translated.mp3",
			"audio",
			"audioAddressOverride",
			"translations-generated-navigation-audio-without-local-reference",
		],
	] as const)(
		"keeps a mapped %s path no ordinary carrier requests as the address the release leaves",
		async (field, ordinary, key, path, mediaKind, slot, entry) => {
			const outcome = await readWithMedia(
				app(),
				(json) => {
					json.modules[0][field] = { en: ordinary, es: ordinary };
					overriding(json, { [key]: path });
				},
				undefined,
				{
					...ASSETS,
					[path]: {
						kind: "asset",
						assetId: testMediaAssetId("pruned"),
						mediaKind,
					},
				},
			);
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The menu did not read.");
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			expect(menu.mediaByLanguage?.eng?.[slot]).toBe(path);
			expect(translationEntries(outcome)).toContain(entry);
			expect(translationEntries(outcome)).not.toContain(
				"translations-generated-navigation-file-not-packaged",
			);
			expect(outcome.claims.handOffs.map((ref) => ref.subject)).not.toContain(
				path,
			);
			const assets = manifestFor(doc);
			expect(assets.has(testMediaAssetId("pruned"))).toBe(false);
			expect(expandDoc(doc, { assets }).translations?.en?.[key]).toBe(path);
		},
	);

	// HQ's build keeps a carriage return, and HQ's default table and Core both end the locale
	// line there (`commcare_translations.loads`, `LocalizationUtils.parseLocaleInput`), so a
	// line holding nothing before it defines no string in the language, with or without spaces:
	// the language reads the default table's icon.
	it("keeps an icon locale whose first line is empty as the address it is", async () => {
		const key = "modules.m0.icon";
		const raw = `\r${OTHER_ICON}`;
		const outcome = await readWithMedia(app(), (source) => {
			source.langs = ["en", "es", "fr"];
			source.modules[0].media_image = { en: MENU_ICON, es: OTHER_ICON };
			source.translations = { en: { [key]: raw } };
		});
		expect(findings(outcome)).toEqual([]);
		expect(translationEntries(outcome)).toContain(
			"translations-generated-navigation-unresolved-icon-address",
		);
		if (outcome.kind !== "read") throw Error("The icon locale did not read.");
		const { doc } = outcome.draft;
		const menu = doc.modules[doc.moduleOrder[0]];
		expect(menu.mediaByLanguage?.eng?.iconAddressOverride).toBe(raw);
		const assets = manifestFor(doc);
		const emitted = expandDoc(doc, { assets });
		expect(emitted.translations?.en?.[key]).toBe(raw);
		const parts = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "locale-proof",
				appId: doc.appId,
			},
		});
		const read = (table: ReadonlyMap<string, string>) =>
			readLocaleFileAsCore(
				localeFileText(table, parts.retainedMediaAddressLocales),
			).get(key);
		expect(read(parts.tables.en)).toBeUndefined();
		// HQ's default table keeps the first build language's value whole, so
		// Core reads no icon there either (proof/hq/test_generated_navigation_media.py).
		expect(read(parts.tables.default)).toBeUndefined();
	});

	// Postgres text holds no NUL, so neither reading keeps an address that holds one.
	it("leaves a navigation or case image override holding a NUL not yet held", async () => {
		const menu = await readWithMedia(app(), (json) => {
			json.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
			overriding(json, {
				"modules.m0.icon": "jr://file/commcare/image/a\u0000b.png",
			});
		});
		expect(findings(menu)).toEqual([
			"application-and-settings/translations-generated-navigation-file-not-packaged",
		]);
		const image = await readWithMedia(caseListApp(), (json) => {
			const details = json.modules[1].case_details as Record<
				string,
				Record<string, unknown>
			>;
			details.short.columns = [
				{
					model: "case",
					field: "name",
					format: "enum-image",
					header: { en: "Status", es: "Estado" },
					enum: [
						{ key: "Registered", value: { en: MENU_ICON, es: MENU_ICON } },
					],
				},
			];
			json.translations = {
				en: {
					"m1.case_short.case_name_1.enum.kRegistered":
						"jr://file/commcare/image/a\u0000b.png",
				},
			};
		});
		expect(findings(image)).toEqual([
			"application-and-settings/translations-generated-key-anything-else",
		]);
	});

	it("refuses an override that stood on an ordinary file the media plan leaves out", async () => {
		const unreadable = "jr://file/commcare/image/unreadable.png";
		const outcome = await readWithMedia(
			app(),
			(json) => {
				json.modules[0].media_image = { en: MENU_ICON, es: unreadable };
				(json.modules[0].forms[0] as Record<string, unknown>).media_image = {
					en: OTHER_ICON,
				};
				overriding(json, { "modules.m0.icon": OTHER_ICON });
			},
			undefined,
			{ ...ASSETS, [unreadable]: { kind: "unreadable" } },
		);
		expect(findings(outcome)).toEqual([
			"application-and-settings/translations-generated-navigation-file-not-packaged",
		]);
	});

	// A value that starts as a web address but does not parse is neither an
	// address the reading keeps nor a file it packages: it stays not yet held
	// under the same entry as a NUL and a left-out ordinary file.
	it.each(["https://", "http://a b"])(
		"leaves an icon override %j that is no address and no packaged file not yet held",
		async (value) => {
			const outcome = await readWithMedia(app(), (json) => {
				json.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
				overriding(json, { "modules.m0.icon": value });
			});
			expect(findings(outcome)).toEqual([
				"application-and-settings/translations-generated-navigation-file-not-packaged",
			]);
		},
	);

	it.each([
		"not-an-installation-file",
		"./lookup.mp3",
		"http://example.invalid/lookup.mp3",
		"https://example.invalid/lookup.mp3",
	])(
		"keeps a generated navigation recording address independently of its packaged file (%s)",
		async (path) => {
			const outcome = await readWithMedia(app(), (json) => {
				json.modules[0].media_audio = { en: FORM_AUDIO, es: FORM_AUDIO };
				json.translations = { en: { "modules.m0.audio": path } };
			});
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The menu did not read.");
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			const languages = effectiveAppLocalization(doc.localization);
			expect(menu.mediaByLanguage?.eng?.audioAddressOverride).toBe(path);
			expect(
				navigationFilesInLanguage(menu, "eng", languages).audioLabel,
			).toBeUndefined();
			expect(navigationFilesInLanguage(menu, "spa", languages).audioLabel).toBe(
				menu.audioLabel,
			);
			const assets = new Map(manifestFor(doc));
			const recording = menu.audioLabel && assets.get(menu.audioLabel);
			if (!recording) throw Error("The menu's ordinary audio was not adopted.");
			const wirePath = jrFileRef(recording.wirePath);
			const emitted = expandDoc(doc, { assets });
			const key = "modules.m0.audio";
			expect(emitted.translations?.en?.[key]).toBe(path);
			expect(emitted.modules[0].media_audio.en).toBe(wirePath);
			const { tables } = compileCczParts(emitted, doc.appName, doc, {
				assets,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: doc.appId,
				},
			});
			expect(tables.en.get(key)).toBe(path);
			expect(tables.default.get(key)).toBe(path);
			expect(tables.es.get(key)).toBe(wirePath);
			expect(outcome.claims.handOffs.map((ref) => ref.subject)).not.toContain(
				path,
			);
		},
	);

	it.each(["http", "https", "HTTPS", "HtTp"])(
		"keeps a %s icon address independently of its ordinary file",
		async (scheme) => {
			const address = `${scheme}://media.example.invalid/menu.png`;
			const original = await readWithMedia(app(), (json) => {
				json.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
				json.translations = { en: { "modules.m0.icon": address } };
			});
			expect(findings(original)).toEqual([]);
			if (original.kind !== "read") throw new Error("The menu did not read.");
			const doc = original.draft.doc;
			expect(contentRunsOn(doc)).toEqual(["web-apps", "android"]);
			const uuid = doc.moduleOrder[0];
			const menu = doc.modules[uuid];
			const languages = effectiveAppLocalization(doc.localization);
			expect(navigationFilesInLanguage(menu, "eng", languages)).toMatchObject({
				iconAddress: address,
			});
			expect(navigationFilesInLanguage(menu, "spa", languages).icon).toBe(
				menu.icon,
			);
			const assets = manifestFor(doc);
			const emitted = expandDoc(doc, { assets });
			const key = "modules.m0.icon";
			expect(emitted.translations?.en?.[key]).toBe(address);
			const ordinary = emitted.modules[0].media_image.en;
			expect(ordinary).toMatch(/^jr:\/\/file\//);
			const { tables } = compileCczParts(emitted, doc.appName, doc, {
				assets,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: doc.appId,
				},
			});
			expect(tables.default.get(key)).toBe(address);
			expect(tables.en.get(key)).toBe(address);
			expect(tables.es.get(key)).toBe(ordinary);
			const verdict = mutationCommitVerdict(
				doc,
				[{ kind: "setModuleMedia", uuid, icon: null, language: "eng" }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			expect(verdict.nextDoc.modules[uuid].icon).toBe(menu.icon);
			expect(
				verdict.nextDoc.modules[uuid].mediaByLanguage?.eng?.iconAddressOverride,
			).toBeUndefined();
		},
	);

	it("keeps the Android installation whose languages use packaged icons", async () => {
		const address = "HTTPS://media.example.invalid/clinic.png";
		const result = await readWithMedia(app(), (json) => {
			json.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
			json.translations = { en: { "modules.m0.icon": address } };
			json.build_profiles = {
				spanish: { name: "Spanish", langs: ["es"] },
				english: { name: "English", langs: ["en"] },
			};
		});
		if (result.kind !== "read") throw Error(JSON.stringify(result.findings));
		const doc = result.draft.doc;
		const profiles = Object.values(doc.appSettings.installationProfiles ?? {});
		const spanish = profiles.find(({ name }) => name === "Spanish");
		const english = profiles.find(({ name }) => name === "English");
		if (!spanish || !english)
			throw Error("Expected both installation profiles.");
		expect(contentRunsOn(doc)).toEqual(["web-apps", "android"]);
		expect(installationArchiveIssue(doc)).toBeUndefined();
		expect(installationArchiveIssue(doc, english.uuid)).toBeUndefined();
		expect(installationArchiveIssue(doc, spanish.uuid)).toBeUndefined();
		const assets = manifestFor(doc);
		const { tables } = compileCczParts(
			expandDoc(doc, { assets }),
			doc.appName,
			doc,
			{
				assets,
				installationProfileUuid: spanish.uuid,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: doc.appId,
				},
			},
		);
		expect(tables.default.get("modules.m0.icon")).toMatch(/^jr:\/\/file\//);
		expect(tables.es.get("modules.m0.icon")).toMatch(/^jr:\/\/file\//);
	});

	it("retains addresses on a module without a tile and a permanently hidden form", async () => {
		const address = "https://media.example.invalid/clinic.png";
		const result = await readWithMedia(app(), (json) => {
			const module = json.modules[0];
			module.put_in_root = true;
			module.media_image = { en: MENU_ICON, es: MENU_ICON };
			const form = module.forms[0];
			form.form_filter = "false()";
			form.media_image = { en: MENU_ICON, es: MENU_ICON };
			json.translations = {
				en: { "modules.m0.icon": address, "forms.m0f0.icon": address },
			};
		});
		if (result.kind !== "read") throw Error(JSON.stringify(result.findings));
		const module = result.draft.doc.modules[result.draft.doc.moduleOrder[0]];
		const form =
			result.draft.doc.forms[result.draft.doc.formOrder[module.uuid][0]];
		expect(module.mediaByLanguage?.eng?.iconAddressOverride).toBe(address);
		expect(form.mediaByLanguage?.eng?.iconAddressOverride).toBe(address);
		expect(contentRunsOn(result.draft.doc)).toEqual(["web-apps", "android"]);
	});

	it.each(["false()", "1 = 0", "1 > 2", "not(1 <= 2)"])(
		"keeps a network icon on a registration action Core omits (%s)",
		async (condition) => {
			const address = "https://media.example.invalid/register.png";
			const result = await readWithMedia(caseListApp(), (json) => {
				const { register } = listBlocks(json);
				register.relevancy_expression = condition;
				register.media_image = { en: MENU_ICON };
				json.translations = { en: { "case_list_form.m1.icon": address } };
			});
			if (result.kind !== "read") throw Error(JSON.stringify(result.findings));
			const doc = result.draft.doc;
			expect(contentRunsOn(doc)).toEqual(["web-apps", "android"]);
			expect(installationArchiveIssue(doc)).toBeUndefined();
			expect(
				doc.modules[doc.moduleOrder[1]].caseListRegistrationForm,
			).toMatchObject({
				kind: "always",
				mediaByLanguage: { eng: { iconAddressOverride: address } },
			});
		},
	);

	it.each([
		["a list of rows", undefined, { kind: "unread" }],
		["a custom tile", "custom", { kind: "shows", value: MENU_ICON }],
		["an icon tile", "icon_text_grid", { kind: "shows", value: MENU_ICON }],
	] as const)(
		"reads the Register icon key on a Display Only Forms menu with %s as the screen does",
		(_, template, reading) => {
			// HQ's tile adds the Register action whatever `put_in_root` says
			// (`case_tiles.py`, `DetailContributor.add_register_action`), and the
			// action reads `case_list_form.m0.icon`; a list of rows on such a
			// menu shows no Register button, so no screen reads the key.
			const modules = [
				{
					put_in_root: true,
					case_details: {
						short:
							template === undefined ? {} : { case_tile_template: template },
					},
					case_list_form: {
						form_id: "register",
						media_image: { en: MENU_ICON },
					},
				},
			];
			expect(
				sourceNavigationMediaReading(modules, ["en"], {
					key: "case_list_form.m0.icon",
					language: "en",
				}),
			).toEqual(reading);
		},
	);

	it("keeps network icon keys on form commands, case list entries and registration actions", async () => {
		const address = "http://media.example.invalid/linked.png";
		const original = await readWithMedia(caseListApp(), (json) => {
			const { item, register } = listBlocks(json);
			const form = json.modules[1].forms[0] as Record<string, unknown>;
			for (const carrier of [item, register, form])
				carrier.media_image = { en: MENU_ICON, es: MENU_ICON };
			json.translations = {
				es: {
					"forms.m1f0.icon": address,
					"case_lists.m1.icon": address,
					"case_list_form.m1.icon": address,
				},
			};
		});
		expect(findings(original)).toEqual([]);
		if (original.kind !== "read") throw new Error("The app did not read.");
		const doc = original.draft.doc;
		const assets = manifestFor(doc);
		const emitted = expandDoc(doc, { assets });
		const { tables } = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			},
		});
		for (const key of [
			"forms.m1f0.icon",
			"case_lists.m1.icon",
			"case_list_form.m1.icon",
		]) {
			expect(emitted.translations?.es?.[key]).toBe(address);
			expect(tables.es.get(key)).toBe(address);
			expect(tables.en.get(key)).toMatch(/^jr:\/\/file\//);
		}
	});

	it.each([false, true])(
		"checks the native packaging read of a translated icon carried only by an image map (blank source: %s)",
		async (blankSource) => {
			const result = await readWithMedia(caseListApp(), (json) => {
				const module = json.modules[1];
				module.media_image = { en: MENU_ICON, es: MENU_ICON };
				const details = module.case_details as Record<
					string,
					Record<string, unknown>
				>;
				details.short.columns = [
					{
						model: "case",
						field: "name",
						format: "enum-image",
						header: { en: "Visit icon", es: "Visit icon" },
						enum: [
							{
								key: "new",
								value: { ...(blankSource && { en: "" }), es: OTHER_ICON },
							},
						],
					},
				];
				json.translations = { en: { "modules.m1.icon": OTHER_ICON } };
				json.build_profiles = { english: { name: "English", langs: ["en"] } };
			});
			if (blankSource) {
				expect(findings(result)).toEqual([]);
				if (result.kind !== "read")
					throw new Error("The case image did not read.");
				const doc = result.draft.doc;
				expect(
					doc.modules[doc.moduleOrder[1]].mediaByLanguage?.eng
						?.iconAddressOverride,
				).toBe(OTHER_ICON);
			} else {
				expect(findings(result)).toEqual([]);
				if (result.kind !== "read")
					throw new Error("The case image did not read.");
				const doc = result.draft.doc;
				const menu = doc.modules[doc.moduleOrder[1]];
				expect(menu.mediaByLanguage?.eng?.iconOverride).toBe(
					testMediaAssetId("other-icon"),
				);
				expect(menu.caseListConfig?.columns[0]).toMatchObject({
					kind: "image-map",
					mapping: [
						{
							value: "new",
							filesByCode: { es: testMediaAssetId("other-icon") },
						},
					],
				});
			}
		},
	);

	it.each(["ordinary", "generated"] as const)(
		"keeps a previously published built-in icon in the %s case image",
		async (carrier) => {
			const path = "jr://file/commcare/image/published-icon.png";
			const id = builtinIconRef("register");
			const key = "m1.case_short.case_name_1.enum.kRegistered";
			const reading = await readWithMedia(
				caseListApp(),
				(json) => {
					const menu = json.modules[1];
					const details = menu.case_details as Record<
						string,
						Record<string, unknown>
					>;
					const address = carrier === "ordinary" ? path : MENU_ICON;
					details.short.columns = [
						{
							model: "case",
							field: "name",
							format: "enum-image",
							header: { en: "Visit icon", es: "Visit icon" },
							enum: [
								{ key: "Registered", value: { en: address, es: address } },
							],
						},
					];
					if (carrier === "generated") {
						(menu.forms[0] as Record<string, unknown>).media_image = {
							en: path,
						};
						overriding(json, { [key]: path });
					}
				},
				undefined,
				{
					...ASSETS,
					[path]: { kind: "asset", assetId: id, mediaKind: "image" },
				},
			);
			expect(findings(reading)).toEqual([]);
			if (reading.kind !== "read")
				throw new Error("The case image did not read.");
			const doc = reading.draft.doc;
			const column = doc.modules[doc.moduleOrder[1]].caseListConfig?.columns[0];
			if (column?.kind !== "image-map")
				throw new Error("Expected a case image map.");
			expect(
				workerCaseImageFile(doc, "eng")(
					column.mapping[0],
					"caseRows",
					column.uuid,
				).visible,
			).toBe(id);
			const assets = new Map(manifestFor(doc));
			const file = assets.get(id);
			if (!file)
				throw new Error("The case image is missing from the manifest.");
			assets.set(id, { ...file, wirePath: path.slice("jr://file/".length) });
			const emitted = expandDoc(doc, { assets });
			const { files, tables, installedMedia } = compileCczParts(
				emitted,
				doc.appName,
				doc,
				{
					assets,
					runtimeTarget: {
						server: "production",
						domain: "media-proof",
						appId: doc.appId,
					},
				},
			);
			if (carrier === "generated") {
				expect(tables.en.get(key)).toBe(path);
			} else {
				expect(
					emitted.modules[1].case_details.short.columns[0].enum,
				).toMatchObject([{ value: { en: path, es: path } }]);
				expect(files["suite.xml"]).toContain(path);
			}
			expect(installedMedia.get(id)?.wirePath).toBe(
				path.slice("jr://file/".length),
			);
		},
	);

	it.each(["current-language", "former-language", "target-logo"] as const)(
		"uses exactly the installed case-image file from a %s carrier",
		async (carrier) => {
			const path = carrier === "target-logo" ? LOGO_ICON : OTHER_ICON;
			const image =
				carrier === "target-logo"
					? testMediaAssetId("other-icon")
					: builtinIconRef("register");
			const key = "m1.case_short.case_name_1.enum.kRegistered";
			const reading = await readWithMedia(
				caseListApp(),
				(json) => {
					const menu = json.modules[1];
					const details = menu.case_details as Record<
						string,
						Record<string, unknown>
					>;
					details.short.columns = [
						{
							model: "case",
							field: "name",
							format: "enum-image",
							header: { en: "Status", es: "Estado" },
							enum: [
								{ key: "Registered", value: { en: MENU_ICON, es: MENU_ICON } },
							],
						},
					];
					if (carrier === "target-logo") {
						const mapped = {
							media_type: "CommCareImage",
							multimedia_id: "case-map-logo",
						};
						json.multimedia_map = { [path]: mapped };
						(json as Record<string, unknown>).logo_refs = {
							[LOGO_SLOT]: { path, m_id: mapped.multimedia_id },
						};
					} else {
						(menu.forms[0] as Record<string, unknown>).media_image = {
							[carrier === "former-language" ? "fr" : "en"]: path,
						};
					}
					json.translations = { es: { [key]: path } };
					json.build_profiles = { spanish: { name: "Spanish", langs: ["es"] } };
				},
				undefined,
				{
					...ASSETS,
					[path]: { kind: "asset", assetId: image, mediaKind: "image" },
				},
			);
			expect(findings(reading)).toEqual([]);
			if (reading.kind !== "read") throw Error("The image did not read.");
			const { doc } = reading.draft;
			const [profile] = Object.values(
				doc.appSettings.installationProfiles ?? {},
			);
			const column = doc.modules[doc.moduleOrder[1]].caseListConfig?.columns[0];
			if (column?.kind !== "image-map" || !profile)
				throw Error("The image column and profile must survive.");
			const assets = new Map(manifestFor(doc));
			const file = assets.get(image);
			if (!file)
				throw new Error("The installation did not resolve the selected image.");
			assets.set(image, { ...file, wirePath: path.slice(10) });
			const emitted = expandDoc(doc, { assets });
			for (const uuid of [undefined, profile.uuid]) {
				const available = uuid === undefined || carrier === "target-logo";
				const parts = compileCczParts(emitted, doc.appName, doc, {
					assets,
					installationProfileUuid: uuid,
					runtimeTarget: {
						server: "production",
						domain: "media-proof",
						appId: doc.appId,
					},
				});
				expect(parts.tables.es.get(key)).toBe(path);
				expect(
					[...parts.installedMedia.values()].some(
						({ wirePath }) => jrFileRef(wirePath) === path,
					),
				).toBe(available);
				expect(
					workerCaseImageFile(doc, "spa", uuid)(
						column.mapping[0],
						"caseRows",
						column.uuid,
					).visible,
				).toBe(available ? image : undefined);
			}
			expect(missingTargetLogoCarriers(doc, assets, null)).toHaveLength(
				carrier === "target-logo" ? 1 : 0,
			);
		},
	);

	it("brings in both case images and uses the released language's file in Preview and CCZ", async () => {
		const original = await readWithMedia(caseListApp(), (json) => {
			const menu = json.modules[1];
			const details = menu.case_details as Record<
				string,
				Record<string, unknown>
			>;
			// The named-language path is also reached by the full media package.
			menu.media_image = { en: OTHER_ICON, es: OTHER_ICON };
			details.short.columns = [
				{
					model: "case",
					field: "name",
					format: "enum-image",
					header: { en: "Visit icon", es: "Visit icon" },
					enum: [
						{ key: "Registered", value: { en: MENU_ICON, es: OTHER_ICON } },
						{ key: "Finished", value: { en: "", es: OTHER_ICON } },
					],
				},
			];
		});
		expect(findings(original)).toEqual([]);
		if (original.kind !== "read")
			throw new Error("The localized case list did not read.");
		const doc = original.draft.doc;
		const menuUuid = doc.moduleOrder[1];
		const assets = manifestFor(doc);
		const sourceFile = testMediaAssetId("menu-icon");
		const spanishFile = testMediaAssetId("other-icon");
		const english = projectWorkerModule(doc, "eng", menuUuid)?.caseListConfig
			?.columns[0];
		const spanish = projectWorkerModule(doc, "spa", menuUuid)?.caseListConfig
			?.columns[0];
		expect(english).toMatchObject({
			kind: "image-map",
			mapping: [{ assetId: sourceFile }, { assetId: spanishFile }],
		});
		expect(spanish).toMatchObject({
			kind: "image-map",
			mapping: [{ assetId: spanishFile }, { assetId: spanishFile }],
		});
		const emitted = expandDoc(doc, { assets });
		const { tables, files } = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			},
		});
		const sourcePath = jrFileRef(assets.get(sourceFile)?.wirePath ?? "");
		const spanishPath = jrFileRef(assets.get(spanishFile)?.wirePath ?? "");
		const first = "m1.case_short.case_name_1.enum.kRegistered";
		const second = "m1.case_short.case_name_1.enum.kFinished";
		expect(files["suite.xml"]).toContain(`<locale id="${first}"`);
		expect(tables.en.get(first)).toBe(sourcePath);
		expect(tables.es.get(first)).toBe(spanishPath);
		expect(tables.en.has(second)).toBe(false);
		expect(tables.default.get(second)).toBe(spanishPath);
		expect(
			emitted.modules[1].case_details?.short?.columns[0].enum,
		).toMatchObject([
			{ value: { en: sourcePath, es: spanishPath } },
			{ value: { en: "", es: spanishPath } },
		]);
	});

	it("joins case list and details aliases that install in exactly the same profiles", async () => {
		const outcome = await readWithMedia(caseListApp(), (json) => {
			const menu = json.modules[1];
			const details = menu.case_details as Record<
				string,
				Record<string, unknown>
			>;
			const column = {
				model: "case",
				field: "name",
				format: "enum-image",
				header: { en: "Status" },
			};
			details.short.columns = [
				{ ...column, enum: [{ key: "Ready", value: { en: MENU_ICON } }] },
			];
			details.long.columns = [
				{ ...column, enum: [{ key: "Ready", value: { en: MENU_ICON_ALIAS } }] },
			];
			json.build_profiles = { spanish: { name: "Spanish", langs: ["es"] } };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The case images did not read.");
		const doc = outcome.draft.doc;
		const config = doc.modules[doc.moduleOrder[1]].caseListConfig;
		expect(config?.columns).toHaveLength(1);
		expect(config?.columns[0]).toMatchObject({ kind: "image-map" });
		expect(config?.columns[0]).not.toHaveProperty("visibleInList", false);
		expect(config?.columns[0]).not.toHaveProperty("visibleInDetail", false);
	});

	it.each([false, true])(
		"uses a named profile's translated case image only if HQ can package it (full carrier: %s)",
		async (fullCarrier) => {
			const result = await readWithMedia(caseListApp(), (json) => {
				const menu = json.modules[1];
				const details = menu.case_details as Record<
					string,
					Record<string, unknown>
				>;
				details.short.columns = [
					{
						model: "case",
						field: "name",
						format: "enum-image",
						header: { en: "Status" },
						enum: [{ key: "Ready", value: { en: MENU_ICON, es: OTHER_ICON } }],
					},
				];
				if (fullCarrier) menu.media_image = { en: OTHER_ICON };
				json.build_profiles = { spanish: { name: "Spanish", langs: ["es"] } };
			});
			expect(findings(result)).toEqual([]);
			if (result.kind !== "read")
				throw new Error("The localized case list did not read.");
			const doc = result.draft.doc;
			const [profile] = Object.keys(doc.appSettings.installationProfiles ?? {});
			expect(profile).toBeDefined();
			const module = projectWorkerModule(
				doc,
				"spa",
				doc.moduleOrder[1],
				profile as Uuid,
			);
			const column = module?.caseListConfig?.columns[0];
			if (column?.kind !== "image-map")
				throw new Error("Expected a case image map.");
			expect(column.mapping[0].assetId).toBe(
				fullCarrier ? testMediaAssetId("other-icon") : undefined,
			);
			const assets = manifestWithIconPaths(doc);
			const expanded = expandDoc(doc, { assets });
			const archive = compileCczParts(expanded, doc.appName, doc, {
				assets,
				installationProfileUuid: profile as Uuid,
				runtimeTarget: {
					server: "production",
					domain: "case-image-package-proof",
					appId: doc.appId,
				},
			});
			const spanishFile = testMediaAssetId("other-icon");
			expect(archive.installedMedia.has(spanishFile)).toBe(fullCarrier);
			expect(archive.installedMedia.has(testMediaAssetId("menu-icon"))).toBe(
				false,
			);
			expect(
				archive.tables.es.get("m1.case_short.case_name_1.enum.kReady"),
			).toBe(jrFileRef(assets.get(spanishFile)?.wirePath ?? ""));
		},
	);

	it("keeps an unmapped case image address and an unused former-language path", async () => {
		const removed = "jr://file/commcare/image/deleted.png";
		const former = "jr://file/commcare/image/former.png";
		const result = await readWithMedia(caseListApp(), (json) => {
			const details = json.modules[1].case_details as Record<
				string,
				Record<string, unknown>
			>;
			details.short.columns = [
				{
					model: "case",
					field: "name",
					format: "enum-image",
					header: { en: "Status" },
					enum: [
						{
							key: "Ready",
							value: { en: removed, es: OTHER_ICON, fr: former },
						},
					],
				},
			];
			json.modules[1].media_image = { en: OTHER_ICON, es: OTHER_ICON };
		});
		expect(findings(result)).toEqual([]);
		if (result.kind !== "read") throw new Error("The case list did not read.");
		const doc = result.draft.doc;
		expect(result.draft.facts.pendingMedia).toEqual([]);
		const [column] =
			doc.modules[doc.moduleOrder[1]].caseListConfig?.columns ?? [];
		if (column?.kind !== "image-map")
			throw new Error("Expected the case image map.");
		const file = workerCaseImageFile(doc, "eng")(column.mapping[0], "caseRows");
		expect(file).toEqual({
			reference: { address: removed },
			visible: undefined,
		});
		const assets = manifestFor(doc);
		const output = expandDoc(doc, { assets });
		expect(
			output.modules[1].case_details?.short?.columns[0].enum?.[0].value,
		).toEqual({
			en: removed,
			es: jrFileRef(assets.get(testMediaAssetId("other-icon"))?.wirePath ?? ""),
			fr: former,
		});
		const archive = compileCczParts(output, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "case-image-retained-address",
				appId: doc.appId,
			},
		});
		expect(archive.tables.en.get("m1.case_short.case_name_1.enum.kReady")).toBe(
			removed,
		);
	});

	it("writes the retained first line of a generated case image in the device archive", async () => {
		const key = "m1.case_short.case_name_1.enum.kReady";
		const address = "http://example.invalid/status.png";
		const raw = `${address}\rsource note`;
		const result = await readWithMedia(caseListApp(), (json) => {
			const details = json.modules[1].case_details as Record<
				string,
				Record<string, unknown>
			>;
			details.short.columns = [
				{
					model: "case",
					field: "name",
					format: "enum-image",
					header: { en: "Status" },
					enum: [{ key: "Ready", value: { en: MENU_ICON, es: OTHER_ICON } }],
				},
			];
			json.translations = { en: { [key]: raw } };
		});
		expect(findings(result)).toEqual([]);
		if (result.kind !== "read") throw Error("The case image did not read.");
		const { doc } = result.draft;
		const assets = manifestFor(doc);
		const emitted = expandDoc(doc, { assets });
		expect(emitted.translations?.en?.[key]).toBe(raw);
		const parts = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "locale-proof",
				appId: doc.appId,
			},
		});
		const table = localeFileText(
			parts.tables.en,
			parts.retainedMediaAddressLocales,
		);
		expect(readLocaleFileAsCore(table).get(key)).toBe(address);
		const [column] =
			doc.modules[doc.moduleOrder[1]].caseListConfig?.columns ?? [];
		if (column?.kind !== "image-map")
			throw Error("The case image map is missing.");
		expect(
			workerCaseImageFile(doc, "eng")(column.mapping[0], "caseRows").visible,
		).toEqual({ address });
	});

	it.each([
		"jr://media/site/menu.png",
		"jr://file/commcare/media/site/menu.png ",
	])(
		"uses the worker's resource lookup for a case image at %s",
		async (address) => {
			const path = "jr://file/commcare/media/site/menu.png";
			const key = "m1.case_short.case_name_1.enum.kReady";
			const result = await readWithMedia(
				caseListApp(),
				(json) => {
					const menu = json.modules[1];
					(menu.forms[0] as Record<string, unknown>).media_image = { en: path };
					const details = menu.case_details as Record<
						string,
						Record<string, unknown>
					>;
					details.short.columns = [
						{
							model: "case",
							field: "name",
							format: "enum-image",
							header: { en: "Status" },
							enum: [{ key: "Ready", value: { en: MENU_ICON, es: MENU_ICON } }],
						},
					];
					json.multimedia_map = {
						[path]: {
							media_type: "CommCareImage",
							multimedia_id: "installed-image",
						},
					};
					json.build_profiles = { spanish: { name: "Spanish", langs: ["es"] } };
					json.translations = {
						en: { [key]: address },
						es: { [key]: address },
					};
				},
				undefined,
				{ ...ASSETS, [path]: ASSETS[OTHER_ICON] },
			);
			expect(findings(result)).toEqual([]);
			if (result.kind !== "read")
				throw new Error("The case list did not read.");
			const doc = result.draft.doc;
			const [column] =
				doc.modules[doc.moduleOrder[1]].caseListConfig?.columns ?? [];
			if (column?.kind !== "image-map")
				throw new Error("Expected the case image map.");
			const [row] = column.mapping;
			const [profile] = Object.values(
				doc.appSettings.installationProfiles ?? {},
			);
			expect(
				workerCaseImageFile(
					doc,
					"eng",
					undefined,
					"android",
				)(row, "caseRows", column.uuid),
			).toEqual({
				reference: { address },
				visible: testMediaAssetId("other-icon"),
				sourcePath: path,
			});
			expect(
				workerCaseImageFile(
					doc,
					"spa",
					profile.uuid,
					"android",
				)(row, "caseRows", column.uuid).visible,
			).toBeUndefined();
			expect(
				workerCaseImageFile(
					doc,
					"eng",
					undefined,
					"web-apps",
				)(row, "caseRows", column.uuid).visible,
			).toBe(
				address.trim() === path ? testMediaAssetId("other-icon") : undefined,
			);
			const expanded = expandDoc(doc, {
				assets: manifestFor(doc),
				runtimeTarget: {
					server: "production",
					domain: "separate-destination",
					appId: doc.appId,
				},
			});
			expect(expanded.translations?.en[key]).toBe(address);
			expect(expanded.modules[1].forms[0].media_image?.en).toBe(path);
		},
	);

	it("keeps the same image rule's independent Results and Details files", async () => {
		const result = await readWithMedia(caseListApp(), (json) => {
			const menu = json.modules[1];
			menu.media_image = { en: OTHER_ICON, es: OTHER_ICON };
			const details = menu.case_details as Record<
				string,
				Record<string, unknown>
			>;
			for (const view of ["short", "long"])
				details[view].columns = [
					{
						model: "case",
						field: "name",
						format: "enum-image",
						header: { en: "Status" },
						enum: [{ key: "Ready", value: { en: MENU_ICON, es: MENU_ICON } }],
					},
				];
			json.translations = {
				en: {
					"m1.case_short.case_name_1.enum.kReady": OTHER_ICON,
					"m1.case_short.case_name_1.enum.kMissing": OTHER_ICON,
				},
				es: { "m1.case_long.case_name_1.enum.kReady": OTHER_ICON },
			};
		});
		expect(findings(result)).toEqual([]);
		if (result.kind !== "read")
			throw new Error("The localized case list did not read.");
		expect(result.draft.facts.unusedTranslationKeys).toContain(
			"/translations/en/m1.case_short.case_name_1.enum.kMissing",
		);
		const doc = result.draft.doc;
		const asset = testMediaAssetId("other-icon");
		const [column] =
			doc.modules[doc.moduleOrder[1]].caseListConfig?.columns ?? [];
		if (column?.kind !== "image-map")
			throw new Error("Expected the case image map.");
		const row = column.mapping[0];
		expect(row.imageOverrides).toEqual({
			caseRows: { en: asset },
			caseDetails: { es: asset },
		});
		const image = workerCaseImageFile(doc, "eng");
		expect(image(row, "caseRows").visible).toBe(asset);
		expect(image(row, "caseDetails").visible).toBe(
			testMediaAssetId("menu-icon"),
		);
		const assets = manifestFor(doc);
		const emitted = expandDoc(doc, { assets });
		const next = jrFileRef(assets.get(asset)?.wirePath ?? "");
		const firstKey = "m1.case_short.case_name_1.enum.kReady";
		const secondKey = "m1.case_long.case_name_1.enum.kReady";
		expect(emitted.translations?.en?.[firstKey]).toBe(next);
		expect(emitted.translations?.es?.[secondKey]).toBe(next);
		const { tables } = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "case-image-proof",
				appId: doc.appId,
			},
		});
		expect(tables.en.get(firstKey)).toBe(next);
		expect(tables.es.get(secondKey)).toBe(next);
	});

	it("keeps an HTTP icon when the ordinary icon activates the locale but has no file", async () => {
		const missing = "jr://file/commcare/image/original-unmapped.png";
		const address = "http://media.example.invalid/Clinic icon.png";
		const original = await readWithMedia(app(), (json) => {
			json.langs = ["en"];
			json.modules[0].media_image = { en: missing };
			json.translations = { en: { "modules.m0.icon": address } };
		});
		expect(findings(original)).toEqual([]);
		if (original.kind !== "read") throw new Error("The menu did not read.");
		expect(original.draft.facts.pendingMedia).not.toContainEqual(
			expect.objectContaining({ path: missing }),
		);
		const doc = original.draft.doc;
		const assets = manifestFor(doc);
		const emitted = expandDoc(doc, { assets });
		const key = "modules.m0.icon";
		expect(emitted.modules[0].media_image.en).toBe(missing);
		expect(emitted.translations?.en?.[key]).toBe(address);
		const { tables } = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			},
		});
		expect(tables.en.get(key)).toBe(address);
	});

	it("can clear only a saved audio address and restore the ordinary recording", async () => {
		const address = "HTTPS://media.example.invalid/visits.mp3";
		const outcome = await readWithMedia(app(), (json) => {
			json.modules[0].media_audio = { en: FORM_AUDIO, es: FORM_AUDIO };
			json.translations = { en: { "modules.m0.audio": address } };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const doc = outcome.draft.doc;
		const uuid = doc.moduleOrder[0];
		const language = effectiveAppLocalization(doc.localization).sourceLanguage;
		const icon = mutationCommitVerdict(
			doc,
			[{ kind: "setModuleMedia", uuid, language, icon: null }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!icon.ok) throw new Error(JSON.stringify(icon.findings));
		expect(
			icon.nextDoc.modules[uuid].mediaByLanguage?.[language]
				?.audioAddressOverride,
		).toBe(address);
		const clear = mutationCommitVerdict(
			icon.nextDoc,
			[{ kind: "setModuleMedia", uuid, language, audioLabel: null }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!clear.ok) throw new Error(JSON.stringify(clear.findings));
		expect(clear.nextDoc.modules[uuid].audioLabel).toBe(
			testMediaAssetId("form-audio"),
		);
		expect(
			clear.nextDoc.modules[uuid].mediaByLanguage?.[language]
				?.audioAddressOverride,
		).toBeUndefined();
	});

	it.each([
		["jr://unmapped/voice.mp3", "jr://unmapped/voice.mp3"],
		["./visit.mp3\rworker note", "./visit.mp3"],
		[
			"https://media.example.invalid/visit.mp3\rworker note",
			"https://media.example.invalid/visit.mp3",
		],
		[" \t", "\u00a0"],
	])(
		"keeps a saved audio override and reads its native locale value",
		async (raw, heard) => {
			const key = "modules.m0.audio";
			const read = await readWithMedia(app(), (source) => {
				source.modules[0].media_audio = { en: FORM_AUDIO, es: OTHER_AUDIO };
				source.translations = { en: { [key]: raw } };
			});
			expect(findings(read)).toEqual([]);
			if (read.kind !== "read")
				throw new Error("The recording address did not read.");
			const doc = read.draft.doc;
			const carrier = doc.modules[doc.moduleOrder[0]];
			const assets = manifestFor(doc);
			const emitted = expandDoc(doc, { assets });
			expect(emitted.translations?.en?.[key]).toBe(raw);
			const parts = compileCczParts(emitted, doc.appName, doc, {
				assets,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: doc.appId,
				},
			});
			const named = readLocaleFileAsCore(
				localeFileText(parts.tables.en, parts.retainedMediaAddressLocales),
			);
			expect(named.get(key)).toBe(heard);
			const localization = effectiveAppLocalization(doc.localization);
			expect(workerNavigationAudio(carrier, localization, "eng")).toEqual({
				audioAddress: heard,
			});
			const defaultFile = readLocaleFileAsCore(
				localeFileText(parts.tables.default, parts.retainedMediaAddressLocales),
			);
			expect(defaultFile.get(key)).toBe(
				heard === "\u00a0" ? parts.tables.es.get(key) : heard,
			);
		},
	);

	it.each([
		[" ", true],
		[" \r", true],
		[" \rworker note", false],
	] as const)(
		"uses the next nonblank icon in the default locale only for a value HQ reads as blank (%j)",
		async (raw, blank) => {
			const key = "modules.m0.icon";
			const result = await readWithMedia(app(), (source) => {
				source.langs = ["en", "es", "fr"];
				source.modules[0].media_image = { en: MENU_ICON, es: OTHER_ICON };
				source.translations = { en: { [key]: raw } };
			});
			expect(findings(result)).toEqual([]);
			if (result.kind !== "read") throw Error("The icon locale did not read.");
			const { doc } = result.draft;
			const menu = doc.modules[doc.moduleOrder[0]];
			const assets = manifestFor(doc);
			const emitted = expandDoc(doc, { assets });
			expect(emitted.translations?.en?.[key]).toBe(raw);
			const parts = compileCczParts(emitted, doc.appName, doc, {
				assets,
				runtimeTarget: {
					server: "production",
					domain: "locale-proof",
					appId: doc.appId,
				},
			});
			const read = (table: ReadonlyMap<string, string>) =>
				readLocaleFileAsCore(
					localeFileText(table, parts.retainedMediaAddressLocales),
				).get(key);
			// HQ writes a value Python reads as blank as one non-breaking space and
			// its default merge passes over it; any other value it keeps whole,
			// and Core reads nothing from a first line that holds only spaces.
			expect(read(parts.tables.default)).toBe(
				blank ? read(parts.tables.es) : undefined,
			);
			expect(
				previewNavigationMedia(doc, "fra", undefined, "android").projected(menu)
					.icon,
			).toBe(blank ? testMediaAssetId("other-icon") : undefined);
		},
	);

	it("accounts for a missing mounted icon by the effective locale address", async () => {
		const key = "modules.m0.icon";
		const address = "jr://file/commcare/image/missing.png\rsource note";
		const read = await readWithMedia(app(), (source) => {
			source.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
			source.translations = { en: { [key]: address } };
		});
		expect(findings(read)).toEqual([]);
		expect(translationEntries(read)).toContain(
			"translations-generated-menu-icon-without-mapping",
		);
	});

	it("accounts for media strings belonging to disabled list and registration buttons", async () => {
		const item = (fields: Record<string, unknown>) => ({
			...fields,
			media_image: { en: MENU_ICON },
			media_audio: { en: FORM_AUDIO },
		});
		const outcome = await readWithMedia(app(), (source) => {
			const menu = source.modules[0];
			menu.case_list = item({ show: false });
			menu.case_list_form = item({ form_id: "" });
			overriding(source, {
				"case_lists.m0.icon": OTHER_ICON,
				"case_lists.m0.audio": OTHER_AUDIO,
				"case_list_form.m0.icon": OTHER_ICON,
				"case_list_form.m0.audio": OTHER_AUDIO,
			});
		});
		expect(findings(outcome)).toEqual([]);
		expect(
			translationEntries(outcome).filter((entry) =>
				entry.startsWith("translations-generated-key-"),
			),
		).toEqual(Array(4).fill("translations-generated-key-with-no-effect"));
		if (outcome.kind !== "read")
			throw new Error("The inactive media did not read.");
		const { doc } = outcome.draft;
		const menu = doc.modules[doc.moduleOrder[0]];
		expect(menu.caseListMenuItem).toBeUndefined();
		expect(menu.caseListRegistrationForm).toBeUndefined();
	});

	it("retains a saved icon address whose locale ends before its source note", async () => {
		const key = "modules.m0.icon";
		const address = "http://media.example.invalid/menu.png";
		const raw = `${address}\rsource note`;
		const outcome = await readWithMedia(app(), (source) => {
			source.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
			overriding(source, { [key]: raw });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The icon address did not read.");
		const { doc } = outcome.draft;
		const menu = doc.modules[doc.moduleOrder[0]];
		const assets = manifestFor(doc);
		const emitted = expandDoc(doc, { assets });
		expect(emitted.translations?.en?.[key]).toBe(raw);
		const parts = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			},
		});
		const locale = localeFileText(
			parts.tables.en,
			parts.retainedMediaAddressLocales,
		);
		expect(readLocaleFileAsCore(locale).get(key)).toBe(address);
		expect(
			previewNavigationMedia(doc, "eng", undefined, "web-apps").iconAddressAt(
				menu,
			),
		).toBe(address);
		const invalid = produce(doc, (draft) => {
			const slots = draft.modules[menu.uuid].mediaByLanguage?.eng;
			if (!slots) throw new Error("The icon spelling was not retained.");
			slots.iconAddressOverride = `${address}\rmodules.m0=Other text`;
		});
		const verdict = mutationCommitVerdict(
			invalid,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toContainEqual(
			expect.objectContaining({ code: "APP_STRING_VALUE_UNREPRESENTABLE" }),
		);
	});

	it("keeps the spelling of an icon addressed through an unavailable Android mount", async () => {
		const key = "modules.m0.icon";
		const address = "JR://media/ordinary.png";
		const outcome = await readWithMedia(app(), (source) => {
			source.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
			overriding(source, { [key]: address });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The icon address did not read.");
		const { doc } = outcome.draft;
		const menu = doc.modules[doc.moduleOrder[0]];
		const preview = previewNavigationMedia(doc, "eng", undefined, "android");
		expect(preview.projected(menu).icon).toBeUndefined();
		expect(preview.iconAddressAt(menu)).toBeUndefined();
		expect(
			expandDoc(doc, { assets: manifestFor(doc) }).translations?.en?.[key],
		).toBe(address);
	});

	it.each([
		["trailing locale whitespace", `${MENU_ICON} `, `${FORM_AUDIO} `, true],
		[
			"filesystem segments",
			MENU_ICON.replace("/menu.png", "/sub/../menu.png"),
			FORM_AUDIO.replace("/visit.mp3", "/sub/../visit.mp3"),
			false,
		],
	] as const)(
		"resolves navigation media with %s through each platform's released file lookup",
		async (_label, icon, audio, webResolves) => {
			const outcome = await readWithMedia(app(), (source) => {
				source.modules[0].media_image = { en: MENU_ICON, es: MENU_ICON };
				source.modules[0].media_audio = { en: FORM_AUDIO, es: FORM_AUDIO };
				overriding(source, {
					"modules.m0.icon": icon,
					"modules.m0.audio": audio,
				});
			});
			expect(findings(outcome)).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error("The navigation addresses did not read.");
			const { doc } = outcome.draft;
			const menu = doc.modules[doc.moduleOrder[0]];
			for (const platform of ["web-apps", "android"] as const) {
				const preview = previewNavigationMedia(doc, "eng", undefined, platform);
				const available = platform === "android" || webResolves;
				expect(preview.projected(menu).icon).toBe(
					available ? testMediaAssetId("menu-icon") : undefined,
				);
				expect(preview.audioAt(menu).audioLabel).toBe(
					available ? testMediaAssetId("form-audio") : undefined,
				);
			}
		},
	);

	it("updates a module and form with only saved recording addresses", async () => {
		const url = "https://media.example.invalid/visit.mp3";
		const missing = "jr://file/commcare/audio/unmapped.mp3";
		const key = "modules.m0.audio";
		const formKey = "forms.m0f0.audio";
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0];
			menu.media_audio = { en: missing };
			(menu.forms[0] as Record<string, unknown>).media_audio = { en: missing };
			json.translations = { en: { [key]: url, [formKey]: url } };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The recording addresses did not read.");
		const doc = outcome.draft.doc;
		const uuid = doc.moduleOrder[0];
		const form = doc.formOrder[uuid][0];
		expect(doc.modules[uuid].mediaByLanguage?.eng?.audioAddressOverride).toBe(
			url,
		);
		expect(doc.forms[form].mediaByLanguage?.eng?.audioAddressOverride).toBe(
			url,
		);
		const clear = mutationCommitVerdict(
			doc,
			[
				{
					kind: "setModuleMedia",
					uuid,
					language: effectiveAppLocalization(doc.localization).sourceLanguage,
					audioLabel: null,
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!clear.ok) throw new Error(JSON.stringify(clear.findings));
		const assets = manifestFor(clear.nextDoc);
		const output = expandDoc(clear.nextDoc, { assets });
		expect(output.modules[0].media_audio.en).toBe(missing);
		expect(output.translations?.en?.[formKey]).toBe(url);
		const { tables } = compileCczParts(
			output,
			clear.nextDoc.appName,
			clear.nextDoc,
			{
				assets,
				runtimeTarget: {
					server: "production",
					domain: "media-proof",
					appId: clear.nextDoc.appId,
				},
			},
		);
		expect(tables.en.get(key)).toBe(missing);
		expect(tables.en.get(formKey)).toBe(url);
	});

	it("keeps a playable recording in one language beside a missing file and an override in another", async () => {
		const recording = "jr://file/commcare/audio/unmapped.mp3";
		const silent = "https://media.example.invalid/unavailable.mp3";
		const outcome = await readWithMedia(app(), (json) => {
			json.modules[0].media_audio = { en: FORM_AUDIO, es: recording };
			json.translations = { es: { "modules.m0.audio": silent } };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		expect(outcome.draft.facts.pendingMedia).toContainEqual(
			expect.objectContaining({ path: recording, mediaKind: "audio" }),
		);
		expect(outcome.claims.handOffs.map((ref) => ref.subject)).not.toContain(
			silent,
		);
		const doc = outcome.draft.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		const localization = effectiveAppLocalization(doc.localization);
		expect(
			navigationFilesInLanguage(menu, "eng", localization).audioLabel,
		).toBe(testMediaAssetId("form-audio"));
		expect(
			navigationFilesInLanguage(menu, "spa", localization).audioAddress,
		).toBe(silent);
	});

	it("uses translated audio before an unavailable ordinary recording in that language", async () => {
		const missing = "jr://file/commcare/audio/unmapped.mp3";
		const remote = "https://media.example.invalid/english.mp3";
		const key = "modules.m0.audio";
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0];
			menu.media_audio = { en: FORM_AUDIO, es: missing };
			(menu.forms[0] as Record<string, unknown>).media_audio = {
				es: OTHER_AUDIO,
			};
			json.translations = { en: { [key]: remote }, es: { [key]: OTHER_AUDIO } };
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const doc = outcome.draft.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		const spanish = testMediaAssetId("other-audio");
		const languages = effectiveAppLocalization(doc.localization);
		expect(navigationFilesInLanguage(menu, "spa", languages)).toMatchObject({
			audioLabel: spanish,
		});
		expect(
			navigationFilesInLanguage(menu, "spa", languages).audioAddress,
		).toBeUndefined();
		const assets = new Map(manifestFor(doc));
		const recording = assets.get(spanish);
		if (!recording)
			throw new Error("Expected the translated asset to be packaged.");
		const audioPath = jrFileRef(recording.wirePath);
		const emitted = expandDoc(doc, { assets });
		expect(emitted.modules[0].media_audio.es).toBe(missing);
		expect(emitted.translations?.es?.[key]).toBe(audioPath);
		const { tables } = compileCczParts(emitted, doc.appName, doc, {
			assets,
			runtimeTarget: {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			},
		});
		expect(tables.default.get(key)).toBe(remote);
		expect(tables.es.get(key)).toBe(audioPath);
	});

	it("keeps the generated address while the media plan accounts for its missing ordinary form file", async () => {
		const path = "jr://file/commcare/image/unmapped.png";
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0];
			menu.media_image = { en: MENU_ICON };
			(menu.forms[0] as Record<string, unknown>).media_image = { en: path };
			overriding(json, { "modules.m0.icon": path });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		expect(outcome.draft.facts.pendingMedia).toContainEqual(
			expect.objectContaining({
				path,
				pointer: "/modules/0/forms/0/media_image",
				resolution: "no-entry",
			}),
		);
		const doc = outcome.draft.doc;
		expect(
			doc.modules[doc.moduleOrder[0]].mediaByLanguage?.eng?.iconAddressOverride,
		).toBe(path);
	});

	it("keeps a resolved override activated by its unmapped ordinary menu icon", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			const menu = json.modules[0];
			menu.media_image = {
				en: "jr://file/commcare/image/no-ordinary-file.png",
			};
			(menu.forms[0] as Record<string, unknown>).media_image = {
				en: OTHER_ICON,
			};
			overriding(json, { "modules.m0.icon": OTHER_ICON });
		});
		expect(findings(outcome)).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The menu did not read.");
		const doc = outcome.draft.doc;
		const module = doc.modules[doc.moduleOrder[0]];
		expect(module.mediaByLanguage?.eng).toMatchObject({
			ordinaryIconAddress: "jr://file/commcare/image/no-ordinary-file.png",
			iconOverride: testMediaAssetId("other-icon"),
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(previewNavigationMedia(doc, "eng").projected(module).icon).toBe(
			testMediaAssetId("other-icon"),
		);
	});

	it("holds an override of media no language shows as inert: no screen reads the key", async () => {
		const outcome = await readWithMedia(app(), (json) => {
			overriding(json, {
				"modules.m0.icon": OTHER_ICON,
				"forms.m0f0.audio": FORM_AUDIO,
				"m0.case_short.case_photo_1.alt_text.kyes": "A photo",
			});
		});
		expect(findings(outcome)).toEqual([]);
		/* One record a key, each at `translations`, where the key its claim names sits. */
		expect(
			translationEntries(outcome).filter(
				(entry) => entry === "translations-generated-key-with-no-effect",
			),
		).toHaveLength(3);
	});
});

it("keeps the exact installation paths of one asset and previews the worker's missing file", async () => {
	const key = "modules.m0.icon";
	const reading = await readWithMedia(app(), (json) => {
		json.modules[0].media_image = { en: MENU_ICON };
		const form = json.modules[0].forms[0] as Record<string, unknown>;
		form.media_image = { es: MENU_ICON_ALIAS };
		json.translations = { en: { [key]: MENU_ICON_ALIAS } };
		json.build_profiles = {
			english: { name: "English", langs: ["en"] },
			both: { name: "Both", langs: ["en", "es"] },
		};
	});
	if (reading.kind !== "read")
		throw new Error(JSON.stringify(reading.findings));
	expect(reading.defects).toEqual([]);
	const doc = reading.draft.doc;
	const menu = doc.modules[doc.moduleOrder[0]];
	const profiles = Object.values(doc.appSettings.installationProfiles ?? {});
	const english = profiles.find(({ name }) => name === "English");
	const both = profiles.find(({ name }) => name === "Both");
	if (!english || !both) throw Error("Expected both installation profiles.");
	const asset = testMediaAssetId("menu-icon");
	expect(
		doc.appSettings.retainedMediaPlacements?.map(
			({ sourcePath }) => sourcePath,
		),
	).toEqual([MENU_ICON, MENU_ICON_ALIAS, MENU_ICON_ALIAS]);
	const wire = manifestFor(doc);
	const published = expandDoc(doc, { assets: wire });
	expect(published.modules[0].media_image.en).toBe(MENU_ICON);
	expect(published.modules[0].forms[0].media_image.es).toBe(MENU_ICON_ALIAS);
	expect(published.translations?.en?.[key]).toBe(MENU_ICON_ALIAS);
	const upload = bulkUploadAssets(doc, wire, published);
	const [batch] = [...mediaUploadBatches(upload)];
	expect(
		[...upload.values()].map(({ wirePath }) => jrFileRef(wirePath)).sort(),
	).toEqual([MENU_ICON, MENU_ICON_ALIAS].sort());
	expect(
		[...batch.values()].map(({ wirePath }) => jrFileRef(wirePath)).sort(),
	).toEqual([MENU_ICON, MENU_ICON_ALIAS].sort());
	for (const profile of [english, both]) {
		const selected = profile.uuid === both.uuid;
		const archive = compileCczParts(published, doc.appName, doc, {
			assets: wire,
			installationProfileUuid: profile.uuid,
			runtimeTarget: {
				server: "production",
				domain: "media-proof",
				appId: doc.appId,
			},
		});
		expect(archive.tables.en.get(key)).toBe(MENU_ICON_ALIAS);
		const files = new Set(
			archive.mediaEntries.map(({ path }) => jrFileRef(path)),
		);
		expect(files.has(MENU_ICON)).toBe(true);
		expect(files.has(MENU_ICON_ALIAS)).toBe(selected);
		expect(files.size).toBe(selected ? 2 : 1);
		expect(
			previewNavigationMedia(doc, "eng", profile.uuid).projected(menu).icon,
		).toBe(selected ? asset : undefined);
	}
});
