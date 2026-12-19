import { freeze, produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { casePropertyRenameImpact } from "@/lib/doc/casePropertyRenameImpact";
import { reviewCasePropertyRenames } from "@/lib/doc/casePropertyRenameReview";
import {
	CasePropertyRenamePlanError,
	invertCasePropertyRenameMutation,
	planCasePropertyRenames,
	type RenameCasePropertiesMutation,
} from "@/lib/doc/casePropertyRenames";
import {
	describeCommitFindings,
	mutationCommitVerdict,
} from "@/lib/doc/commitVerdicts";
import {
	CasePropertySemanticProvenanceRequiredError,
	diffDocsToMutations,
} from "@/lib/doc/diffDocsToMutations";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { planFieldRemoval } from "@/lib/doc/fieldRemovalMutations";
import {
	addLanguageMutation,
	heldLanguageWireCodes,
} from "@/lib/doc/languageMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type AdmittedMutationBatch,
	admitMutationBatch,
} from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import { mutationTargetsInvalid } from "@/lib/doc/mutationTargetAdmission";
import { referencingSlotsOf } from "@/lib/doc/referenceIndex";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	Mutation,
} from "@/lib/doc/types";
import {
	casePropertyOptionTranslationUnitId,
	casePropertyTargetKey,
	collectTranslationUnits,
	emptyCaseListConfig,
	fieldCaseWriteViews,
	plainColumn,
	resolveTranslationUnitValue,
	type SelectOptionsSource,
	simpleSearchInputDef,
	snapshotTranslationUnits,
	tileCell,
} from "@/lib/domain";
import {
	ancestorPath,
	concat,
	count,
	eq,
	formField,
	gt,
	literal,
	term,
} from "@/lib/domain/expression/builders";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import { assertAdmittedDoc } from "./admittedDoc";

const MODULE = testUuid("10000000-0000-4000-8000-000000000000");
const FORM = testUuid("20000000-0000-4000-8000-000000000000");
const FIELD_A = testUuid("30000000-0000-4000-8000-000000000001");
const FIELD_B = testUuid("30000000-0000-4000-8000-000000000002");
const FIELD_NEW = testUuid("30000000-0000-4000-8000-000000000003");
const OPERATION = testUuid("40000000-0000-4000-8000-000000000000");
const OWN = testUuid("40000000-0000-4000-8000-000000000001");

function fixture(): BlueprintDoc {
	const shape: BlueprintDocShape = {
		appId: "app",
		appName: "App",
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes: [
			{
				name: "patient",
				properties: ["a", "b", "c"].map((name) => ({
					name,
					label: proseText(name.toUpperCase()),
					data_type: "text" as const,
				})),
			},
		],
		modules: {
			[MODULE]: {
				uuid: MODULE,
				id: "patients",
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...emptyCaseListConfig(),
					columns: [
						plainColumn(testUuid("rename-name-column"), "case_name", "Name"),
					],
					listColumnOrder: [testUuid("rename-name-column")],
					detailColumnOrder: [testUuid("rename-name-column")],
				},
			},
		},
		forms: {
			[FORM]: {
				uuid: FORM,
				id: "edit_patient",
				name: "Edit patient",
				type: "followup",
				caseOperations: [
					{
						uuid: OWN,
						id: "patient",
						action: "own",
						writes: [
							{ property: "a", value: term(formField(FIELD_A)) },
							{ property: "b", value: term(formField(FIELD_B)) },
						],
					},
					{
						uuid: OPERATION,
						id: "update_patient",
						action: "update",
						caseType: "patient",
						target: {
							kind: "expression",
							expr: term(literal("other-patient")),
						},
						writes: [{ property: "a", value: term(literal("value")) }],
					},
				],
			},
		},
		fields: {
			[FIELD_A]: {
				uuid: FIELD_A,
				id: "question_a",
				kind: "text",
				label: proseText("A"),
			},
			[FIELD_B]: {
				uuid: FIELD_B,
				id: "question_b",
				kind: "text",
				label: proseText("B"),
			},
		},
		moduleOrder: [MODULE],
		formOrder: { [MODULE]: [FORM] },
		fieldOrder: { [FORM]: [FIELD_A, FIELD_B] },
		fieldParent: { [FIELD_A]: FORM, [FIELD_B]: FORM },
	};
	const doc = settledCopyOf(freeze(shape, true));
	assertAdmittedDoc(doc);
	return doc;
}

function catalogOnlyFixture(): BlueprintDoc {
	const doc = editDoc(fixture(), (draft) => {
		delete draft.forms[FORM].caseOperations;
		draft.forms[FORM].type = "survey";
	});
	assertAdmittedDoc(doc);
	return doc;
}

function rename(
	...renames: RenameCasePropertiesMutation["renames"]
): RenameCasePropertiesMutation {
	return { kind: "renameCaseProperties", referenceScope: "all", renames };
}

function admittedRename(
	...renames: RenameCasePropertiesMutation["renames"]
): AdmittedMutationBatch {
	return admitMutationBatch([rename(...renames)]);
}

function apply(
	doc: BlueprintDoc,
	mutations: readonly Mutation[] | AdmittedMutationBatch,
): BlueprintDoc {
	assertAdmittedDoc(doc);
	const admitted = admitMutationBatch(JSON.parse(JSON.stringify(mutations)));
	const verdict = mutationCommitVerdict(
		doc,
		admitted,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	return verdict.nextDoc;
}

/** The one property a question's answer is saved to, read from its view. */
function caseWriteProperty(
	doc: BlueprintDoc,
	fieldUuid: typeof FIELD_A | typeof FIELD_B,
): string | undefined {
	const views = fieldCaseWriteViews(doc, fieldUuid);
	expect(views.length).toBeLessThanOrEqual(1);
	return views[0]?.property;
}

/** The "Saves to" planner's batch, which a test expects to be admitted. */
function savesTo(
	doc: BlueprintDoc,
	fieldUuid: typeof FIELD_A | typeof FIELD_B | typeof FIELD_NEW,
	property: string,
): readonly Mutation[] {
	const plan = planFieldCaseWrite(doc, fieldUuid, {
		caseType: "patient",
		property,
	});
	if (!plan.ok) throw new Error(plan.message);
	return plan.mutations;
}

function expectRoundTrip(prev: BlueprintDoc, next: BlueprintDoc): Mutation[] {
	assertAdmittedDoc(prev);
	assertAdmittedDoc(next);
	const mutations = diffDocsToMutations(prev, next);
	expect(toPersistableDoc(apply(prev, mutations))).toEqual(
		toPersistableDoc(next),
	);
	return mutations;
}

describe("explicit app-wide case-property rename", () => {
	describe("literal reads of restored cases", () => {
		// A restored row can be of any type. Both taking the property away
		// and giving it a value where the worker saw none change that read.
		function checkMoves(doc: BlueprintDoc, name: string) {
			const declared = editDoc(doc, (draft) => {
				draft.caseTypes?.[0].properties.push({
					name,
					label: proseText("District"),
					data_type: "text",
				});
			});
			for (const [start, from, to] of [
				[declared, name, "new_name"],
				[doc, "c", name],
			] as const) {
				assertAdmittedDoc(start);
				const command = rename(
					{ caseType: "patient", from: "b", to: "other_answer" },
					{ caseType: "patient", from, to },
				);
				const result = mutationCommitVerdict(
					start,
					[command],
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				expect(result).toMatchObject({
					ok: false,
					findings: [
						{
							code: "MUTATION_CASE_PROPERTY_RENAME_INVALID",
							details: {
								reason: "restored-read-changes-meaning",
								renameIndex: "1",
								from,
								to,
							},
						},
					],
				});
				expect(result.nextDoc).toBe(start);
			}
		}

		it.each([
			{ name: "travel_zone", properties: ["travel_zone"] },
			{ name: "state", properties: ["state", "current_status"] },
			{ name: "category", properties: ["category", "patient_type"] },
		])(
			"protects the properties behind a form count of $name against a rename in either direction",
			({ name, properties }) => {
				const read = {
					kind: "restored-property",
					name,
					...(name !== "travel_zone" && { attribute: true as const }),
				} as const;
				const doc = editDoc(fixture(), (draft) => {
					const field = draft.fields[FIELD_A];
					if (field.kind !== "text")
						throw new Error("Expected the first question.");
					field.relevant = gt(
						count({
							kind: "cases",
							source: "casedb",
							where: [eq(read, literal("north"))],
						}),
						literal(0),
					);
				});
				for (const property of properties) checkMoves(doc, property);
			},
		);

		it.each(["ID", "position"])(
			"protects a Search check on a case chosen by %s",
			(by) => {
				const name = "first.name";
				const doc = editDoc(fixture(), (draft) => {
					const menu = draft.modules[MODULE];
					if (!menu.caseListConfig) throw new Error("Missing patient list");
					const rule = eq(
						{
							kind: "project",
							of:
								by === "ID"
									? {
											kind: "cases",
											source: "casedb",
											where: [
												eq(
													{ kind: "prop", property: "case_id" },
													literal("home-1"),
												),
											],
										}
									: {
											kind: "cases",
											source: "casedb",
											restoredPosition: 2,
											where: [],
										},
							value: { kind: "restored-property", name },
						},
						literal("Pat"),
					);
					menu.caseSearchConfig = {};
					menu.caseListConfig.searchInputs = [
						simpleSearchInputDef(
							testUuid("rename-search"),
							"a",
							"Name",
							"text",
							"a",
							{
								validation: { rule },
							},
						),
					];
				});
				checkMoves(doc, name);
			},
		);

		function choices(optionsSource: SelectOptionsSource) {
			return editDoc(catalogOnlyFixture(), (draft) => {
				draft.fields[FIELD_A] = {
					uuid: FIELD_A,
					id: "pick_case",
					kind: "single_select",
					label: proseText("Choose a case"),
					optionsSource,
				};
			});
		}

		it.each([
			["label", { labelProperty: "district" }],
			["sort", { sortProperty: "district" }],
			["match", { propertyMatch: { property: "district", text: "North" } }],
			[
				"second match",
				{
					propertyMatch: {
						property: "region",
						text: "West",
						alternateProperty: "district",
						alternateText: "North",
					},
				},
			],
		] as const)("protects the %s for all available cases", (_, slots) => {
			checkMoves(choices({ kind: "available-cases", ...slots }), "district");
		});

		it.each(["filter", "label", "value", "sort"])(
			"protects a queried choice's %s",
			(slot) => {
				const name = "first.name";
				const child = term({ kind: "restored-property", name });
				checkMoves(
					choices({
						kind: "query",
						rows: {
							kind: "cases",
							source: "casedb",
							where: slot === "filter" ? [eq(child, literal("Pat"))] : [],
						},
						rowLabel:
							slot === "label"
								? child
								: term({ kind: "prop", property: "case_name" }),
						rowValue:
							slot === "value"
								? child
								: term({ kind: "prop", property: "case_id" }),
						...(slot === "sort" && { rowSort: child }),
					}),
					name,
				);
			},
		);

		it("protects a choice label supplied by @state from a rename to its modern key or its fallback", () => {
			const doc = choices({
				kind: "query",
				rows: { kind: "cases", source: "casedb", where: [] },
				rowLabel: term({
					kind: "restored-property",
					name: "state",
					attribute: true,
				}),
				rowValue: term({ kind: "prop", property: "case_id" }),
			});
			for (const name of ["state", "current_status"]) checkMoves(doc, name);
		});

		it("keeps unrelated attributes and literal match values independent of property names", () => {
			for (const doc of [
				choices({
					kind: "query",
					rows: { kind: "cases", source: "casedb", where: [] },
					rowLabel: term({
						kind: "restored-property",
						name: "external_id",
						attribute: true,
					}),
					rowValue: term({ kind: "prop", property: "case_id" }),
				}),
				choices({
					kind: "available-cases",
					propertyMatch: {
						property: "region",
						text: "c",
						alternateText: "state",
					},
				}),
			]) {
				const next = apply(
					doc,
					admittedRename({ caseType: "patient", from: "c", to: "state" }),
				);
				expect(next.fields[FIELD_A]).toEqual(doc.fields[FIELD_A]);
				expect(next.caseTypes?.[0].properties[2].name).toBe("state");
			}
		});
	});

	it.each(["first.name", "Ωprobe", "_probe"])(
		"renames a read of %s and admits its exact inverse after serialization",
		(property) => {
			const start = editDoc(fixture(), (draft) => {
				draft.caseTypes?.[0].properties.push({
					name: property,
					label: proseText("Earlier"),
				});
				const field = draft.fields[FIELD_A];
				if (field.kind !== "text") throw new Error("Expected a text question.");
				field.default_value = term({
					kind: "form-case",
					caseType: "patient",
					property,
				});
			});
			const command = rename({
				caseType: "patient",
				from: property,
				to: "current_value",
			});
			const changed = apply(start, [command]);
			expect(changed.fields[FIELD_A]).toMatchObject({
				default_value: { term: { property: "current_value" } },
			});
			expect(caseWriteProperty(changed, FIELD_A)).toBe("a");
			const inverse = invertCasePropertyRenameMutation(command, start, changed);
			const restored = apply(changed, [inverse]);
			expect(toPersistableDoc(restored)).toEqual(toPersistableDoc(start));
			const key = casePropertyTargetKey("patient", property);
			expect(referencingSlotsOf(changed, key).has(FIELD_A)).toBe(false);
			expect(referencingSlotsOf(restored, key).get(FIELD_A)).toContain(
				"default_value",
			);
		},
	);

	it("refuses to turn an existing write into a restored-only property name", () => {
		const start = fixture();
		const batch = admittedRename({
			caseType: "patient",
			from: "a",
			to: "first.name",
		});
		expect(
			mutationCommitVerdict(start, batch, LOOKUP_CONTEXT_UNAVAILABLE).ok,
		).toBe(false);
	});

	it("explains when a later Saves to change prevents Undo from restoring a name", () => {
		const start = editDoc(fixture(), (draft) => {
			draft.caseTypes?.[0].properties.push({
				name: "first.name",
				label: proseText("First name"),
				data_type: "text",
			});
		});
		const command = rename({
			caseType: "patient",
			from: "first.name",
			to: "current",
		});
		const changed = apply(start, [command]);
		const inverse = invertCasePropertyRenameMutation(command, start, changed);
		const latest = apply(changed, savesTo(changed, FIELD_B, "current"));
		expect(caseWriteProperty(latest, FIELD_B)).toBe("current");

		const undo = mutationCommitVerdict(
			latest,
			[inverse],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (undo.ok) throw new Error("Undo renamed a write to a read-only name.");
		expect(undo.nextDoc).toBe(latest);
		expect(undo.findings[0].details?.reason).toBe("incompatible-property-name");
		const message =
			"A setting that uses “current” can’t use the name “first.name”.";
		expect(describeCommitFindings(undo.findings)).toContain(message);
		expect(
			reviewCasePropertyRenames(
				latest,
				inverse.renames,
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toMatchObject({
			ok: false,
			renameIndex: 0,
			reason: expect.stringContaining(message),
		});
	});

	it("identifies the later Saves to target when Undo restores several names", () => {
		const start = editDoc(fixture(), (draft) => {
			for (const name of ["first.name", "last.name"])
				draft.caseTypes?.[0].properties.push({
					name,
					label: proseText(name),
					data_type: "text",
				});
		});
		const command = rename(
			{ caseType: "patient", from: "first.name", to: "first_name" },
			{ caseType: "patient", from: "last.name", to: "last_name" },
		);
		const changed = apply(start, [command]);
		const inverse = invertCasePropertyRenameMutation(command, start, changed);
		const latest = apply(changed, savesTo(changed, FIELD_B, "last_name"));
		expect(
			reviewCasePropertyRenames(
				latest,
				inverse.renames,
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toEqual({
			ok: false,
			renameIndex: 1,
			reason: expect.stringContaining(
				"“last_name” can’t use the name “last.name”",
			),
		});
	});

	it("keeps a Search for two record types from picking up a new related ID", () => {
		const start = editDoc(fixture(), (draft) => {
			const menu = draft.modules[MODULE];
			if (!menu.caseListConfig || !draft.caseTypes)
				throw new Error("Missing list or catalog");
			draft.caseTypes[0].properties.push({
				name: "_probe",
				label: proseText("Earlier"),
			});
			draft.caseTypes.push({
				name: "household",
				properties: [{ name: "ref", label: proseText("Related ID") }],
			});
			menu.caseListConfig.additionalCaseTypes = ["household"];
			menu.caseSearchConfig = { relatedRecordIdProperty: "ref" };
		});
		assertAdmittedDoc(start);
		expect(start.localization).toBeUndefined();
		const command = rename(
			{ caseType: "patient", from: "c", to: "other" },
			{ caseType: "patient", from: "_probe", to: "ref" },
		);
		const result = mutationCommitVerdict(
			start,
			[command],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(result.nextDoc).toBe(start);
		expect(result).toMatchObject({
			ok: false,
			findings: [
				{
					code: "MUTATION_CASE_PROPERTY_RENAME_INVALID",
					details: {
						reason: "shared-menu-property",
						from: "_probe",
						to: "ref",
						renameIndex: "1",
					},
				},
			],
		});
		expect(
			reviewCasePropertyRenames(
				start,
				command.renames,
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toMatchObject({
			ok: false,
			renameIndex: 1,
			reason: expect.stringContaining("what a menu reads across record types"),
		});
	});

	it("follows a link known only from a form when renaming a list filter and undoing it", () => {
		const filter = (property: string) =>
			eq(
				{
					kind: "prop",
					caseType: "patient",
					via: ancestorPath({ identifier: "site" }),
					readReached: true,
					property,
				},
				literal("active"),
			);
		const start = editDoc(fixture(), (draft) => {
			const update = draft.forms[FORM].caseOperations?.[1];
			const list = draft.modules[MODULE].caseListConfig;
			if (update?.action !== "update" || !list || !draft.caseTypes)
				throw new Error("Missing update, list or catalog");
			draft.caseTypes.push({
				name: "household",
				properties: [
					{ name: "_probe", label: proseText("Status"), data_type: "text" },
				],
			});
			update.links = [
				{
					identifier: "site",
					targetType: "household",
					relationship: "child",
					target: { kind: "expression", expr: term(literal("household-id")) },
				},
			];
			list.filter = filter("_probe");
		});
		const command = rename({
			caseType: "household",
			from: "_probe",
			to: "state",
		});
		const changed = apply(start, [command]);
		expect(changed.modules[MODULE].caseListConfig?.filter).toEqual(
			filter("state"),
		);
		const key = casePropertyTargetKey("household", "state");
		expect(referencingSlotsOf(changed, key).get(MODULE)).toContain(
			"case_list_filter",
		);
		const impact = casePropertyRenameImpact(start, command.renames);
		expect(impact.totalOccurrences).toBe(2);
		const inverse = invertCasePropertyRenameMutation(command, start, changed);
		expect(toPersistableDoc(apply(changed, [inverse]))).toEqual(
			toPersistableDoc(start),
		);
	});

	it("keeps a grouped tile's case property attached when the property is renamed", () => {
		const start = editDoc(fixture(), (start) => {
			const config = start.modules[MODULE]?.caseListConfig;
			if (!config) throw new Error("Expected case-list settings.");
			config.columns[0].tile = tileCell(0, 0, 6, 1);
			config.tile = {
				grouping: {
					identifier: "parent",
					headerRows: 1,
					test: {
						kind: "match-text",
						operation: "=",
						value: { kind: "case-leaf", leaf: { name: "a" } },
						pattern: { kind: "text", value: "review" },
					},
				},
			};
		});
		const renamed = apply(
			start,
			admittedRename({ caseType: "patient", from: "a", to: "fresh" }),
		);
		expect(
			renamed.modules[MODULE].caseListConfig?.tile?.grouping?.test,
		).toMatchObject({
			value: { kind: "case-leaf", leaf: { name: "fresh" } },
		});
		expect(
			referencingSlotsOf(
				renamed,
				casePropertyTargetKey("patient", "fresh"),
			).get(MODULE),
		).toContain("case_tile_group_field");
	});

	it("renames the typed property that matches an Android companion's case-list results", () => {
		const start = editDoc(fixture(), (start) => {
			const config = start.modules[MODULE]?.caseListConfig;
			if (!config) throw new Error("expected case-list settings");
			config.deviceLookup = {
				action: "org.example.LOOKUP",
				label: "Find a case",
				resultHeading: "Confidence",
				resultProperty: "a",
				extras: [{ name: "mode", value: "scan" }],
				responses: ["key"],
			};
		});
		const renamed = apply(
			start,
			admittedRename({ caseType: "patient", from: "a", to: "fresh" }),
		);
		expect(
			renamed.modules[MODULE]?.caseListConfig?.deviceLookup?.resultProperty,
		).toBe("fresh");
		expect(
			referencingSlotsOf(
				renamed,
				casePropertyTargetKey("patient", "fresh"),
			).get(MODULE),
		).toContain("case_list_lookup_result_property");
	});

	it("rewrites target prose tokens and keeps a current translation current", () => {
		const labelled = editDoc(fixture(), (draft) => {
			const field = draft.fields[FIELD_A];
			if (field.kind !== "text") throw new Error("The fixture's A is text.");
			field.label = {
				parts: [
					{ kind: "text", text: "Current " },
					{ kind: "case-ref", caseType: "patient", property: "a" },
				],
			};
		});
		const beforeUnit = collectTranslationUnits(labelled).find(
			(unit) => unit.owner.kind === "field" && unit.owner.fieldUuid === FIELD_A,
		);
		expect(beforeUnit).toBeDefined();
		if (beforeUnit === undefined) return;
		const start = editDoc(labelled, (start) => {
			start.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "spa"],
				wireCodes: { eng: "en", spa: "es" },
				translations: {
					spa: {
						[beforeUnit.id]: {
							value: {
								parts: [
									{ kind: "case-ref", caseType: "patient", property: "a" },
									{ kind: "text", text: " actual" },
								],
							},
							sourceFingerprint: beforeUnit.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});

		const renamed = apply(
			start,
			admittedRename({ caseType: "patient", from: "a", to: "fresh" }),
		);
		const afterUnit = collectTranslationUnits(renamed).find(
			(unit) => unit.id === beforeUnit.id,
		);
		expect(afterUnit).toBeDefined();
		const entry = renamed.localization?.translations.spa?.[beforeUnit.id];
		expect(entry?.sourceFingerprint).toBe(afterUnit?.sourceFingerprint);
		expect(entry?.value).toMatchObject({
			parts: [
				{ kind: "case-ref", caseType: "patient", property: "fresh" },
				{ kind: "text", text: " actual" },
			],
		});
	});

	it("renames a property a calculated value reads, in the source and in its translation", () => {
		const reads = (property: string) => ({
			kind: "value" as const,
			expression: concat(
				term({ kind: "form-case", caseType: "patient", property }),
				term(literal("!")),
			),
		});
		const labelled = editDoc(fixture(), (draft) => {
			const field = draft.fields[FIELD_A];
			if (field.kind !== "text") throw new Error("The fixture's A is text.");
			field.label = { parts: [{ kind: "text", text: "Seen " }, reads("a")] };
		});
		const unit = collectTranslationUnits(labelled).find(
			(candidate) =>
				candidate.owner.kind === "field" &&
				candidate.owner.fieldUuid === FIELD_A &&
				candidate.role === "field-label",
		);
		if (unit === undefined) throw new Error("The label has no unit.");
		const start = editDoc(labelled, (draft) => {
			draft.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "spa"],
				wireCodes: { eng: "en", spa: "es" },
				translations: {
					spa: {
						[unit.id]: {
							value: { parts: [reads("a"), { kind: "text", text: " visto" }] },
							sourceFingerprint: unit.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});

		const renamed = apply(
			start,
			admittedRename({ caseType: "patient", from: "a", to: "fresh" }),
		);
		const label = renamed.fields[FIELD_A];
		expect(label.kind === "text" ? label.label : undefined).toEqual({
			parts: [{ kind: "text", text: "Seen " }, reads("fresh")],
		});
		const entry = renamed.localization?.translations.spa?.[unit.id];
		expect(entry?.value).toEqual({
			parts: [reads("fresh"), { kind: "text", text: " visto" }],
		});
		// The translation was current before the rename and stays current.
		expect(entry?.sourceFingerprint).toBe(
			collectTranslationUnits(renamed).find(
				(candidate) => candidate.id === unit.id,
			)?.sourceFingerprint,
		);
	});

	it("retains the original and translated wording of a hidden parent choice through rename, reveal and Undo", () => {
		const parent = testUuid("parent-choice");
		const local = testUuid("local-choice");
		const display = editDoc(catalogOnlyFixture(), (draft) => {
			const patient = draft.caseTypes?.[0];
			if (!patient || !draft.caseTypes) throw new Error("Missing patient type");
			const property = (label: string) => ({
				name: "area",
				label: proseText("Area"),
				data_type: "single_select" as const,
				options: [{ value: "n", label: proseText(label) }],
			});
			patient.parent_type = "household";
			patient.properties.push(property("North clinic"));
			draft.caseTypes.push({
				name: "household",
				properties: [property("North district")],
			});
			draft.modules[MODULE].caseListConfig = {
				...emptyCaseListConfig(),
				columns: [
					plainColumn(local, "area", "Clinic"),
					plainColumn(parent, "area", "District", {
						via: [{ identifier: "parent" }],
						visibleInDetail: false,
					}),
				],
				listColumnOrder: [local, parent],
				detailColumnOrder: [local, parent],
			};
		});
		const area = casePropertyOptionTranslationUnitId("household", "area", "n");
		const district = casePropertyOptionTranslationUnitId(
			"household",
			"district",
			"n",
		);
		const oldId = generatedWordingId(parent, "caseRows", area);
		const newId = generatedWordingId(parent, "caseRows", district);
		const localId = generatedWordingId(
			local,
			"caseRows",
			casePropertyOptionTranslationUnitId("patient", "area", "n"),
		);
		function wording(
			doc: BlueprintDoc,
			language: string,
			unitId: string,
			value: string,
		): Mutation {
			const unit = snapshotTranslationUnits(doc).get(unitId);
			if (!unit) throw new Error("Missing choice wording");
			return {
				kind: "setTranslation",
				language,
				unitId,
				entry: {
					value,
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			};
		}
		const update = {
			kind: "updateColumn",
			moduleUuid: MODULE,
			uuid: parent,
		} as const;
		const source = apply(display, [
			wording(display, "eng", oldId, "Northern district"),
		]);
		const translated = apply(source, [
			addLanguageMutation(heldLanguageWireCodes(source), { language: "spa" }),
			wording(source, "spa", oldId, "Distrito norte"),
			wording(source, "spa", localId, "Clínica norte"),
		]);
		const command = rename({
			caseType: "household",
			from: "area",
			to: "district",
		});
		for (const doc of [source, translated]) {
			const hidden = apply(doc, [
				{
					...update,
					visibilityPatch: { surface: "list", visible: false, notOnList: true },
				},
			]);
			expect(snapshotTranslationUnits(hidden).has(area)).toBe(false);
			expect(
				snapshotTranslationUnits(hidden).get(oldId)?.generated?.dormant,
			).toBe(true);
			expect(
				casePropertyRenameImpact(hidden, command.renames).totalOccurrences,
			).toBe(2);
			const renamed = apply(hidden, [command]);
			expect(renamed.localization?.generatedSourceWording).toEqual({
				[newId]: hidden.localization?.generatedSourceWording?.[oldId],
			});
			expect(
				referencingSlotsOf(
					renamed,
					casePropertyTargetKey("household", "district"),
				).get(MODULE),
			).toContain("case_list_column_field");
			const shown = apply(renamed, [
				{
					...update,
					visibilityPatch: { surface: "list", visible: true },
				},
			]);
			expect(resolveTranslationUnitValue(shown, "eng", newId)).toBe(
				"Northern district",
			);
			if (doc === translated) {
				expect(shown.localization?.translations.spa).toEqual({
					[newId]: hidden.localization?.translations.spa[oldId],
					[localId]: hidden.localization?.translations.spa[localId],
				});
				expect(resolveTranslationUnitValue(shown, "spa", newId)).toBe(
					"Distrito norte",
				);
			}
			const inverse = invertCasePropertyRenameMutation(
				command,
				hidden,
				renamed,
			);
			expect(toPersistableDoc(apply(renamed, [inverse]))).toEqual(
				toPersistableDoc(hidden),
			);
		}
	});

	it("preserves every translated option through a simultaneous property swap", () => {
		const options = editDoc(catalogOnlyFixture(), (start) => {
			const patient = start.caseTypes?.[0];
			if (patient === undefined) throw new Error("missing patient type");
			for (const property of patient.properties) {
				if (property.name !== "a" && property.name !== "b") continue;
				property.data_type = "single_select";
				property.options = [
					{
						value: "yes",
						label: proseText(`Yes for ${property.name}`),
					},
				];
			}
			const columnA = plainColumn(
				testUuid("translated-swap-column-a"),
				"a",
				"A",
			);
			const columnB = plainColumn(
				testUuid("translated-swap-column-b"),
				"b",
				"B",
			);
			start.modules[MODULE].caseListConfig = {
				...emptyCaseListConfig(),
				columns: [columnA, columnB],
				listColumnOrder: [columnA.uuid, columnB.uuid],
				detailColumnOrder: [columnA.uuid, columnB.uuid],
			};
		});
		const beforeUnits = collectTranslationUnits(options);
		const optionUnit = (property: string) =>
			beforeUnits.find(
				(unit) =>
					unit.owner.kind === "case-property-option" &&
					unit.owner.caseType === "patient" &&
					unit.owner.property === property &&
					unit.owner.value === "yes",
			);
		const beforeA = optionUnit("a");
		const beforeB = optionUnit("b");
		if (beforeA === undefined || beforeB === undefined) {
			throw new Error("missing option translation units");
		}
		const start = editDoc(options, (start) => {
			start.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "spa"],
				wireCodes: { eng: "en", spa: "es" },
				translations: {
					spa: {
						[beforeA.id]: {
							value: proseText("Sí para A"),
							sourceFingerprint: beforeA.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
						[beforeB.id]: {
							value: proseText("Sí para B"),
							sourceFingerprint: beforeB.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});

		const swapped = apply(
			start,
			admittedRename(
				{ caseType: "patient", from: "a", to: "b" },
				{ caseType: "patient", from: "b", to: "a" },
			),
		);
		expect(
			casePropertyRenameImpact(start, [
				{ caseType: "patient", from: "a", to: "b" },
				{ caseType: "patient", from: "b", to: "a" },
			]).totalOccurrences,
		).toBe(4);
		const afterUnits = collectTranslationUnits(swapped);
		const afterOptionUnit = (property: string) =>
			afterUnits.find(
				(unit) =>
					unit.owner.kind === "case-property-option" &&
					unit.owner.caseType === "patient" &&
					unit.owner.property === property &&
					unit.owner.value === "yes",
			);
		const afterA = afterOptionUnit("a");
		const afterB = afterOptionUnit("b");
		if (afterA === undefined || afterB === undefined) {
			throw new Error("missing renamed option translation units");
		}
		const translations = swapped.localization?.translations.spa;
		expect(Object.keys(translations ?? {})).toHaveLength(2);
		expect(translations?.[afterB.id]).toMatchObject({
			value: proseText("Sí para A"),
			sourceFingerprint: afterB.sourceFingerprint,
		});
		expect(translations?.[afterA.id]).toMatchObject({
			value: proseText("Sí para B"),
			sourceFingerprint: afterA.sourceFingerprint,
		});
	});

	it("applies chains, swaps, and cycles simultaneously while field ids stay local", () => {
		const start = fixture();
		const chain = apply(
			start,
			admittedRename(
				{ caseType: "patient", from: "a", to: "b" },
				{ caseType: "patient", from: "b", to: "fresh" },
			),
		);
		expect(chain.fields[FIELD_A].id).toBe("question_a");
		expect(chain.fields[FIELD_B].id).toBe("question_b");
		expect(caseWriteProperty(chain, FIELD_A)).toBe("b");
		expect(caseWriteProperty(chain, FIELD_B)).toBe("fresh");
		expect(chain.forms[FORM].caseOperations?.[1]?.writes?.[0]?.property).toBe(
			"b",
		);
		expect(
			chain.caseTypes?.[0]?.properties.map((property) => property.name),
		).toEqual(["b", "fresh", "c"]);

		const swap = apply(
			start,
			admittedRename(
				{ caseType: "patient", from: "a", to: "b" },
				{ caseType: "patient", from: "b", to: "a" },
			),
		);
		expect(caseWriteProperty(swap, FIELD_A)).toBe("b");
		expect(caseWriteProperty(swap, FIELD_B)).toBe("a");
		expect(
			swap.caseTypes?.[0]?.properties.map((property) => property.name),
		).toEqual(["b", "a", "c"]);

		const cycle = apply(
			start,
			admittedRename(
				{ caseType: "patient", from: "a", to: "b" },
				{ caseType: "patient", from: "b", to: "c" },
				{ caseType: "patient", from: "c", to: "a" },
			),
		);
		expect(
			cycle.caseTypes?.[0]?.properties.map((property) => property.name),
		).toEqual(["b", "c", "a"]);
	});

	it("rewrites every structured automation carrier and exact message token", () => {
		const updateUuid = testUuid("rename-automation-update");
		const updateItemUuid = testUuid("rename-automation-update-item");
		const alertUuid = testUuid("rename-automation-alert");
		const resetUuid = testUuid("rename-reset-alert");
		const start = editDoc(fixture(), (start) => {
			const parentType = {
				name: "household",
				properties: [
					{
						name: "parent_a",
						label: proseText("Parent A"),
						data_type: "text" as const,
					},
				],
			};
			const patient = start.caseTypes?.[0];
			if (patient === undefined) throw new Error("missing patient type");
			patient.properties.push(
				{
					name: "start_date",
					label: proseText("Start date"),
					data_type: "date",
				},
				{ name: "stop_date", label: proseText("Stop date"), data_type: "date" },
				{
					name: "event_time",
					label: proseText("Event time"),
					data_type: "time",
				},
			);
			patient.parent_type = "household";
			patient.relationship = "child";
			start.caseTypes = [...(start.caseTypes ?? []), parentType];
			start.automations = {
				[updateUuid]: {
					uuid: updateUuid,
					kind: "case-update",
					name: "Copy parent",
					caseType: "patient",
					criteriaOperator: "all",
					criteria: [
						{
							uuid: testUuid("rename-automation-criterion"),
							kind: "match-property",
							scope: "parent",
							property: "parent_a",
							matchType: "has-value",
						},
					],
					setupOnlyCriteria: [],
					updates: [
						{
							uuid: updateItemUuid,
							target: { scope: "parent", property: "parent_a" },
							value: {
								kind: "case-property",
								source: { scope: "case", property: "a" },
							},
						},
					],
					closeCase: false,
				},
				[alertUuid]: {
					uuid: alertUuid,
					kind: "conditional-alert",
					name: "Patient alert",
					caseType: "patient",
					criteriaOperator: "all",
					criteria: [],
					setupOnlyCriteria: [],
					recipients: [
						{
							uuid: testUuid("rename-automation-recipient"),
							kind: "case-property-user-id",
							property: "a",
						},
					],
					schedule: {
						kind: "timed",
						repeatEvery: 7,
						totalIterations: 2,
						startOffsetDays: 0,
						startDayOfWeek: -1,
						start: { kind: "case-property", property: "start_date" },
						events: [
							{
								uuid: testUuid("rename-automation-event"),
								day: 0,
								timing: { kind: "case-property-time", property: "event_time" },
								content: {
									kind: "email",
									subject: {
										parts: [
											{ kind: "text", text: "For " },
											{
												kind: "case-property",
												scope: "case",
												caseType: "patient",
												property: "a",
											},
											{ kind: "text", text: " literal {case.a}" },
										],
									},
									body: {
										kind: "rich-text",
										html: {
											parts: [
												{ kind: "text", text: "<p>" },
												{
													kind: "case-property",
													scope: "case",
													caseType: "patient",
													property: "a",
												},
												{ kind: "text", text: " / " },
												{
													kind: "case-property",
													scope: "parent",
													caseType: "household",
													property: "parent_a",
												},
												{
													kind: "text",
													text: " / {case.owner.name}</p>",
												},
											],
										},
									},
								},
							},
						],
					},
					includeDescendantLocations: false,
					locationLevelUuids: [],
					userDataFilters: [
						{
							uuid: testUuid("rename-automation-user-filter"),
							userPropertyUuid: testUuid("rename-worker-property"),
							values: [
								{ kind: "literal", value: "literal {a}" },
								{
									kind: "case-property",
									caseType: "patient",
									property: "a",
								},
							],
						},
					],
					useUserCaseForFilter: false,
					stopDateCaseProperty: "stop_date",
				},
			};
			const originalAlert = start.automations[alertUuid];
			if (
				originalAlert.kind !== "conditional-alert" ||
				originalAlert.schedule.kind !== "timed"
			)
				throw new Error("Expected timed alert");
			start.automations[resetUuid] = {
				...originalAlert,
				uuid: resetUuid,
				name: "Resettable alert",
				recipients: [
					{
						uuid: testUuid("rename-reset-recipient"),
						kind: "case-property-user-id",
						property: "a",
					},
				],
				userDataFilters: [],
				resetCaseProperty: "a",
				schedule: {
					...originalAlert.schedule,
					start: { kind: "rule-trigger" },
					events: [
						{
							...originalAlert.schedule.events[0],
							uuid: testUuid("rename-reset-event"),
						},
					],
				},
			};
			start.automationOrder = [updateUuid, alertUuid, resetUuid];
			start.userProperties = {
				[testUuid("rename-worker-property")]: {
					uuid: testUuid("rename-worker-property"),
					slug: "team",
					label: "Team",
				},
			};
			start.userPropertyOrder = [testUuid("rename-worker-property")];
		});

		const next = apply(
			start,
			admittedRename(
				{ caseType: "patient", from: "a", to: "fresh" },
				{ caseType: "patient", from: "start_date", to: "new_start" },
				{ caseType: "patient", from: "stop_date", to: "new_stop" },
				{ caseType: "patient", from: "event_time", to: "new_time" },
				{ caseType: "household", from: "parent_a", to: "parent_fresh" },
			),
		);
		const update = next.automations?.[updateUuid];
		const alert = next.automations?.[alertUuid];
		if (update?.kind !== "case-update" || alert?.kind !== "conditional-alert") {
			throw new Error("missing renamed automations");
		}
		expect(update.criteria[0]).toMatchObject({
			scope: "parent",
			property: "parent_fresh",
		});
		expect(update.updates[0]).toMatchObject({
			target: { scope: "parent", property: "parent_fresh" },
			value: { source: { scope: "case", property: "fresh" } },
		});
		expect(alert.recipients[0]).toMatchObject({ property: "fresh" });
		expect(next.automations?.[resetUuid]).toMatchObject({
			resetCaseProperty: "fresh",
		});
		expect(alert.stopDateCaseProperty).toBe("new_stop");
		expect(alert.userDataFilters[0]?.values).toEqual([
			{ kind: "literal", value: "literal {a}" },
			{
				kind: "case-property",
				caseType: "patient",
				property: "fresh",
			},
		]);
		if (alert.schedule.kind !== "timed") throw new Error("wrong schedule");
		expect(alert.schedule.start).toEqual({
			kind: "case-property",
			property: "new_start",
		});
		expect(alert.schedule.events[0]?.timing).toEqual({
			kind: "case-property-time",
			property: "new_time",
		});
		const content = alert.schedule.events[0]?.content;
		if (content?.kind !== "email") throw new Error("wrong content");
		expect(content).toMatchObject({
			subject: {
				parts: [
					{ kind: "text", text: "For " },
					{
						kind: "case-property",
						scope: "case",
						caseType: "patient",
						property: "fresh",
					},
					{ kind: "text", text: " literal {case.a}" },
				],
			},
			body: {
				kind: "rich-text",
				html: {
					parts: [
						{ kind: "text", text: "<p>" },
						{
							kind: "case-property",
							scope: "case",
							caseType: "patient",
							property: "fresh",
						},
						{ kind: "text", text: " / " },
						{
							kind: "case-property",
							scope: "parent",
							caseType: "household",
							property: "parent_fresh",
						},
						{ kind: "text", text: " / {case.owner.name}</p>" },
					],
				},
			},
		});
		expect(
			referencingSlotsOf(next, casePropertyTargetKey("patient", "fresh")).get(
				alertUuid,
			),
		).toContain("automation_template_property");
	});

	function parentAutomation(source: "catalog" | "form") {
		const automationUuid = testUuid("rename-extension-parent-automation");
		const start = editDoc(fixture(), (start) => {
			const patient = start.caseTypes?.[0];
			if (patient === undefined) throw new Error("missing patient type");
			if (source === "catalog") {
				patient.parent_type = "household";
				patient.relationship = "extension";
			} else {
				const update = start.forms[FORM].caseOperations?.[1];
				if (update?.action !== "update") throw new Error("Missing update");
				update.links = [
					{
						identifier: "parent",
						targetType: "household",
						relationship: "extension",
						target: { kind: "expression", expr: term(literal("household-id")) },
					},
				];
			}
			start.caseTypes = [
				patient,
				{
					name: "household",
					properties: [
						{
							name: "state",
							label: proseText("State"),
							data_type: "text",
						},
					],
				},
			];
			start.automations = {
				[automationUuid]: {
					uuid: automationUuid,
					kind: "case-update",
					name: "Update extension parent",
					caseType: "patient",
					criteriaOperator: "all",
					criteria: [
						{
							uuid: testUuid("rename-extension-parent-criterion"),
							kind: "match-property",
							scope: "parent",
							property: "state",
							matchType: "has-value",
						},
					],
					setupOnlyCriteria: [],
					updates: [
						{
							uuid: testUuid("rename-extension-parent-update"),
							target: { scope: "parent", property: "state" },
							value: {
								kind: "case-property",
								source: { scope: "parent", property: "state" },
							},
						},
					],
					closeCase: false,
				},
			};
			start.automationOrder = [automationUuid];
		});
		return { start, automationUuid };
	}

	it("replays a saved swap before automations followed parents declared only by forms", () => {
		const { start, automationUuid } = parentAutomation("form");
		const doc = editDoc(start, (draft) => {
			draft.caseTypes?.[1].properties.push({
				name: "region",
				label: proseText("Region"),
				data_type: "text",
			});
		});
		assertAdmittedDoc(doc);
		const renames = [
			{ caseType: "household", from: "state", to: "region" },
			{ caseType: "household", from: "region", to: "state" },
		];
		const replay = appliedBatch(doc, [
			{ kind: "renameCaseProperties", renames },
		]).doc;
		expect(replay.caseTypes?.[1].properties).toMatchObject([
			{ name: "region", label: proseText("State") },
			{ name: "state", label: proseText("Region") },
		]);
		expect(replay.automations).toEqual(doc.automations);
		const current = rename(...renames);
		const next = apply(doc, [current]);
		expect(next.automations?.[automationUuid]).toMatchObject({
			criteria: [{ scope: "parent", property: "region" }],
			updates: [
				{
					target: { scope: "parent", property: "region" },
					value: { source: { scope: "parent", property: "region" } },
				},
			],
		});
		expect(appliedBatch(doc, [current]).doc).toEqual(next);
	});

	it.each(["catalog", "form"] as const)(
		"follows a parent from the %s",
		(source) => {
			const { start, automationUuid } = parentAutomation(source);
			expect(
				referencingSlotsOf(
					start,
					casePropertyTargetKey("household", "state"),
				).get(automationUuid),
			).toEqual(
				expect.arrayContaining([
					"automation_criterion_property",
					"automation_update_property",
				]),
			);

			const next = apply(
				start,
				admittedRename({
					caseType: "household",
					from: "state",
					to: "parent_state",
				}),
			);
			const automation = next.automations?.[automationUuid];
			if (automation?.kind !== "case-update") {
				throw new Error("missing automatic update");
			}
			expect(automation.criteria[0]).toMatchObject({
				scope: "parent",
				property: "parent_state",
			});
			expect(automation.updates[0]).toMatchObject({
				target: { scope: "parent", property: "parent_state" },
				value: {
					source: { scope: "parent", property: "parent_state" },
				},
			});
		},
	);

	it.each([
		["self-rename", [{ caseType: "patient", from: "a", to: "a" }]],
		[
			"duplicate-source",
			[
				{ caseType: "patient", from: "a", to: "fresh" },
				{ caseType: "patient", from: "a", to: "other" },
			],
		],
		[
			"duplicate-destination",
			[
				{ caseType: "patient", from: "a", to: "fresh" },
				{ caseType: "patient", from: "b", to: "fresh" },
			],
		],
		["source-missing", [{ caseType: "patient", from: "missing", to: "fresh" }]],
		["occupied-destination", [{ caseType: "patient", from: "a", to: "b" }]],
		[
			"standard-scalar-property",
			[{ caseType: "patient", from: "a", to: "case_name" }],
		],
	] as const)(
		"rejects a non-bijective or inadmissible relation: %s",
		(reason, entries) => {
			// The reducer throws its structured planner issue; the outer gate returns a refusal.
			const doc = fixture();
			const command = admittedRename(...entries);
			expect(() => appliedBatch(doc, command).doc).toThrow(
				expect.objectContaining({
					name: CasePropertyRenamePlanError.name,
					issue: expect.objectContaining({ reason }),
				}),
			);
			expect(
				mutationCommitVerdict(doc, command, LOOKUP_CONTEXT_UNAVAILABLE).ok,
			).toBe(false);
		},
	);

	it("rejects a mixed batch at canonical admission", () => {
		expect(() =>
			admitMutationBatch([
				rename({ caseType: "patient", from: "a", to: "fresh" }),
				{ kind: "setAppName", name: "Mixed" },
			]),
		).toThrow();
	});

	it("renames the write keys of the own case and the form-case default that reads the property", () => {
		const start = apply(fixture(), [
			{
				kind: "updateField",
				uuid: FIELD_A,
				targetKind: "text",
				patch: {
					default_value: {
						kind: "term",
						term: { kind: "form-case", caseType: "patient", property: "a" },
					},
				},
			},
		]);
		const renamed = apply(
			start,
			admittedRename({ caseType: "patient", from: "a", to: "fresh" }),
		);
		expect(
			renamed.forms[FORM].caseOperations?.[0]?.writes?.map(
				(write) => write.property,
			),
		).toEqual(["fresh", "b"]);
		expect(caseWriteProperty(renamed, FIELD_A)).toBe("fresh");
		const field = renamed.fields[FIELD_A];
		expect(field.kind === "text" ? field.default_value : undefined).toEqual({
			kind: "term",
			term: { kind: "form-case", caseType: "patient", property: "fresh" },
		});
	});
});

describe("endpoint diff keeps local carrier edits local", () => {
	it("round-trips writer add and removal without manufacturing rename intent", () => {
		const start = fixture();
		const withField = apply(start, [
			{
				kind: "addField",
				parentUuid: FORM,
				field: {
					uuid: FIELD_NEW,
					id: "question_fresh",
					kind: "text",
					label: proseText("Fresh"),
				},
			},
		]);
		const withWriter = apply(withField, savesTo(withField, FIELD_NEW, "fresh"));
		expect(
			fieldCaseWriteViews(withWriter, FIELD_NEW).map((view) => view.property),
		).toEqual(["fresh"]);
		expectRoundTrip(start, withWriter);
		const removal = planFieldRemoval(withWriter, FIELD_NEW);
		if (!removal.ok) throw new Error(removal.message);
		const removed = apply(withWriter, removal.mutations);
		expect(
			removed.forms[FORM].caseOperations?.[0]?.writes?.map(
				(write) => write.property,
			),
		).toEqual(["a", "b"]);
		expectRoundTrip(withWriter, removed);
	});

	it("round-trips a question's Saves to retarget without moving peer carriers", () => {
		const start = fixture();
		const retargeted = apply(start, savesTo(start, FIELD_A, "fresh"));
		const mutations = expectRoundTrip(start, retargeted);
		expect(mutations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "updateForm",
					uuid: FORM,
					caseOperationPatch: expect.objectContaining({
						operation: "remove-write",
						uuid: OWN,
						key: { property: "a" },
					}),
				}),
				expect.objectContaining({
					kind: "updateForm",
					uuid: FORM,
					caseOperationPatch: expect.objectContaining({
						operation: "add-write",
						uuid: OWN,
						value: expect.objectContaining({ property: "fresh" }),
					}),
				}),
			]),
		);
		expect(mutations).not.toContainEqual(
			expect.objectContaining({ kind: "renameCaseProperties" }),
		);
		expect(caseWriteProperty(retargeted, FIELD_A)).toBe("fresh");
		expect(caseWriteProperty(retargeted, FIELD_B)).toBe("b");
		expect(
			retargeted.forms[FORM].caseOperations?.[1]?.writes?.[0]?.property,
		).toBe("a");
	});

	it("round-trips a case-operation write destination edit", () => {
		const start = fixture();
		const changed = produce(start, (draft) => {
			const operation = draft.forms[FORM].caseOperations?.[1];
			if (operation?.writes?.[0] !== undefined) {
				operation.writes[0].property = "b";
			}
		});
		const mutations = expectRoundTrip(start, changed);
		expect(mutations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "updateForm",
					uuid: FORM,
					caseOperationPatch: {
						operation: "remove-write",
						uuid: OPERATION,
						key: { property: "a" },
					},
				}),
				expect.objectContaining({
					kind: "updateForm",
					uuid: FORM,
					caseOperationPatch: expect.objectContaining({
						operation: "add-write",
						uuid: OPERATION,
						value: expect.objectContaining({ property: "b" }),
					}),
				}),
			]),
		);
	});

	it("round-trips independent catalog add and removal", () => {
		const start = fixture();
		const added = apply(start, [
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "fresh", label: proseText("Fresh") },
			},
		]);
		expectRoundTrip(start, added);
		const removed = apply(added, [
			{
				kind: "removeCaseProperty",
				caseType: "patient",
				property: "fresh",
			},
		]);
		expectRoundTrip(added, removed);
	});
});

describe("case-property placement anchors", () => {
	it.each([
		["missing", "missing"],
		["wrong case type", "household_only"],
		["self", "fresh"],
	] as const)("rejects a %s anchor", (_label, after) => {
		const start = editDoc(fixture(), (start) => {
			start.caseTypes?.push({
				name: "household",
				properties: [
					{ name: "household_only", label: proseText("Household only") },
				],
			});
		});
		expect(
			mutationTargetsInvalid(start, [
				{
					kind: "addCaseProperty",
					caseType: "patient",
					property: { name: "fresh", label: proseText("Fresh") },
					after,
				},
			]),
		).toBe(true);
	});

	it("rejects an anchor removed earlier in the same batch", () => {
		expect(
			mutationTargetsInvalid(fixture(), [
				{
					kind: "removeCaseProperty",
					caseType: "patient",
					property: "b",
				},
				{
					kind: "addCaseProperty",
					caseType: "patient",
					property: { name: "fresh", label: proseText("Fresh") },
					after: "b",
				},
			]),
		).toBe(true);
	});

	it("uses null for first, a same-type name for middle, and omission only for append", () => {
		const start = catalogOnlyFixture();
		const first = apply(start, [
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "first", label: proseText("First") },
				after: null,
			},
		]);
		const middle = apply(first, [
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "middle", label: proseText("Middle") },
				after: "a",
			},
		]);
		const end = apply(middle, [
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "end", label: proseText("End") },
			},
		]);
		expect(
			end.caseTypes?.[0]?.properties.map((property) => property.name),
		).toEqual(["first", "a", "middle", "b", "c", "end"]);
	});
});

describe("endpoint ambiguity and exact command provenance", () => {
	it("refuses an exact full-carrier rename without provenance", () => {
		const start = fixture();
		const command = admittedRename({
			caseType: "patient",
			from: "a",
			to: "fresh",
		});
		const renamed = apply(start, command);
		expect(() => diffDocsToMutations(start, renamed)).toThrow(
			CasePropertySemanticProvenanceRequiredError,
		);
		expect(
			diffDocsToMutations(start, renamed, {
				casePropertyRename: command,
			}),
		).toEqual(command);
	});

	it("still refuses a rename-shaped subdelta when the app name also changes", () => {
		const start = fixture();
		const renamed = apply(
			start,
			admittedRename({
				caseType: "patient",
				from: "a",
				to: "fresh",
			}),
		);
		const renamedAndRetitled = produce(renamed, (draft) => {
			draft.appName = "Retitled app";
		});

		expect(() => diffDocsToMutations(start, renamedAndRetitled)).toThrow(
			CasePropertySemanticProvenanceRequiredError,
		);
	});

	it("still refuses a rename-shaped subdelta when an unrelated field label also changes", () => {
		const start = fixture();
		const renamed = apply(
			start,
			admittedRename({
				caseType: "patient",
				from: "a",
				to: "fresh",
			}),
		);
		const renamedAndRelabeled = produce(renamed, (draft) => {
			const field = draft.fields[FIELD_B];
			if (field !== undefined && "label" in field) {
				field.label = proseText("New question label");
			}
		});

		expect(() => diffDocsToMutations(start, renamedAndRelabeled)).toThrow(
			CasePropertySemanticProvenanceRequiredError,
		);
	});

	it("rejects provenance that does not reproduce the complete endpoint", () => {
		const start = fixture();
		const renamed = apply(
			start,
			admittedRename({
				caseType: "patient",
				from: "a",
				to: "fresh",
			}),
		);
		expect(() =>
			diffDocsToMutations(start, renamed, {
				casePropertyRename: admittedRename({
					caseType: "patient",
					from: "b",
					to: "other",
				}),
			}),
		).toThrow(CasePropertySemanticProvenanceRequiredError);
	});

	it("returns the exact recorded command instead of synthesized carrier edits", () => {
		const start = fixture();
		const command = admittedRename(
			{ caseType: "patient", from: "a", to: "b" },
			{ caseType: "patient", from: "b", to: "a" },
		);
		// The provenance path is defined by replaying the exact recorded
		// semantic command, not by reconstructing local carrier edits.
		const replayed = apply(start, command);
		expect(
			diffDocsToMutations(start, replayed, {
				casePropertyRename: command,
			}),
		).toEqual(command);
	});

	it("uses an exact recorded non-rename catalog replacement only to construct its granular inverse", () => {
		const start = catalogOnlyFixture();
		const forward = admitMutationBatch([
			{
				kind: "removeCaseProperty",
				caseType: "patient",
				property: "a",
			},
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "fresh", label: proseText("Fresh") },
			},
		]);
		const replaced = apply(start, forward);

		expect(() => diffDocsToMutations(replaced, start)).toThrow(
			CasePropertySemanticProvenanceRequiredError,
		);
		const inverse = diffDocsToMutations(replaced, start, {
			nonRenameBatchThatMadePrev: forward,
		});
		expect(inverse).not.toContainEqual(
			expect.objectContaining({ kind: "renameCaseProperties" }),
		);
		expect(toPersistableDoc(apply(replaced, inverse))).toEqual(
			toPersistableDoc(start),
		);
	});

	it("constructs a local writer-retarget inverse from its exact ordinary command without widening rename authority", () => {
		const start = fixture();
		const forward = admitMutationBatch([...savesTo(start, FIELD_A, "fresh")]);
		const retargeted = apply(start, forward);
		const inverse = diffDocsToMutations(retargeted, start, {
			nonRenameBatchThatMadePrev: forward,
		});

		expect(inverse).toContainEqual(
			expect.objectContaining({
				kind: "updateForm",
				uuid: FORM,
				caseOperationPatch: expect.objectContaining({
					operation: "add-write",
					uuid: OWN,
					value: expect.objectContaining({ property: "a" }),
				}),
			}),
		);
		expect(inverse).not.toContainEqual(
			expect.objectContaining({ kind: "renameCaseProperties" }),
		);
		expect(toPersistableDoc(apply(retargeted, inverse))).toEqual(
			toPersistableDoc(start),
		);
	});

	it("rejects an explicit rename presented as ordinary provenance", () => {
		const start = fixture();
		const command = admittedRename({
			caseType: "patient",
			from: "a",
			to: "fresh",
		});
		const renamed = apply(start, command);
		expect(() =>
			diffDocsToMutations(renamed, start, {
				nonRenameBatchThatMadePrev: command,
			}),
		).toThrow(CasePropertySemanticProvenanceRequiredError);
	});
});

describe("a related property read across different case types", () => {
	function relatedDoc(open: boolean) {
		return editDoc(fixture(), (doc) => {
			const patient = doc.caseTypes?.[0];
			const config = doc.modules[MODULE].caseListConfig;
			if (!patient || !config || !doc.caseTypes)
				throw new Error("Missing catalog");
			doc.caseTypes.push({
				name: "household",
				properties: [{ name: "a", label: proseText("A"), data_type: "text" }],
			});
			if (!open)
				patient.relations = ["patient", "household"].map((targetType) => ({
					identifier: "site",
					targetType,
					relationship: "child",
				}));
			const col = {
				...plainColumn(testUuid("related-rename"), "a", "Site status"),
				via: [{ identifier: "site" }] as [{ identifier: string }],
			};
			config.columns.push(col);
			config.listColumnOrder.push(col.uuid);
			config.detailColumnOrder.push(col.uuid);
		});
	}
	it.each([false, true])(
		"names the dependent if a single rename could change a different case's value (open %s)",
		(open) => {
			const doc = relatedDoc(open);
			expect(
				planCasePropertyRenames(
					doc,
					rename({ caseType: "patient", from: "a", to: "state" }),
				),
			).toMatchObject({
				ok: false,
				issue: {
					reason: "related-read-changes-meaning",
					dependent: expect.stringContaining("site → a column in Patients"),
				},
			});
		},
	);
	it("protects an open link when only the patient's writers declare its property", () => {
		const doc = editDoc(relatedDoc(true), (draft) => {
			// The update of another case requires a declared property.
			// The own case keeps the writer inferred from its question.
			draft.forms[FORM].caseOperations?.splice(1, 1);
			const patient = draft.caseTypes?.[0];
			if (!patient) throw new Error("Missing patient");
			patient.properties = patient.properties.filter(
				({ name }) => name !== "a",
			);
		});
		assertAdmittedDoc(doc);
		expect(
			planCasePropertyRenames(
				doc,
				rename({ caseType: "patient", from: "a", to: "state" }),
			),
		).toMatchObject({
			ok: false,
			issue: {
				reason: "related-read-changes-meaning",
				dependent: expect.stringContaining("site → a column in Patients"),
			},
		});
	});
	it.each([true, false])(
		"protects a blank reached value at a rename destination (open %s)",
		(open) => {
			const doc = editDoc(relatedDoc(open), (draft) => {
				const patient = draft.caseTypes?.[0];
				const household = draft.caseTypes?.[1];
				const col = draft.modules[MODULE].caseListConfig?.columns.at(-1);
				if (!patient || !household || col?.kind !== "plain")
					throw new Error("Missing site status");
				// Only the own case write declares patient.a. The column
				// currently reads a value only when site is a household.
				draft.forms[FORM].caseOperations?.splice(1, 1);
				patient.properties = patient.properties.filter(
					({ name }) => name !== "a",
				);
				household.properties[0].name = "state";
				col.field = "state";
			});
			assertAdmittedDoc(doc);
			const plan = (to: string) =>
				planCasePropertyRenames(
					doc,
					rename({ caseType: "patient", from: "a", to }),
				);
			expect(plan("state")).toMatchObject({
				ok: false,
				issue: {
					reason: "related-read-changes-meaning",
					dependent: expect.stringContaining("site → state column in Patients"),
				},
			});
			expect(plan("other_name").ok).toBe(true);
		},
	);
	it("renames both known bindings together and preserves the unrestricted link", () => {
		const doc = relatedDoc(false);
		const next = apply(
			doc,
			admittedRename(
				{ caseType: "patient", from: "a", to: "state" },
				{ caseType: "household", from: "a", to: "state" },
			),
		);
		expect(next.modules[MODULE].caseListConfig?.columns.at(-1)).toMatchObject({
			field: "state",
			via: [{ identifier: "site" }],
		});
	});
});
