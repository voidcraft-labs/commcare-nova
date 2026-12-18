/**
 * The detectors over a document (`platformUses.ts`).
 *
 * Contract: every use of a platform feature is found with the owner the
 * platform rule locates it at and the site an editor points to, a document
 * without the feature yields none, a server search condition is walked only
 * where a device works the value out, uses come in document order, and
 * `contentRunsOn` reduces the uses to the platforms the content allows,
 * which `buildDoc`, the declaration planner and publish all read.
 *
 * A detector that reads the wrong slot, misses an owner kind, walks a value
 * HQ's server evaluates (or skips one a device does), or a reduction that
 * declares the wrong platform each fails one case here.
 */

import { describe, expect, it } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	type FormSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	advancedSearchInputDef,
	contentRunsOn,
	type FormOtherwise,
	makeTranslationUnitId,
	NO_SEARCH_SCREEN_TITLE,
	PLATFORM_FEATURE_IDS,
	PLATFORMS,
	type PlatformFeatureId,
	platformFeatureUses,
	proseText,
	targetConditionUses,
	tileCell,
	translationSourceFingerprint,
	unavailablePlatform,
} from "@/lib/domain";
import {
	eq,
	gt,
	ifExpr,
	input,
	literal,
	now,
	prop,
	sessionContext,
	term,
	today,
	walkExpressionNodes,
} from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import {
	FIXTURE_INPUT,
	FIXTURE_MODULE,
	PLATFORM_FEATURE_FIXTURES,
	plantedUse,
} from "./platformFeatureFixtures";

const only = (feature: PlatformFeatureId) => ({
	features: new Set([feature]),
});

describe("each feature's detector", () => {
	for (const feature of PLATFORM_FEATURE_IDS) {
		const fixture = PLATFORM_FEATURE_FIXTURES[feature];
		it(`finds ${feature} exactly where the document holds it`, () => {
			const doc = fixture.with();
			expect(platformFeatureUses(doc, only(feature))).toEqual([
				plantedUse(fixture, doc),
			]);
			expect(platformFeatureUses(fixture.without(), only(feature))).toEqual([]);
		});
	}
});

describe("a case property read only by a question's wording", () => {
	const fieldUuid = testUuid("wording-field");
	const wording = {
		parts: [{ kind: "case-ref" as const, caseType: "patient", property: "Ა" }],
	};

	it.each(["source", "translation", "stale translation"] as const)(
		"limits the available platforms for a live read in the %s",
		(source) => {
			const label = source === "source" ? wording : proseText("Region");
			const base = buildDoc({
				caseTypes: [
					{ name: "patient", properties: [{ name: "Ა", label: "Region" }] },
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						forms: [
							{
								name: "Visit",
								type: "followup",
								fields: [f({ kind: "text", uuid: fieldUuid, id: "q", label })],
							},
						],
					},
				],
			});
			const current = source !== "stale translation";
			const doc = editDoc(base, (doc) => {
				if (source === "source") return;
				const unit = makeTranslationUnitId("field", fieldUuid, "label");
				doc.localization = {
					sourceLanguage: "eng",
					defaultLanguage: "eng",
					languageOrder: ["eng", "spa"],
					wireCodes: { eng: "en", spa: "es" },
					translations: {
						spa: {
							[unit]: {
								value: wording,
								valueMode: "independent-values",
								sourceFingerprint: translationSourceFingerprint(
									"prose",
									current ? label : proseText("Previous label"),
								),
								origin: "human",
								review: "reviewed",
								translatedFrom: "eng",
							},
						},
					},
				};
			});
			expect(contentRunsOn(doc)).toEqual(current ? ["web-apps"] : PLATFORMS);
			const uses = platformFeatureUses(doc, only("web-case-property-read"));
			expect(uses).toHaveLength(current ? 1 : 0);
			if (current)
				expect(uses[0]).toMatchObject({
					owner: { kind: "field", fieldUuid },
					site: { kind: "expression", ref: { uuid: fieldUuid, slot: "label" } },
				});
		},
	);
});

describe("a map location in a Results tile", () => {
	// HQ writes an address with a zero template width: Web Apps hides it in a
	// custom tile and Android draws its stored value at its cell, the same
	// difference as a raw field.
	it("is a raw tile field read differently on Android", () => {
		const fixture = PLATFORM_FEATURE_FIXTURES["case-map-location"].with();
		const doc = editDoc(fixture, (doc) => {
			const config = doc.modules[FIXTURE_MODULE]?.caseListConfig;
			if (config === undefined) throw new Error("The fixture has no list.");
			config.tile = {};
			config.columns = config.columns.map((column, index) => ({
				...column,
				tile: tileCell(0, index, 4, 1),
			}));
		});
		expect(platformFeatureUses(doc, only("raw-custom-tile-field"))).toEqual([
			expect.objectContaining({
				feature: "raw-custom-tile-field",
				site: { kind: "slot", slot: "caseListConfig.columns[1].kind" },
			}),
		]);
	});
});

describe("a search title in another language", () => {
	// A search with no title in its source language shows a title in a language that holds a
	// current text of its own, which Android leaves out like any other; a translation of an
	// older title shows the source's, which is none.
	function untitled(fingerprintOf: string) {
		const doc = PLATFORM_FEATURE_FIXTURES["search-screen-text"].without();
		const unit = makeTranslationUnitId(
			"module",
			FIXTURE_MODULE,
			"search-title",
		);
		return editDoc(doc, (draft) => {
			const mod = draft.modules[FIXTURE_MODULE];
			if (mod === undefined) throw new Error("The fixture holds a menu.");
			mod.caseSearchConfig = { searchScreenTitle: NO_SEARCH_SCREEN_TITLE };
			draft.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "spa"],
				wireCodes: { eng: "en", spa: "es" },
				translations: {
					spa: {
						[unit]: {
							value: "Buscar",
							sourceFingerprint: translationSourceFingerprint(
								"text",
								fingerprintOf,
							),
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});
	}

	it("is a use where that language's text is current, and none where it is stale", () => {
		expect(
			platformFeatureUses(untitled(""), only("search-screen-text")),
		).toHaveLength(1);
		expect(
			platformFeatureUses(
				untitled("Find a patient"),
				only("search-screen-text"),
			),
		).toEqual([]);
	});
});

describe("the search workflow and the case list menu entry", () => {
	it("finds a case list menu entry beside the menu's forms", () => {
		const fixture = PLATFORM_FEATURE_FIXTURES["case-list-menu-item"].without();
		const doc = editDoc(fixture, (doc) => {
			const module = doc.modules[FIXTURE_MODULE];
			if (module === undefined) throw new Error("The fixture has no module.");
			module.caseListMenuItem = {};
		});
		expect(doc.formOrder[FIXTURE_MODULE]?.length).toBeGreaterThan(0);
		expect(platformFeatureUses(doc, only("case-list-menu-item"))).toEqual([
			{
				feature: "case-list-menu-item",
				owner: { kind: "module", moduleUuid: FIXTURE_MODULE },
				site: { kind: "slot", slot: "caseListMenuItem" },
			},
		]);
	});

	it("names one feature for a menu whose forms read the search, never search, search first or results first", () => {
		let doc = PLATFORM_FEATURE_FIXTURES["forms-read-search"].with();
		for (const workflow of [undefined, "skipToResults"] as const) {
			doc = editDoc(doc, (doc) => {
				const module = doc.modules[FIXTURE_MODULE];
				if (module === undefined) throw new Error("The fixture has no module.");
				module.caseSearchConfig = {
					formsReadSearch: true,
					...(workflow !== undefined && { workflow }),
				};
			});
			const features = platformFeatureUses(doc)
				.filter((use) => use.owner.kind === "module")
				.map((use) => use.feature);
			expect(features).toContain("forms-read-search");
			expect(features).not.toContain("search");
			expect(features).not.toContain("search-first");
			expect(features).not.toContain("skip-to-results");
		}
	});

	it("reads list first, search first and results first from the authored workflow alone", () => {
		let doc = PLATFORM_FEATURE_FIXTURES["skip-to-results"].without();
		if (doc.modules[FIXTURE_MODULE] === undefined)
			throw new Error("The fixture has no module.");
		// A filter and no visible field: results first only when authored.
		expect(platformFeatureUses(doc, only("skip-to-results"))).toEqual([]);
		expect(
			platformFeatureUses(doc, only("search-first")).map((use) => use.feature),
		).toEqual(["search-first"]);
		doc = editDoc(doc, (doc) => {
			doc.modules[FIXTURE_MODULE].caseSearchConfig = { workflow: "listFirst" };
		});
		expect(
			platformFeatureUses(doc, {
				features: new Set(["list-first", "search-first", "search"]),
			}).map((use) => use.feature),
		).toEqual(["list-first", "search"]);
	});
});

/** The node a use's path names inside its slot's stored expression, by the
 * walk that names every node's path. */
function nodeAt(expression: Expression, path: readonly (string | number)[]) {
	let found: Expression | undefined;
	walkExpressionNodes(expression, (node, at) => {
		if (JSON.stringify(at) === JSON.stringify(path)) found = node;
	});
	return found;
}

describe("a server search condition", () => {
	const conditionDoc = (predicate: Expression) => {
		return editDoc(PLATFORM_FEATURE_FIXTURES.search.with(), (doc) => {
			const module = doc.modules[FIXTURE_MODULE];
			if (module?.caseListConfig === undefined)
				throw new Error("The search fixture has no case list.");
			module.caseListConfig.searchInputs = [
				advancedSearchInputDef(
					FIXTURE_INPUT,
					"dob",
					"Date of birth",
					"text",
					predicate,
				),
			];
		});
	};

	it("walks a value the device works out before the search runs", () => {
		const predicate = gt(
			prop("patient", "dob"),
			ifExpr(eq(term(input(FIXTURE_INPUT)), literal("recent")), now(), today()),
		);
		const uses = platformFeatureUses(conditionDoc(predicate), only("now"));
		expect(uses).toHaveLength(1);
		const site = uses[0]?.site;
		if (site?.kind !== "expression")
			throw new Error("Expected an expression use.");
		expect(site.ref).toEqual({
			entity: "module",
			uuid: FIXTURE_MODULE,
			slot: "search_input_predicate",
			member: { searchInputUuid: FIXTURE_INPUT },
		});
		expect(nodeAt(predicate, site.path)).toEqual({ kind: "now" });
		expect(uses[0]?.owner).toEqual({
			kind: "search-input",
			moduleUuid: FIXTURE_MODULE,
			inputUuid: FIXTURE_INPUT,
		});
	});

	it("finds the clock drift and the window width a device works out for the search", () => {
		const predicate = gt(
			prop("patient", "dob"),
			ifExpr(
				eq(term(input(FIXTURE_INPUT)), literal("recent")),
				term(sessionContext("drift")),
				term(sessionContext("window_width")),
			),
		);
		const doc = conditionDoc(predicate);
		for (const [feature, field] of [
			["clock-drift", "drift"],
			["window-width", "window_width"],
		] as const) {
			const uses = platformFeatureUses(doc, only(feature));
			expect(uses).toHaveLength(1);
			const site = uses[0]?.site;
			if (site?.kind !== "expression")
				throw new Error("Expected an expression use.");
			expect(nodeAt(predicate, site.path)).toEqual(term(sessionContext(field)));
		}
	});

	it("leaves a value HQ's server evaluates", () => {
		const predicate = gt(prop("patient", "dob"), now());
		expect(platformFeatureUses(conditionDoc(predicate), only("now"))).toEqual(
			[],
		);
	});
});

describe("after submit", () => {
	const MODULE = testUuid("after-submit-module");
	const FORM = testUuid("after-submit-form");
	const owner = { kind: "form", moduleUuid: MODULE, formUuid: FORM } as const;
	const features = new Set<PlatformFeatureId>([
		"after-submit-home",
		"after-submit-several-destinations",
	]);

	/** A survey whose one form holds `formLinks`, with `otherwise` set on
	 *  the built form where given. */
	function afterSubmitDoc(
		formLinks: NonNullable<FormSpec["formLinks"]> | undefined,
		otherwise?: FormOtherwise,
	) {
		return buildDoc(
			{
				appName: "After submit",
				modules: [
					{
						uuid: MODULE,
						name: "Visits",
						forms: [
							{
								uuid: FORM,
								name: "Visit",
								type: "survey",
								...(formLinks === undefined ? {} : { formLinks }),
								fields: [
									f({ kind: "text", id: "answer", label: proseText("Answer") }),
								],
							},
						],
					},
				],
			},
			(doc) => {
				const form = doc.forms[FORM];
				if (form !== undefined && otherwise !== undefined)
					form.otherwise = otherwise;
			},
		);
	}
	const conditional = {
		condition: "#form/answer = 'again'",
		target: { type: "this-form" },
	} as const;
	const everyTime = { target: { type: "this-form" } } as const;

	it("reads the app home on postSubmit for a form without destinations", () => {
		expect(
			platformFeatureUses(afterSubmitDoc(undefined), { features }),
		).toEqual([
			{
				feature: "after-submit-home",
				owner,
				site: { kind: "slot", slot: "postSubmit" },
			},
		]);
	});

	it("reads the app home on the otherwise when a destination may not run and no otherwise is set", () => {
		expect(
			platformFeatureUses(afterSubmitDoc([conditional]), { features }),
		).toEqual([
			{
				feature: "after-submit-home",
				owner,
				site: { kind: "slot", slot: "otherwise" },
			},
		]);
	});

	it("finds no app home when the otherwise is a built-in destination or every destination runs", () => {
		expect(
			platformFeatureUses(
				afterSubmitDoc([conditional], {
					kind: "destination",
					destination: "firstMenu",
				}),
				{ features },
			),
		).toEqual([]);
		expect(
			platformFeatureUses(afterSubmitDoc([everyTime]), { features }),
		).toEqual([]);
	});

	it("finds several destinations on formLinks from two destinations, beside the app home", () => {
		expect(
			platformFeatureUses(afterSubmitDoc([conditional, conditional]), {
				features,
			}),
		).toEqual([
			{
				feature: "after-submit-home",
				owner,
				site: { kind: "slot", slot: "otherwise" },
			},
			{
				feature: "after-submit-several-destinations",
				owner,
				site: { kind: "slot", slot: "formLinks" },
			},
		]);
		expect(
			platformFeatureUses(afterSubmitDoc([everyTime, everyTime, everyTime]), {
				features,
			}),
		).toEqual([
			{
				feature: "after-submit-several-destinations",
				owner,
				site: { kind: "slot", slot: "formLinks" },
			},
		]);
	});
});

describe("document order", () => {
	it("gives the app's uses, then each form's, then its fields depth first, each owner's in table order", () => {
		const doc = buildDoc(
			{
				appName: "Order",
				modules: [
					{
						name: "Survey",
						forms: [
							{
								name: "Intake",
								type: "survey",
								fields: [
									f({
										kind: "section",
										id: "page",
										label: proseText("Page"),
										children: [
											f({
												kind: "barcode",
												id: "code",
												label: proseText("Code"),
											}),
										],
									}),
									f({
										kind: "geopoint",
										id: "where",
										label: proseText("Where"),
									}),
								],
							},
						],
					},
				],
			},
			(built) => {
				built.logo = testMediaAssetId("platform-order-logo");
			},
		);
		expect(
			platformFeatureUses(doc, {
				features: new Set<PlatformFeatureId>([
					"location-question",
					"barcode-question",
					"question-pages",
					"after-submit-home",
					"app-logo",
				]),
			}).map((use) => use.feature),
		).toEqual([
			"app-logo",
			"after-submit-home",
			"question-pages",
			"barcode-question",
			"location-question",
		]);
	});
});

describe("text shown as typed", () => {
	it("finds a help text's plainHelp at the field and a form's plainText at the form", () => {
		const doc = buildDoc({
			appName: "Text",
			modules: [
				{
					name: "Survey",
					forms: [
						{
							name: "Intake",
							type: "survey",
							fields: [
								f({
									kind: "text",
									id: "answer",
									label: proseText("Answer"),
									help: proseText("Ask *gently*"),
									plainHelp: true,
								}),
								f({
									kind: "text",
									id: "other",
									label: proseText("Other"),
									help: proseText("Ask *gently*"),
								}),
							],
						},
					],
				},
			],
		});
		const features = new Set<PlatformFeatureId>(["plain-text"]);
		const sites = (document: typeof doc) =>
			platformFeatureUses(document, { features }).map((use) => [
				use.owner.kind,
				use.site.kind === "slot" ? use.site.slot : undefined,
			]);
		expect(sites(doc)).toEqual([["field", "plainHelp"]]);

		const formUuid = doc.formOrder[doc.moduleOrder[0] ?? ""]?.[0];
		if (formUuid === undefined) throw new Error("The fixture has no form.");
		const switchedOff = editDoc(doc, (draft) => {
			draft.forms[formUuid].plainText = true;
		});
		expect(sites(switchedOff)).toEqual([
			["form", "plainText"],
			["field", "plainHelp"],
		]);
	});
});

describe("inline choices", () => {
	it("gives each choice its own uses after the field's, plain text before media", () => {
		const doc = buildDoc({
			appName: "Choices",
			modules: [
				{
					name: "Survey",
					forms: [
						{
							name: "Intake",
							type: "survey",
							fields: [
								f({
									kind: "single_select",
									id: "answer",
									label: proseText("Answer"),
									plainLabel: true,
									options: [
										{
											value: "a",
											label: "A",
											uuid: "platform-choice-a",
											plainLabel: true,
											media: {
												image: testMediaAssetId("platform-choice-image"),
											},
										},
										{ value: "b", label: "B", uuid: "platform-choice-b" },
										{
											value: "c",
											label: "C",
											uuid: "platform-choice-c",
											plainLabel: true,
										},
									],
								}),
							],
						},
					],
				},
			],
		});
		const uses = platformFeatureUses(doc, {
			features: new Set<PlatformFeatureId>(["plain-text", "choice-media"]),
		});
		expect(
			uses.map((use) => [
				use.feature,
				use.owner.kind,
				use.owner.kind === "option" ? use.owner.optionUuid : undefined,
				use.site.kind === "slot" ? use.site.slot : undefined,
			]),
		).toEqual([
			["plain-text", "field", undefined, "plainLabel"],
			["plain-text", "option", testUuid("platform-choice-a"), "plainLabel"],
			["choice-media", "option", testUuid("platform-choice-a"), "media"],
			["plain-text", "option", testUuid("platform-choice-c"), "plainLabel"],
		]);
	});
});

describe("contentRunsOn", () => {
	const refusable = PLATFORM_FEATURE_IDS.filter(
		(id) => unavailablePlatform(id, PLATFORMS) !== undefined,
	);

	it("gives each refusable feature's document the platform that runs it", () => {
		for (const feature of refusable) {
			const blocked = unavailablePlatform(feature, PLATFORMS);
			expect([
				feature,
				contentRunsOn(PLATFORM_FEATURE_FIXTURES[feature].with()),
			]).toEqual([
				feature,
				PLATFORMS.filter((platform) => platform !== blocked),
			]);
		}
	});

	it("gives a date-and-time question Android, several cases Web Apps, and both together neither", () => {
		expect(
			contentRunsOn(PLATFORM_FEATURE_FIXTURES["datetime-question"].with()),
		).toEqual(["android"]);
		expect(
			contentRunsOn(PLATFORM_FEATURE_FIXTURES["several-cases"].with()),
		).toEqual(["web-apps"]);
		expect(
			contentRunsOn(PLATFORM_FEATURE_FIXTURES["connect-app"].with()),
		).toEqual(["android"]);
		const several = PLATFORM_FEATURE_FIXTURES["several-cases"].with();
		const form = several.formOrder[FIXTURE_MODULE]?.[0];
		if (form === undefined) throw new Error("No form.");
		const question = several.fieldOrder[form]?.[0];
		const field = question === undefined ? undefined : several.fields[question];
		if (field === undefined) throw new Error("No question.");
		const both = editDoc(several, (doc) => {
			doc.fields[field.uuid] = { ...field, kind: "datetime" } as typeof field;
		});
		expect(contentRunsOn(both)).toEqual([]);
	});

	it("gives a document of none of them both", () => {
		expect(contentRunsOn(PLATFORM_FEATURE_FIXTURES.search.with())).toEqual([
			"web-apps",
			"android",
		]);
	});
});

describe("targetConditionUses", () => {
	const addressDoc = (runsOnlyOn?: "web-apps" | "android", lookup = true) =>
		buildDoc({
			appSettings: {
				...buildDoc().appSettings,
				runsOnlyOn,
			},
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({ kind: "text", id: "note", label: "Note" }),
								f({
									kind: "secret",
									id: "home",
									label: "Home",
									...(lookup && { addressLookup: true }),
								}),
							],
						},
					],
				},
			],
		});

	it("meets the address condition wherever the app runs in Web Apps, at the question that searches", () => {
		for (const runsOnlyOn of [undefined, "web-apps"] as const) {
			const [met, ...rest] = targetConditionUses(addressDoc(runsOnlyOn));
			expect(rest).toEqual([]);
			expect(met?.feature).toBe("address-lookup");
			expect(met?.condition).toMatchObject({
				platform: "web-apps",
				capability: "address-search",
				planFeature: "geocoder",
			});
			expect(met?.uses.map((use) => [use.owner.kind, use.site])).toEqual([
				["field", { kind: "slot", slot: "addressLookup" }],
			]);
		}
	});

	it("meets nothing for Android alone, which reads the question as typed text, or with no address search", () => {
		expect(targetConditionUses(addressDoc("android"))).toEqual([]);
		expect(targetConditionUses(addressDoc(undefined, false))).toEqual([]);
	});
});
