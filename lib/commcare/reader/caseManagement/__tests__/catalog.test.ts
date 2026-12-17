/**
 * The case catalog a reading writes, and the canonical catalog of a document.
 *
 * Contract: `readCaseCatalog` (run by the case management stage) declares the
 * case types of the app's menus, child cases and Save to Case blocks in menu
 * order, a child type's parent where every `parent` link out of it agrees,
 * one property per name the app writes, labelled by its name, and a
 * property's choices from the select questions that write it, first label
 * kept; a property written through the date-and-time join is declared with
 * no type and reads `datetime` through `effectiveCaseTypes`, as the join's
 * Hidden Value types it. Writers of one property whose types agree on one
 * stored type (`int` with `decimal`, `text` with a single choice) read with
 * no finding, and a pair no type joins raises its manifest row.
 * `catalogAsRead(D)` states the same catalog of a
 * Nova-born document, whatever labels, unneeded types and unread properties D's own catalog
 * holds. The plausible failures: a declared type that a writer contradicts
 * (the gate would refuse the document), a parent named where two links
 * disagree, and a canonical choice that states another catalog than the
 * reader derives, so a document and its reading would never compare equal.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	editDoc,
	type FormSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	ROUTE,
	twoMenus,
} from "@/lib/commcare/__tests__/menuFormRoutesFixture";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { readBackDifferences } from "@/lib/deployment/reading/readBack";
import { datetimeSplitOriginal } from "@/lib/doc/__tests__/datetimeSplitFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { planDatetimeSplits } from "@/lib/doc/datetimeSplit";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseOperation,
	type CaseType,
	type Column,
	columnSort,
	plainColumn,
	type SearchInputDef,
	type Uuid,
} from "@/lib/domain";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	ancestorPath,
	concat,
	eq,
	formField,
	ifExpr,
	literal,
	matchNone,
	now,
	or,
	prop,
	relationStep,
	term,
	today,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import { planFormCaseWire } from "../../../casePlacementPlan";
import { expandDoc } from "../../../expander";
import { runValidation } from "../../../validator/runner";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { canonDocument } from "../../canon";
import { heldAppOf } from "../../held";
import { readMenusOf } from "../../menus/__tests__/menuReading";
import {
	carryRetypedProperties,
	catalogAsRead,
	noteProperty,
} from "../catalog";
import { knownCaseTypesOf } from "../knownCaseTypes";
import { findingCodes, readCases } from "./caseReading";
import { readHqApp } from "./heldReading";

const STATUS = testUuid("catalog-status");

function caseListConfigOf(columns: Column[]) {
	const order = columns.map((column) => column.uuid);
	return {
		columns,
		listColumnOrder: order,
		detailColumnOrder: [...order],
		searchInputs: [],
	};
}
const AGAIN = testUuid("catalog-status-again");

/**
 * Two follow-ups whose choice questions save one property under choices that
 * differ. Each opens blank: a choice question that started on the case's value
 * would start on a value the other question saves and this one does not offer,
 * which the gate refuses (`SELECT_PRELOAD_WRITE_NOT_AN_OPTION`).
 */
function patients(
	extra: Partial<Parameters<typeof buildDoc>[0]> = {},
): BlueprintDoc {
	return withoutSelectStartingValues(patientsAsBuilt(extra));
}

/** The two follow-ups as `buildDoc` builds them, each choice question
 *  opening on its case's value. */
function patientsAsBuilt(
	extra: Partial<Parameters<typeof buildDoc>[0]>,
): BlueprintDoc {
	return buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "condition_level", label: proseText("Patient status") },
					{ name: "weight", label: proseText("Weight"), data_type: "decimal" },
					{ name: "never_written", label: proseText("Nothing writes this") },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({
								kind: "single_select",
								id: "condition_level",
								uuid: STATUS,
								optionsSource: {
									kind: "inline",
									options: [
										{
											value: "well",
											label: proseText("Well"),
											uuid: testUuid("o-well"),
										},
										{
											value: "sick",
											label: proseText("Sick"),
											uuid: testUuid("o-sick"),
										},
									],
								},
								caseWrite: { caseType: "patient", property: "condition_level" },
							}),
							f({
								kind: "decimal",
								id: "weight",
								caseWrite: { caseType: "patient", property: "weight" },
							}),
						],
					},
					{
						name: "Check",
						type: "followup",
						fields: [
							f({
								kind: "single_select",
								id: "condition_level_again",
								uuid: AGAIN,
								optionsSource: {
									kind: "inline",
									options: [
										{
											value: "sick",
											label: proseText("Unwell"),
											uuid: testUuid("o-sick2"),
										},
										{
											value: "gone",
											label: proseText("Moved away"),
											uuid: testUuid("o-gone"),
										},
									],
								},
								caseWrite: { caseType: "patient", property: "condition_level" },
							}),
						],
					},
				],
			},
		],
		...extra,
	});
}

/** `doc` with no choice question opening on its case's value. */
function withoutSelectStartingValues(doc: BlueprintDoc): BlueprintDoc {
	return produce(doc, (draft) => {
		for (const field of Object.values(draft.fields))
			if (field.kind === "single_select" && "default_value" in field)
				delete (field as { default_value?: unknown }).default_value;
	});
}

/** A catalog with its labels as plain text, for a comparison by eye. */
function plain(catalog: NonNullable<BlueprintDoc["caseTypes"]> | null) {
	return (catalog ?? []).map((type) => ({
		...type,
		properties: type.properties.map((property) => ({
			...property,
			label: JSON.stringify(property.label),
			...(property.options !== undefined && {
				options: property.options.map(
					(option) => `${option.value}=${JSON.stringify(option.label)}`,
				),
			}),
		})),
	}));
}

describe("the case catalog of a reading", () => {
	it("keeps the property read by a shared menu's lookup on its inherited case type", async () => {
		const changed = mutationCommitVerdict(
			twoMenus(),
			[
				{
					kind: "addCaseProperty",
					caseType: "patient",
					property: {
						name: "scan_id",
						label: proseText("Scan ID"),
						data_type: "text",
					},
				},
				{
					kind: "setCaseListMeta",
					uuid: ROUTE,
					patch: {
						deviceLookup: {
							action: "org.example.LOOKUP",
							label: "Find patient",
							resultHeading: "Confidence",
							resultProperty: "scan_id",
							extras: [{ name: "mode", value: "scan" }],
							responses: ["match"],
						},
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!changed.ok) throw new Error(JSON.stringify(changed.findings));
		const doc = changed.nextDoc;
		expect(doc.modules[ROUTE].caseType).toBeUndefined();
		const canonical = catalogAsRead(doc);
		expect(
			canonical.find((type) => type.name === "patient")?.properties,
		).toContainEqual({
			name: "scan_id",
			label: proseText("scan_id"),
			data_type: "text",
		});
		const actual = readHqApp(
			await inputFor(exportedBody(doc), {
				held: heldAppOf(doc),
			}),
		);
		if (actual.kind !== "read")
			throw new Error(JSON.stringify(actual.findings));
		expect(plain(actual.draft.doc.caseTypes)).toEqual(plain(canonical));
	});

	it("reads a case type named only in a survey's case choices", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "clinic",
					properties: ["display", "rank", "region"].map((name) => ({
						name,
						label: proseText(name),
					})),
				},
			],
			modules: [
				{
					name: "Directory",
					forms: [
						{
							name: "Choose a clinic",
							type: "survey",
							fields: [
								f({
									kind: "single_select",
									id: "clinic",
									label: "Clinic",
									optionsSource: {
										kind: "cases",
										caseType: "clinic",
										labelProperty: "display",
										sortProperty: "rank",
										filter: eq(prop("clinic", "region"), literal("north")),
									},
								}),
							],
						},
					],
				},
			],
		});
		const actual = readHqApp(await inputFor(exportedBody(doc)));
		if (actual.kind !== "read")
			throw new Error(JSON.stringify(actual.findings));
		expect(
			catalogAsRead(doc)[0]?.properties.map((property) => property.name),
		).toEqual(["display", "rank", "region"]);
		expect(plain(actual.draft.doc.caseTypes)).toEqual(
			plain(catalogAsRead(doc)),
		);
	});

	it("is the catalog catalogAsRead states of the Nova-born document it was emitted from", async () => {
		const doc = patients();
		const reading = await readCases(doc);
		const read = reading.ctx.draft.caseTypes;
		expect(plain(read)).toEqual(plain(catalogAsRead(doc)));
		const patient = read?.find((type) => type.name === "patient");
		// Labels are the names, a property select questions alone write takes
		// their type, a property the document declares keeps its type, as the
		// read-back is told it (`ReaderInput.held.caseTypes`), and a property
		// nothing writes or reads is gone.
		expect(
			patient?.properties.map((property) => [
				property.name,
				property.data_type,
			]),
		).toEqual([
			["condition_level", "single_select"],
			["weight", "decimal"],
		]);
		expect(patient?.properties[0]?.label).toEqual(proseText("condition_level"));
	});

	it("types a property select questions alone write, so a case list that shows its choices emits and reads back", async () => {
		const base = patients();
		const moduleUuid = base.moduleOrder[0] as Uuid;
		const module = base.modules[moduleUuid];
		if (module === undefined) throw new Error("The app holds a menu.");
		const doc: BlueprintDoc = produce(base, (draft) => {
			draft.modules = {
				...base.modules,
				[moduleUuid]: {
					...module,
					caseListConfig: caseListConfigOf([
						plainColumn(
							testUuid("catalog-status-column"),
							"condition_level",
							"Status",
						),
					]),
				},
			};
		});
		// The canonical catalog is one Nova emits: the column's choice labels
		// are keyed by the property's declared select type.
		expect(() =>
			expandDoc(
				produce(doc, (draft) => {
					draft.caseTypes = catalogAsRead(doc);
				}),
			),
		).not.toThrow();
		// The reading's own emission of its catalog is total, and the column
		// reads as the choices it shows: no finding at all (an emission that
		// threw would name `expandDoc`).
		const outcome = readHqApp(await inputFor(exportedBody(doc)));
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		expect(
			outcome.draft.doc.caseTypes
				?.find((type) => type.name === "patient")
				?.properties.find((one) => one.name === "condition_level")?.data_type,
		).toBe("single_select");
	});

	it("merges the choices of every select that writes a property, the first label kept", () => {
		const status = catalogAsRead(patients())[0]?.properties.find(
			(one) => one.name === "condition_level",
		);
		expect(status?.options?.map((option) => option.value)).toEqual([
			"well",
			"sick",
			"gone",
		]);
		expect(status?.options?.[1]?.label).toEqual(proseText("Sick"));
	});

	it("names a child type's parent where its links agree, and none where they disagree", () => {
		const link = (target: string): CaseOperation => ({
			uuid: testUuid(`create-${target}`),
			id: `make_${target}`,
			action: "create",
			caseType: "visit",
			target: { kind: "new" },
			name: term(formField(testUuid("visit-name"))),
			links: [
				{
					identifier: "parent",
					targetType: target,
					target: { kind: "session" },
					relationship: "child",
				},
			],
		});
		const withLinks = (targets: readonly string[]) =>
			buildDoc(
				{
					caseTypes: [
						{ name: "patient", properties: [] },
						{ name: "household", properties: [] },
						{ name: "visit", properties: [] },
					],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							forms: [
								{
									uuid: "catalog-visit-form",
									name: "Visit",
									type: "followup",
									fields: [
										f({
											kind: "text",
											id: "visit_name",
											uuid: testUuid("visit-name"),
										}),
									],
								},
							],
						},
						{ name: "Households", caseType: "household", forms: [] },
					],
				},
				(built) => {
					const form = Object.keys(built.forms)[0] as keyof typeof built.forms;
					built.forms[form] = {
						...built.forms[form],
						caseOperations: targets.map(link),
					} as never;
				},
			);
		const agreeing = catalogAsRead(withLinks(["patient"])).find(
			(type) => type.name === "visit",
		);
		expect(agreeing).toMatchObject({
			parent_type: "patient",
			relationship: "child",
		});
		const disagreeing = catalogAsRead(withLinks(["patient", "household"])).find(
			(type) => type.name === "visit",
		);
		expect(disagreeing?.parent_type).toBeUndefined();
		expect(disagreeing?.relationship).toBeUndefined();
	});

	it("keeps a declared number type a sorted column needs where no writer types the property", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "rank", label: proseText("Rank"), data_type: "int" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfigOf([
						plainColumn(testUuid("rank-column"), "rank", "Rank", {
							sort: { direction: "asc", priority: 1 },
						}),
					]),
					forms: [],
				},
			],
		});
		const rank = catalogAsRead(doc)[0]?.properties.find(
			(one) => one.name === "rank",
		);
		expect(rank?.data_type).toBe("int");
	});

	// The sort element names one `date` comparison for every type of the date
	// class (`hqJson/caseList.ts::sortElementType`), and another for an untyped
	// property: a first reading, told nothing, declares the class's one type,
	// `date`, which prints the same element; the canonical catalog keeps the
	// type the document declares, which a read-back is told, so the document
	// and its canonical member print one export, which a told reading gives
	// back.
	it.each(["date", "datetime", "time"] as const)(
		"keeps the declared type a sorted column's element names for a property only the catalog types %s",
		async (dataType) => {
			const doc = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "case_name", label: proseText("Name") },
							{ name: "seen", label: proseText("Seen"), data_type: dataType },
						],
					},
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfigOf([
							plainColumn(testUuid("seen-name"), "case_name", "Name"),
							plainColumn(testUuid("seen-column"), "seen", "Seen", {
								sort: { direction: "desc", priority: 1 },
							}),
						]),
						forms: [
							{
								name: "Visit",
								type: "followup",
								fields: [f({ kind: "text", id: "note" })],
							},
						],
					},
				],
			});
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const canonical = READER_CANONICAL_CHOICES.reduce(
				(current, choice) => choice.apply(current),
				doc,
			);
			const typeOf = (one: BlueprintDoc) =>
				one.caseTypes
					?.find((type) => type.name === "patient")
					?.properties.find((property) => property.name === "seen")?.data_type;
			expect(typeOf(canonical)).toBe(dataType);
			expect(expandDoc(canonical)).toEqual(expandDoc(doc));
			const first = readHqApp(await inputFor(exportedBody(doc)));
			expect(first.kind === "account" ? first.findings : []).toEqual([]);
			if (first.kind !== "read") throw new Error("The export did not read.");
			expect(typeOf(first.draft.doc)).toBe("date");
			expect(
				expandDoc(
					produce(doc, (draft) => {
						draft.caseTypes = first.draft.doc.caseTypes;
					}),
				),
			).toEqual(expandDoc(doc));
			const told = readHqApp(
				await inputFor(exportedBody(doc), {
					held: heldAppOf(doc),
				}),
			);
			expect(told.kind === "account" ? told.findings : []).toEqual([]);
			if (told.kind !== "read") throw new Error("The export did not read.");
			expect(plain(told.draft.doc.caseTypes ?? null)).toEqual(
				plain(canonical.caseTypes ?? null),
			);
		},
	);
});

describe("the writers of one property", () => {
	/** A menu of `patient` whose registration forms each save a name and one
	 *  question to a property. */
	function writers(
		pairs: readonly {
			kind:
				| "int"
				| "decimal"
				| "text"
				| "date"
				| "datetime"
				| "geopoint"
				| "single_select"
				| "multi_select";
			property: string;
		}[],
	): BlueprintDoc {
		return buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfigOf([
						plainColumn(testUuid("writers-name"), "case_name", "Name"),
					]),
					forms: pairs.map((pair, index) => ({
						name: `Register ${index + 1}`,
						type: "registration" as const,
						fields: [
							f({
								kind: "text",
								id: `name_${index + 1}`,
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							f({
								kind: pair.kind,
								id: `answer_${index + 1}`,
								...((pair.kind === "single_select" ||
									pair.kind === "multi_select") && {
									optionsSource: {
										kind: "inline",
										options: [
											{
												value: "well",
												label: proseText("Well"),
												uuid: testUuid(`writer-well-${index}`),
											},
										],
									},
								}),
								caseWrite: { caseType: "patient", property: pair.property },
							}),
						],
					})),
				},
			],
		});
	}
	it("holds writers that agree on one stored type, int with decimal and text with a single choice, with no finding", async () => {
		const doc = writers([
			{ kind: "int", property: "weight" },
			{ kind: "decimal", property: "weight" },
			{ kind: "text", property: "level" },
			{ kind: "single_select", property: "level" },
		]);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const reading = await readMenusOf(doc);
		expect(reading.findings).toEqual([]);
		if (reading.doc === undefined)
			throw new Error("The writers read into a document.");
		const patient = effectiveCaseTypes(reading.doc).find(
			(type) => type.name === "patient",
		);
		const typeOf = (name: string) =>
			patient?.properties.find((one) => one.name === name)?.data_type;
		expect(typeOf("weight")).toBe("decimal");
		expect(typeOf("level")).toBe("text");
	});

	it("holds a single choice and a multiple choice writer as a multiple choice, its choices merged in writer order, with no finding", async () => {
		// One choice is a list holding it alone: a device stores both as their
		// values' text, which a several-choice question reads token by token.
		const doc = editDoc(
			writers([
				{ kind: "single_select", property: "level" },
				{ kind: "multi_select", property: "level" },
			]),
			(doc) => {
				const second = Object.values(doc.fields).find(
					(field) => field.id === "answer_2",
				);
				if (
					second?.kind !== "multi_select" ||
					second.optionsSource?.kind !== "inline"
				)
					throw new Error("The second writer is a several-choice question.");
				second.optionsSource.options = [
					{
						value: "well",
						label: proseText("Fine"),
						uuid: testUuid("writer-well-again"),
					},
					{
						value: "ill",
						label: proseText("Ill"),
						uuid: testUuid("writer-ill"),
					},
				];
			},
		);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const reading = await readMenusOf(doc);
		expect(reading.findings).toEqual([]);
		if (reading.doc === undefined)
			throw new Error("The writers read into a document.");
		const level = effectiveCaseTypes(reading.doc)
			.find((type) => type.name === "patient")
			?.properties.find((one) => one.name === "level");
		expect(level?.data_type).toBe("multi_select");
		expect(
			reading.doc.caseTypes
				?.find((type) => type.name === "patient")
				?.properties.find((one) => one.name === "level")
				?.options?.map((option) => [option.value, option.label]),
		).toEqual([
			["well", proseText("Well")],
			["ill", proseText("Ill")],
		]);
	});

	it("holds writers that agree on no one type as text where text holds each, a whole number with text, a number with a date and a location with text, with no finding", async () => {
		const doc = writers([
			{ kind: "int", property: "weight" },
			{ kind: "text", property: "weight" },
			{ kind: "decimal", property: "harvest" },
			{ kind: "date", property: "harvest" },
			{ kind: "geopoint", property: "spot" },
			{ kind: "text", property: "spot" },
		]);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const reading = await readMenusOf(doc);
		expect(reading.findings).toEqual([]);
		if (reading.doc === undefined)
			throw new Error("The writers read into a document.");
		const patient = effectiveCaseTypes(reading.doc).find(
			(type) => type.name === "patient",
		);
		const typeOf = (name: string) =>
			patient?.properties.find((one) => one.name === name)?.data_type;
		expect(typeOf("weight")).toBe("text");
		expect(typeOf("harvest")).toBe("text");
		expect(typeOf("spot")).toBe("text");
	});

	it("keeps a number and an instant as text while a one-choice writer joins a several-choice property", async () => {
		const doc = writers([
			{ kind: "single_select", property: "level" },
			{ kind: "multi_select", property: "level" },
			{ kind: "int", property: "weight" },
			{ kind: "datetime", property: "weight" },
		]);
		const reading = await readMenusOf(doc);
		expect(reading.findings).toEqual([]);
		if (!reading.doc) throw new Error("The mixed property should come in.");
		const patient = effectiveCaseTypes(reading.doc).find(
			({ name }) => name === "patient",
		);
		expect(
			patient?.properties.find(({ name }) => name === "weight")?.data_type,
		).toBe("text");
		expect(
			patient?.properties.find(({ name }) => name === "level")?.data_type,
		).toBe("multi_select");
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("holds one Hidden Value that can write a number or a clock", async () => {
		const doc = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfigOf([
						plainColumn(testUuid("hidden-branches-name"), "case_name", "Name"),
					]),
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
								f({ kind: "text", id: "flag" }),
								f({
									kind: "hidden",
									id: "seen",
									calculate: "if(#form/flag = 'yes', 1, now())",
									caseWrite: { caseType: "patient", property: "seen" },
								}),
							],
						},
					],
				},
			],
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const reading = await readMenusOf(doc);
		expect(reading.findings).toEqual([]);
		if (!reading.doc) throw new Error("The calculation should come in.");
		const patient = effectiveCaseTypes(reading.doc).find(
			({ name }) => name === "patient",
		);
		expect(
			patient?.properties.find(({ name }) => name === "seen")?.data_type,
		).toBe("text");
	});
});

describe("the choices a Save to Case write gives", () => {
	it("gives a property a block saves a select's answer to that select's choices, as catalogAsRead states them", async () => {
		const doc = patients({
			caseTypes: [
				{ name: "patient", properties: [] },
				{ name: "visit", properties: [] },
			],
		});
		const visitForm = Object.keys(doc.forms)[0] as keyof typeof doc.forms;
		// A condition of two comparisons is no condition Case Management states,
		// so the create takes a Save to Case block.
		const create: CaseOperation = {
			uuid: testUuid("catalog-visit"),
			id: "visit",
			action: "create",
			caseType: "visit",
			target: { kind: "new" },
			name: term(formField(STATUS)),
			writes: [{ property: "level", value: term(formField(STATUS)) }],
			condition: or(
				eq(term(formField(STATUS)), literal("well")),
				eq(term(formField(STATUS)), literal("sick")),
			),
		};
		const withBlock: BlueprintDoc = produce(doc, (draft) => {
			draft.forms = {
				...doc.forms,
				[visitForm]: {
					...doc.forms[visitForm],
					caseOperations: [
						...(doc.forms[visitForm]?.caseOperations ?? []),
						create,
					],
				} as never,
			};
		});
		const reading = await readCases(withBlock);
		const visit = (catalog: NonNullable<BlueprintDoc["caseTypes"]> | null) =>
			plain(catalog).find((type) => type.name === "visit");
		expect(visit(reading.ctx.draft.caseTypes)).toEqual(
			visit(catalogAsRead(withBlock)),
		);
		expect(
			reading.ctx.draft.caseTypes
				?.find((type) => type.name === "visit")
				?.properties.find((one) => one.name === "level")
				?.options?.map((option) => option.value),
		).toEqual(["well", "sick"]);
	});
});

describe("the date-and-time join", () => {
	it("types the property a write through the join saves as a date and time, with no declaration", async () => {
		const original = datetimeSplitOriginal();
		const plan = planDatetimeSplits(original);
		if (!plan.ok) throw new Error(plan.message);
		const verdict = mutationCommitVerdict(
			original,
			plan.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error("The split is admitted.");
		const reading = await readMenusOf(
			verdict.nextDoc,
			undefined,
			undefined,
			"first",
		);
		expect(reading.findings).toEqual([]);
		const doc = reading.doc;
		if (doc === undefined) throw new Error("The split reads into a document.");
		const declared = doc.caseTypes
			?.find((type) => type.name === "visit")
			?.properties.find((one) => one.name === "seen_at");
		expect(declared).toBeDefined();
		expect(declared?.data_type).toBeUndefined();
		const effective = effectiveCaseTypes(doc)
			.find((type) => type.name === "visit")
			?.properties.find((one) => one.name === "seen_at");
		expect(effective?.data_type).toBe("datetime");
		// A re-read of the app Nova holds keeps the type it declares.
		const held = await readMenusOf(verdict.nextDoc);
		expect(held.findings).toEqual([]);
		const seenAt = (one: BlueprintDoc | undefined) =>
			one?.caseTypes
				?.find((type) => type.name === "visit")
				?.properties.find((property) => property.name === "seen_at")?.data_type;
		expect(seenAt(verdict.nextDoc)).toBe("datetime");
		expect(seenAt(held.doc)).toBe("datetime");
	});
});

/** A follow-up of patients that saves the district of the patient's parent (an update key
 *  `parent/district`), its catalog naming the parent `household` while nothing in the app does:
 *  no form opens a patient under a household and no menu chooses a household first. With
 *  `clinics`, a menu of clinics whose form opens a patient as a clinic's child, and the catalog
 *  names that parent. */
function parentWrite(
	clinics = false,
	parent = clinics ? "clinic" : "household",
	{
		search,
		district,
	}: { search?: SearchInputDef; district?: "text" | "mixed" } = {},
): BlueprintDoc {
	const extra = [
		...(search
			? [
					{
						property: "due",
						answer: {
							kind: "hidden" as const,
							id: "due_day",
							calculate: "today()",
						},
					},
					{
						property: "due",
						answer: {
							kind: "hidden" as const,
							id: "due_note",
							calculate: "concat('a', 'b')",
						},
					},
				]
			: []),
		...(district === "mixed"
			? [
					{
						property: "district",
						answer: { kind: "int" as const, id: "district_number" },
					},
				]
			: []),
	].map(({ property, answer }) => ({
		property,
		answer,
		form: testUuid(`linked-form-${answer.id}`),
		field: testUuid(`linked-answer-${answer.id}`),
	}));
	const nameColumn = (key: string) =>
		caseListConfigOf([
			plainColumn(testUuid(`${key}-name`), "case_name", "Name"),
		]);
	return buildDoc(
		{
			caseTypes: [
				{
					name: parent,
					properties: [
						{
							name: "district",
							label: proseText("District"),
							...(district !== "mixed" && { data_type: "text" as const }),
						},
						...(search ? [{ name: "due", label: "Due" }] : []),
					],
				},
				{
					name: "patient",
					parent_type: parent,
					relationship: "child",
					properties: [],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: nameColumn("patients"),
					forms: [
						{
							uuid: "parent-write-check",
							name: "Check",
							type: "followup",
							fields: [
								f({ kind: "text", id: "district", uuid: testUuid("district") }),
							],
						},
						...extra.map(({ form, field, answer }) => ({
							uuid: form,
							name: `Save ${answer.id}`,
							type: "followup" as const,
							fields: [f({ ...answer, uuid: field })],
						})),
					],
				},
				{
					name: clinics ? "Clinics" : "Households",
					caseType: parent,
					caseListConfig: {
						...(district
							? caseListConfigOf([
									plainColumn(
										testUuid("clinic-district"),
										"district",
										"District",
									),
								])
							: nameColumn(parent)),
						searchInputs: search ? [search] : [],
					},
					...(search && { caseSearchConfig: {} }),
					forms: clinics
						? [
								{
									uuid: "parent-write-enrol",
									name: "Enrol",
									type: "followup",
									fields: [
										f({
											kind: "text",
											id: "patient_name",
											uuid: testUuid("patient-name"),
										}),
									],
								},
							]
						: [],
					...(!clinics && { caseListMenuItem: {} }),
				},
			],
		},
		(built) => {
			const forms = Object.values(built.forms);
			for (const { form, field, property } of extra)
				built.forms[form].caseOperations = [
					{
						uuid: testUuid(`linked-own-${form}`),
						id: "patient",
						action: "own",
						writes: [
							{
								property,
								via: [{ identifier: "parent" }],
								value: term(formField(field)),
							},
						],
					},
				];
			const check = forms.find((form) => form.name === "Check");
			if (check !== undefined)
				check.caseOperations = [
					{
						uuid: testUuid("parent-write-own"),
						id: "patient",
						action: "own",
						writes: [
							{
								property: "district",
								value: term(formField(testUuid("district"))),
								via: [{ identifier: "parent" }],
							},
						],
					},
				];
			const enrol = forms.find((form) => form.name === "Enrol");
			if (enrol !== undefined)
				enrol.caseOperations = [
					{
						uuid: testUuid("parent-write-enrol-patient"),
						id: "patient",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						name: term(formField(testUuid("patient-name"))),
						links: [
							{
								identifier: "parent",
								targetType: parent,
								target: { kind: "session" },
								relationship: "child",
							},
						],
					},
				];
		},
	);
}

const ANCESTOR_UNKNOWN =
	"forms-and-case-writes/index-path-through-a-case-type-the-app-does-not-fix";

it.each(["household first", "patient first", "linked checkbox"] as const)(
	"matches the published catalog for a linked household result (%s)",
	async (order) => {
		const doc = produce(parentWrite(true, "household"), (draft) => {
			const [patients, households] = draft.moduleOrder;
			draft.modules[households].name = "Households";
			if (order === "household first") draft.moduleOrder.reverse();
			const [check] = draft.formOrder[patients];
			const [enrol] = draft.formOrder[households];
			const answer = (form: Uuid, checkbox: boolean) => {
				const uuid = testUuid(`result-${form}`);
				addFixtureField(draft, form, {
					uuid,
					id: "result",
					label: proseText("Result"),
					...(checkbox
						? {
								kind: "multi_select" as const,
								optionsSource: {
									kind: "inline" as const,
									options: [
										{
											uuid: testUuid("clear"),
											value: "clear",
											label: proseText("Clear"),
										},
									],
								},
							}
						: { kind: "int" as const }),
				});
				return term(formField(uuid));
			};
			draft.caseTypes
				?.find(({ name }) => name === "household")
				?.properties.push({
					name: "result",
					label: proseText("Result"),
				});
			const own = draft.forms[enrol].caseOperations?.find(
				({ action }) => action === "own",
			);
			if (!own) throw new Error("Expected a household update");
			own.writes = [
				{
					property: "result",
					value: answer(enrol, order !== "linked checkbox"),
				},
			];
			draft.forms[check].caseOperations?.[0].writes?.push({
				property: "result",
				via: [{ identifier: "parent", throughCaseType: "household" }],
				value: answer(check, order === "linked checkbox"),
			});
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const first = readHqApp(await inputFor(exportedBody(doc)));
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		expect(first.defects).toEqual([]);
		const read = first.draft.doc;
		const household = (types: readonly CaseType[] | null | undefined) =>
			types?.find(({ name }) => name === "household")?.properties;
		expect(household(effectiveCaseTypes(read))).toContainEqual(
			expect.objectContaining({ name: "result", data_type: "text" }),
		);
		// The other linked answer, district, has no writer on the household.
		expect(household(read.caseTypes)).toMatchObject([
			{ name: "result", options: [{ value: "clear" }] },
		]);
		expect(household(catalogAsRead(doc))).toEqual(household(read.caseTypes));
		const back = readHqApp(await readBackInput(read, servedExport(read)));
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(back.defects).toEqual([]);
		expect(
			readBackDifferences(canonDocument(read), {
				doc: back.draft.doc,
				choices: null,
			}),
		).toEqual([]);
	},
);

/** The steps of the patient's `district` write a reading gives. */
function districtVia(reading: Awaited<ReturnType<typeof readCases>>) {
	for (const form of reading.forms)
		for (const operation of form.form.caseOperations ?? [])
			for (const write of operation.writes ?? [])
				if (write.property === "district") return write.via;
	return undefined;
}

describe("a parent Nova holds that no export carries", () => {
	it("keeps the unresolved parent as a linked record on first import", async () => {
		const outcome = readHqApp(await inputFor(exportedBody(parentWrite())));
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const writes = Object.values(outcome.draft.doc.forms).flatMap((form) =>
			(form.caseOperations ?? []).flatMap((op) => op.writes ?? []),
		);
		expect(writes).toContainEqual(
			expect.objectContaining({
				property: "district",
				fromLinkedRecord: true,
				via: [{ identifier: "parent" }],
			}),
		);
	});

	it("reads back the write through it when the reading is told the document's parents", async () => {
		const doc = parentWrite();
		const outcome = readHqApp(
			await inputFor(exportedBody(doc), {
				held: heldAppOf(doc),
			}),
		);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		const patient = outcome.draft.doc.caseTypes?.find(
			(type) => type.name === "patient",
		);
		expect(patient).toMatchObject({
			parent_type: "household",
			relationship: "child",
		});
		expect(plain(outcome.draft.doc.caseTypes)).toEqual(
			plain(catalogAsRead(doc)),
		);
		const reading = await readCases(doc);
		expect(districtVia(reading)).toEqual([
			{ identifier: "parent", throughCaseType: "household" },
		]);
	});

	it("reads a replacement of the old published link from the current HQ app", async () => {
		const previous = parentWrite(true, "clinic");
		const changed = parentWrite(true, "household");
		const read = readHqApp(
			await inputFor(exportedBody(changed), {
				held: heldAppOf(previous),
			}),
		);
		expect(read.kind === "account" ? read.findings : []).toEqual([]);
		if (read.kind !== "read") throw new Error("The edited app did not read.");
		const types = read.draft.doc.caseTypes ?? [];
		expect(types.find((type) => type.name === "patient")).toMatchObject({
			parent_type: "household",
			relationship: "child",
		});
		expect(types.some((type) => type.name === "clinic")).toBe(false);
	});

	it("never overrides the parent a link of the app names", async () => {
		const doc = parentWrite(true);
		const reading = await readCases(doc, {
			input: (read) => ({
				...read,
				held: {
					...heldAppOf(doc),
					caseTypes: {
						declaredTypeOf: () => undefined,
						targetOf: (caseType, identifier) =>
							caseType === "patient" && identifier === "parent"
								? { caseType: "household", relationship: "child" }
								: undefined,
					},
				},
			}),
		});
		expect(findingCodes(reading)).not.toContain(ANCESTOR_UNKNOWN);
		expect(
			reading.ctx.draft.caseTypes?.find((type) => type.name === "patient"),
		).toMatchObject({ parent_type: "clinic", relationship: "child" });
		expect(
			reading.ctx.draft.caseTypes?.some((type) => type.name === "household"),
		).toBe(false);
		expect(districtVia(reading)).toEqual([
			{ identifier: "parent", throughCaseType: "clinic" },
		]);
	});
});

/** `parentWrite` with the patient's `district` saved through its `host` index
 *  instead, typed `household` in the step itself, and no parent in the
 *  catalog. With `alsoRead`, a Hidden Value of the form reads a household
 *  property through the patient's index named so, typed by its own step. */
function hostWrite(alsoRead?: {
	readonly identifier: string;
	readonly reaches: string;
}): BlueprintDoc {
	const doc = parentWrite();
	const check = Object.values(doc.forms).find((form) => form.name === "Check");
	if (check === undefined) throw new Error("The app holds Check.");
	const caseTypes = (doc.caseTypes ?? []).map((type) =>
		type.name === "patient"
			? { name: type.name, properties: type.properties }
			: type,
	);
	return produce(doc, (draft) => {
		draft.caseTypes = caseTypes;
		draft.forms[check.uuid].caseOperations = [
			{
				uuid: testUuid("parent-write-own"),
				id: "patient",
				action: "own",
				writes: [
					{
						property: "district",
						value: term(formField(testUuid("district"))),
						via: [relationStep("host", "household")],
					},
				],
			},
		];
		const district = draft.fields[testUuid("district")];
		if (alsoRead !== undefined && district !== undefined)
			(district as { default_value?: unknown }).default_value = term(
				prop(
					"patient",
					"district",
					ancestorPath(relationStep(alsoRead.identifier, alsoRead.reaches)),
				),
			);
	});
}

describe("an index Nova types in a step that no export carries", () => {
	it("keeps an untyped host on first import and the known destination when reading it back", async () => {
		const doc = hostWrite();
		const first = readHqApp(await inputFor(exportedBody(doc)));
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		const check = Object.values(first.draft.doc.forms).find(
			(form) => form.name === "Check",
		);
		const writes = check?.caseOperations?.flatMap((op) => op.writes ?? []);
		expect(writes).toContainEqual(
			expect.objectContaining({
				property: "district",
				fromLinkedRecord: true,
				via: [{ identifier: "host" }],
				value: expect.objectContaining({
					kind: "term",
					term: expect.objectContaining({ kind: "field" }),
				}),
			}),
		);
		expect(knownCaseTypesOf(doc).targetOf("patient", "host")).toEqual({
			caseType: "household",
		});
		const reading = await readCases(doc);
		expect(findingCodes(reading)).not.toContain(ANCESTOR_UNKNOWN);
		expect(districtVia(reading)).toEqual([
			{ identifier: "host", throughCaseType: "household" },
		]);
	});

	it("answers a custom index by the type the step reading through it names, and nothing for parent beyond the catalog", () => {
		const known = knownCaseTypesOf(
			hostWrite({ identifier: "clinic_link", reaches: "household" }),
		);
		expect(known.targetOf("patient", "clinic_link")).toEqual({
			caseType: "household",
		});
		expect(known.targetOf("patient", "parent")).toBeUndefined();
		expect(known.targetOf("household", "host")).toBeUndefined();
	});

	it("keeps a write through the actual host when steps reach different types", async () => {
		const known = knownCaseTypesOf(
			hostWrite({ identifier: "host", reaches: "clinic" }),
		);
		expect(known.targetOf("patient", "host")).toBeUndefined();
		const doc = hostWrite();
		const reading = await readCases(doc, {
			input: (read) => ({
				...read,
				held: { ...heldAppOf(doc), caseTypes: known },
			}),
		});
		expect(findingCodes(reading)).not.toContain(ANCESTOR_UNKNOWN);
		expect(districtVia(reading)).toEqual([{ identifier: "host" }]);
	});
});

/** A follow-up whose Hidden Value saves the patient's last visit. */
function hiddenSeen(calculate: string, ...others: FormSpec[]): BlueprintDoc {
	return buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "seen_at", label: proseText("Seen"), data_type: "datetime" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfigOf([
					plainColumn(testUuid("seen-name"), "case_name", "Name"),
				]),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({
								kind: "hidden",
								id: "seen",
								calculate,
								caseWrite: { caseType: "patient", property: "seen_at" },
							}),
						],
					},
					...others,
				],
			},
		],
	});
}

describe("case property types learned after calculations bind", () => {
	const dueSearch = {
		uuid: testUuid("search-due"),
		name: "due",
		label: "Due",
		kind: "simple" as const,
		type: "date-range" as const,
		property: "due",
		mode: { kind: "range" as const },
		matching: "project-space" as const,
	};
	const followups = (caseType: string, calculations: string[]) =>
		calculations.map((calculate, index) => ({
			name: `Update ${index + 1}`,
			type: "followup" as const,
			fields: [
				f({
					kind: "hidden",
					id: index === 0 ? "due_one" : "due_two",
					calculate,
					caseWrite: { caseType, property: "due" },
				}),
				f({ kind: "text", id: "note", label: "Note" }),
			],
		}));
	const propertiesOf = (doc: BlueprintDoc, caseType: string) =>
		effectiveCaseTypes(doc).find(({ name }) => name === caseType)?.properties;

	it("keeps a clinic's date-range search when only linked patient forms save the property", async () => {
		let body = exportedBody(parentWrite(true, "clinic", { search: dueSearch }));
		for (let pass = 0; pass < 2; pass++) {
			const result = readHqApp(await inputFor(body));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			expect(
				propertiesOf(doc, "clinic")?.find(({ name }) => name === "due")
					?.data_type,
			).toBe("text");
			expect(
				propertiesOf(doc, "patient")?.some(({ name }) => name === "due"),
			).toBe(false);
			expect(
				doc.modules[doc.moduleOrder[1]].caseListConfig?.searchInputs,
			).toMatchObject([
				{
					kind: "simple",
					type: "date-range",
					property: "due",
					matching: "project-space",
				},
			]);
			body = exportedBody(doc);
			const [patients] = body.modules as { forms: unknown[] }[];
			expect(patients.forms.slice(1)).toMatchObject(
				["/data/due_day", "/data/due_note"].map((path) => ({
					actions: {
						update_case: { update: { "parent/due": { question_path: path } } },
					},
				})),
			);
		}
	});

	it("reconsiders a clinic column's previous declaration when another patient form saves a number through the parent link", async () => {
		let held = parentWrite(true, "clinic", { district: "text" });
		let body = exportedBody(parentWrite(true, "clinic", { district: "mixed" }));
		for (let pass = 0; pass < 2; pass++) {
			const result = readHqApp(await inputFor(body, { held: heldAppOf(held) }));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			held = result.draft.doc;
			const clinic = held.caseTypes?.find(({ name }) => name === "clinic");
			expect(
				clinic?.properties.find(({ name }) => name === "district"),
			).toBeDefined();
			expect(
				clinic?.properties.find(({ name }) => name === "district")?.data_type,
			).toBeUndefined();
			expect(
				propertiesOf(held, "clinic")?.find(({ name }) => name === "district")
					?.data_type,
			).toBe("text");
			body = exportedBody(held);
			const [patients] = body.modules as { forms: unknown[] }[];
			expect(patients.forms).toMatchObject(
				["/data/district", "/data/district_number"].map((path) => ({
					actions: {
						update_case: {
							update: { "parent/district": { question_path: path } },
						},
					},
				})),
			);
		}
	});

	it("retains the date and number that two calculations copy back while typing a third property from both", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "visit_day", label: "Visit day", data_type: "date" },
						{ name: "count", label: "Count", data_type: "int" },
						{ name: "due", label: "Due" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseSearchConfig: {},
					caseListConfig: {
						...caseListConfigOf([
							plainColumn(testUuid("count-column"), "count", "Count", {
								sort: columnSort("asc", 0, undefined, undefined, "integer"),
							}),
						]),
						searchInputs: [
							dueSearch,
							{
								uuid: testUuid("visit-search"),
								kind: "simple",
								type: "date-range",
								name: "visit_day",
								property: "visit_day",
								label: "Visit day",
								mode: { kind: "range" },
							},
						],
					},
					forms: [
						...["visit_day", "count"].map((property) => ({
							name: `Copy ${property}`,
							type: "followup" as const,
							fields: [
								f({
									kind: "hidden",
									id: "copied",
									calculate: `#patient/${property}`,
									caseWrite: { caseType: "patient", property },
								}),
							],
						})),
						...followups("patient", ["#patient/visit_day", "#patient/count"]),
					],
				},
			],
		});
		let body = exportedBody(doc);
		for (let pass = 0; pass < 2; pass++) {
			const result = readHqApp(await inputFor(body));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const read = result.draft.doc;
			const typeOf = (property: string) =>
				propertiesOf(read, "patient")?.find(({ name }) => name === property)
					?.data_type;
			expect(typeOf("visit_day")).toBe("date");
			expect(typeOf("count")).toBe("int");
			expect(typeOf("due")).toBe("text");
			expect(
				read.modules[read.moduleOrder[0]].caseListConfig?.searchInputs[0],
			).toMatchObject({
				property: "due",
				matching: "project-space",
			});
			body = exportedBody(read);
		}
	});

	const copyFor =
		(caseType: string) =>
		(property: string, from: string, start = false) => ({
			name: `Save ${from} as ${property}`,
			type: "followup" as const,
			fields: [
				f({
					kind: "hidden",
					id: `copy_${from}_to_${property}`,
					...(start
						? { default_value: `#${caseType}/${from}` }
						: { calculate: `#${caseType}/${from}` }),
					caseWrite: { caseType, property },
				}),
			],
		});
	it.each([
		"first read",
		"two pairs in reverse order",
		"changed since publish",
	])(
		"keeps numeric order and date-range matching when forms copy prior values both ways (%s)",
		async (scenario) => {
			const copy = copyFor("patient");
			const pairs = [{ number: "count", date: "due" }];
			if (scenario === "two pairs in reverse order")
				pairs.push({ number: "points", date: "return_day" });
			const selfCopies = pairs.flatMap(({ number, date }) => [
				copy(number, number),
				copy(date, date),
			]);
			const forms = [
				...selfCopies,
				...pairs.flatMap(({ number, date }) => [
					copy(date, number),
					copy(number, date, true),
				]),
			];
			if (scenario === "two pairs in reverse order") forms.reverse();
			const properties = pairs.flatMap(({ number, date }) => [number, date]);
			const app = (before: boolean) =>
				buildDoc({
					caseTypes: [
						{
							name: "patient",
							properties: properties.map((name) => ({
								name,
								label: name,
								data_type: before
									? name === "count"
										? ("int" as const)
										: ("date" as const)
									: ("text" as const),
							})),
						},
					],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							caseSearchConfig: {},
							caseListConfig: {
								...caseListConfigOf(
									pairs.map(({ number }, order) =>
										plainColumn(testUuid(`order-${number}`), number, number, {
											sort: columnSort(
												"asc",
												order,
												undefined,
												undefined,
												"integer",
											),
										}),
									),
								),
								searchInputs: pairs.map(({ date }) => ({
									...dueSearch,
									uuid: testUuid(`search-${date}`),
									name: date,
									property: date,
									label: date,
								})),
							},
							forms: before ? selfCopies : forms,
						},
					],
				});
			let body = exportedBody(app(false));
			let held =
				scenario === "changed since publish" ? heldAppOf(app(true)) : undefined;
			for (let pass = 0; pass < 2; pass++) {
				const result = readHqApp(await inputFor(body, held ? { held } : {}));
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				expect(result.defects).toEqual([]);
				const read = result.draft.doc;
				if (held) held = heldAppOf(read);
				for (const name of properties) {
					const property = propertiesOf(read, "patient")?.find(
						(one) => one.name === name,
					);
					expect(property).toBeDefined();
					expect(property?.data_type).toBeUndefined();
				}
				expect(
					read.modules[read.moduleOrder[0]].caseListConfig?.searchInputs,
				).toMatchObject(
					pairs.map(({ date }) => ({
						property: date,
						type: "date-range",
						matching: "project-space",
					})),
				);
				const field = (id: string) =>
					Object.values(read.fields).find((item) => item.id === id);
				expect(field("copy_count_to_due")).toMatchObject({
					calculate: { term: { property: "count" } },
				});
				expect(field("copy_due_to_count")).toMatchObject({
					default_value: { term: { property: "due" } },
				});
				body = exportedBody(read);
				expect(body.modules).toMatchObject([
					{
						case_details: {
							short: {
								sort_elements: pairs.map(({ number }) => ({
									type: "int",
									field: number,
								})),
							},
						},
					},
				]);
			}
		},
	);

	// Neither destination is available until the case type expressions bind.
	// At that point a date-range prompt or sort has already suggested a date.
	it.each([
		["create", "plain list"],
		["create", "date-range Search"],
		["create", "date sort"],
		["retype", "plain list"],
		["retype", "date-range Search"],
	] as const)(
		"keeps calculated case writes together when a %s chooses the type (%s)",
		async (change, use) => {
			const search = use === "date-range Search";
			const forms = [testUuid("save-day"), testUuid("save-note")];
			const values = [
				today(),
				concat(term(literal("n")), term(literal("ote"))),
			];
			const doc = buildDoc(
				{
					caseTypes: ["patient", "visit"].map((name) => ({
						name,
						properties: [{ name: "due", label: "Due" }],
					})),
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							...(search && { caseSearchConfig: {} }),
							caseListConfig: {
								...caseListConfigOf([
									plainColumn(testUuid("due-column"), "due", "Due", {
										...(use === "date sort" && { sort: columnSort("asc", 0) }),
									}),
								]),
								searchInputs: search ? [dueSearch] : [],
							},
							forms: forms.map((uuid, index) => ({
								uuid,
								name: index === 0 ? "Record date" : "Record note",
								type: "followup" as const,
								fields: [f({ kind: "text", id: "name" })],
							})),
						},
						{
							name: "Visits",
							caseType: "visit",
							caseListConfig: caseListConfigOf([
								plainColumn(testUuid("visit-name"), "case_name", "Name"),
							]),
							forms: [
								{
									name: "Check",
									type: "followup",
									fields: [f({ kind: "text", id: "reason" })],
								},
							],
						},
					],
				},
				(draft) => {
					for (const [index, form] of forms.entries()) {
						const answer = term(formField(draft.fieldOrder[form][0]));
						const destination = ifExpr(
							eq(answer, literal("visit")),
							term(literal("visit")),
							term(literal("patient")),
						);
						const save = {
							uuid: testUuid(`save-due-${index}`),
							id: "save_due",
							writes: [{ property: "due", value: values[index] }],
						};
						draft.forms[form].caseOperations = [
							index === 1 && change === "retype"
								? {
										...save,
										action: "update",
										caseType: "patient",
										target: { kind: "session" },
										retypeExpression: destination,
									}
								: {
										...save,
										action: "create",
										caseType: "",
										target: { kind: "new" },
										name: answer,
										typeExpression: destination,
									},
						];
					}
				},
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const body = exportedBody(doc);
			if (use === "date sort") {
				const [menu] = body.modules as {
					case_details: { short: { sort_elements: { type: string }[] } };
				}[];
				menu.case_details.short.sort_elements[0].type = "date";
			}
			const first = readHqApp(await inputFor(body));
			if (first.kind !== "read")
				throw new Error(JSON.stringify(first.findings));
			expect(first.defects).toEqual([]);
			const read = first.draft.doc;
			for (const type of ["patient", "visit"])
				expect(
					propertiesOf(read, type)?.find(({ name }) => name === "due")
						?.data_type,
				).toBe("text");
			for (const [index, uuid] of read.formOrder[read.moduleOrder[0]].entries())
				expect(read.forms[uuid].caseOperations).toContainEqual(
					expect.objectContaining({
						...(index === 1 && change === "retype"
							? { retypeExpression: expect.objectContaining({ kind: "if" }) }
							: { typeExpression: expect.objectContaining({ kind: "if" }) }),
						writes: [{ property: "due", value: values[index] }],
					}),
				);
			if (search)
				expect(
					read.modules[read.moduleOrder[0]].caseListConfig?.searchInputs,
				).toMatchObject([
					{ property: "due", type: "date-range", matching: "project-space" },
				]);
			const published = servedExport(read);
			if (use === "date sort")
				expect(published.body.modules).toMatchObject([
					{ case_details: { short: { sort_elements: [{ type: "plain" }] } } },
					expect.anything(),
				]);
			const back = readHqApp(await readBackInput(read, published));
			if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
			expect(back.defects).toEqual([]);
			expect(
				readBackDifferences(read, { doc: back.draft.doc, choices: null }),
			).toEqual([]);
		},
	);

	it.each(["search", "filter", "numeric sort", "date sort"] as const)(
		"keeps both hidden answers as text when a %s suggests another type",
		async (use) => {
			const sorted = use === "numeric sort" || use === "date sort";
			const number = use === "numeric sort" || use === "filter";
			const doc = buildDoc({
				caseTypes: [
					{ name: "patient", properties: [{ name: "due", label: "Due" }] },
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						...(use === "search" && { caseSearchConfig: {} }),
						caseListConfig: {
							...caseListConfigOf([
								plainColumn(
									testUuid("due-column"),
									"due",
									"Due",
									sorted
										? {
												sort: columnSort(
													"asc",
													0,
													undefined,
													undefined,
													number ? "integer" : undefined,
												),
											}
										: {},
								),
							]),
							searchInputs: use === "search" ? [dueSearch] : [],
						},
						forms: followups("patient", [
							number ? "1 + 2" : "today()",
							"concat('a', 'b')",
						]),
					},
				],
			});
			let body = exportedBody(doc);
			const short = (source: typeof body) =>
				(
					source.modules as {
						case_details: {
							short: {
								filter: string;
								sort_elements: { type: string }[];
							};
						};
					}[]
				)[0].case_details.short;
			if (use === "filter") short(body).filter = "due = 18";
			if (use === "date sort") short(body).sort_elements[0].type = "date";
			if (use === "numeric sort")
				expect(short(body).sort_elements[0].type).toBe("int");
			for (let pass = 0; pass < 2; pass++) {
				const result = readHqApp(await inputFor(body));
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				expect(result.defects).toEqual([]);
				const read = result.draft.doc;
				expect(
					propertiesOf(read, "patient")?.find(({ name }) => name === "due")
						?.data_type,
				).toBe("text");
				const list = read.modules[read.moduleOrder[0]].caseListConfig;
				if (use === "search")
					expect(list?.searchInputs).toMatchObject([
						{
							kind: "simple",
							type: "date-range",
							property: "due",
							matching: "project-space",
						},
					]);
				if (use === "filter")
					expect(list?.filter).toEqual(eq(prop("patient", "due"), literal(18)));
				body = exportedBody(read);
				if (sorted)
					expect(short(body).sort_elements[0].type).toBe(
						number ? "int" : "plain",
					);
			}
		},
	);

	it.each([
		{ search: false, copies: false },
		{ search: true, copies: false },
		{ search: false, copies: true },
		{ search: true, copies: true },
	])(
		"types local writers from values carried by a type change (Search $search, copies both ways $copies)",
		async ({ search, copies }) => {
			const form = testUuid("change-patient");
			const create = testUuid("create-patient");
			const answers = ["amount", "comment", "due"];
			const copy = copyFor("visit");
			const archive = testUuid("archive-visit");
			const note = testUuid("archive-note");
			const doc = buildDoc(
				{
					caseTypes: ["patient", "visit", ...(copies ? ["archived"] : [])].map(
						(name) => ({
							name,
							properties: [...answers, "outcome"].map((property) => ({
								name: property,
								label: property,
							})),
						}),
					),
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							forms: [
								{
									uuid: form,
									name: "Record visit",
									type: "followup",
									fields: [
										f({ kind: "int", id: "amount", uuid: testUuid("amount") }),
										f({
											kind: "text",
											id: "comment",
											uuid: testUuid("comment"),
										}),
										f({ kind: "date", id: "due", uuid: testUuid("due") }),
									],
								},
							],
						},
						{
							name: "Visits",
							caseType: "visit",
							...(search && { caseSearchConfig: {} }),
							caseListConfig: {
								...caseListConfigOf([
									plainColumn(testUuid("visit-name"), "case_name", "Name"),
								]),
								searchInputs: search ? [dueSearch] : [],
							},
							forms: copies
								? [
										copy("amount", "amount"),
										copy("due", "due"),
										copy("due", "amount"),
										copy("amount", "due", true),
										{
											name: "Archive visit",
											uuid: archive,
											type: "followup",
											fields: [
												f({ kind: "text", id: "archive_note", uuid: note }),
											],
										},
									]
								: followups("visit", ["#visit/amount", "#visit/comment"]),
						},
					],
				},
				(draft) => {
					const comment = term(formField(testUuid("comment")));
					draft.forms[form].caseOperations = [
						{
							uuid: testUuid("own-patient"),
							id: "patient",
							action: "own",
							writes: [{ property: "outcome", value: comment }],
						},
						{
							uuid: create,
							id: "mk",
							action: "create",
							caseType: "patient",
							target: { kind: "new" },
							name: comment,
							writes: answers.map((property) => ({
								property,
								value: term(formField(testUuid(property))),
							})),
						},
						{
							uuid: testUuid("change-to-visit"),
							id: "again",
							action: "update",
							caseType: "patient",
							target: { kind: "op", opUuid: create },
							retype: "visit",
							writes: [{ property: "outcome", value: comment }],
						},
					];
					if (copies) {
						const made = testUuid("create-visit");
						const value = term(formField(note));
						draft.forms[archive].caseOperations = [
							{
								uuid: testUuid("own-visit"),
								id: "visit",
								action: "own",
								writes: [{ property: "outcome", value }],
							},
							{
								uuid: made,
								id: "mk",
								action: "create",
								caseType: "visit",
								target: { kind: "new" },
								name: value,
							},
							{
								uuid: testUuid("change-to-archive"),
								id: "again",
								action: "update",
								caseType: "visit",
								target: { kind: "op", opUuid: made },
								retype: "archived",
								writes: [{ property: "outcome", value }],
							},
						];
					}
				},
			);
			let body = exportedBody(doc);
			for (let pass = 0; pass < 2; pass++) {
				const result = readHqApp(await inputFor(body));
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				expect(result.defects).toEqual([]);
				const read = result.draft.doc;
				const typeOf = (type: string, property: string) =>
					propertiesOf(read, type)?.find(({ name }) => name === property)
						?.data_type;
				expect(typeOf("patient", "due")).toBe("date");
				expect(typeOf("patient", "amount")).toBe("int");
				if (copies) {
					for (const type of ["visit", "archived"]) {
						expect(typeOf(type, "comment")).toBe("text");
						for (const name of ["amount", "due"]) {
							expect(
								propertiesOf(read, type)?.some((entry) => entry.name === name),
							).toBe(true);
							expect(typeOf(type, name)).toBeUndefined();
						}
					}
					if (search)
						expect(
							read.modules[read.moduleOrder[1]].caseListConfig?.searchInputs,
						).toMatchObject([
							{
								property: "due",
								type: "date-range",
								matching: "project-space",
							},
						]);
				} else {
					expect(typeOf("visit", "comment")).toBe("text");
					expect(typeOf("visit", "amount")).toBe("int");
					expect(typeOf("visit", "due")).toBe("text");
				}
				body = exportedBody(read);
			}
		},
	);
});

describe("a Hidden Value bound as a date and time", () => {
	function instantWithNote() {
		const review = testUuid("review");
		const note = concat(term(literal("n")), term(literal("ote")));
		const source = hiddenSeen("now()", {
			uuid: review,
			name: "Review",
			type: "followup",
			fields: [f({ kind: "text", id: "reason", label: "Reason" })],
		});
		const doc = produce(source, (draft) => {
			const seen = Object.values(draft.fields).find(({ id }) => id === "seen");
			const property = draft.caseTypes?.[0].properties.find(
				({ name }) => name === "seen_at",
			);
			if (seen?.kind !== "hidden" || !property)
				throw new Error("Expected a saved Hidden Value.");
			seen.answerType = "datetime";
			delete property.data_type;
			draft.forms[review].caseOperations?.push({
				uuid: testUuid("save-note"),
				id: "save_note",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [{ property: "seen_at", value: note }],
			});
		});
		return { doc, note };
	}

	it("joins an instant with a calculated Save to Case update on first import and readback", async () => {
		const { doc, note } = instantWithNote();
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const first = readHqApp(await inputFor(exportedBody(doc)));
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		expect(first.defects).toEqual([]);
		const read = first.draft.doc;
		const seen = Object.values(read.fields).find(({ id }) => id === "seen");
		expect(seen).toMatchObject({
			kind: "hidden",
			answerType: "datetime",
			calculate: { kind: "now" },
		});
		expect(
			effectiveCaseTypes(read)[0].properties.find(
				({ name }) => name === "seen_at",
			)?.data_type,
		).toBe("text");
		expect(
			knownCaseTypesOf(read).declaredTypeOf("patient", "seen_at"),
		).toBeUndefined();
		const [visit, followup] = read.formOrder[read.moduleOrder[0]];
		const wire = planFormCaseWire(read, visit);
		if (wire.kind !== "basic") throw new Error("Expected a Basic visit.");
		expect(wire.actions.update_case.update.seen_at?.question_path).toBe(
			"/data/nova_datetime_seen",
		);
		expect(read.forms[followup].caseOperations).toContainEqual(
			expect.objectContaining({
				action: "update",
				placement: expect.objectContaining({ kind: "save-to-case" }),
				writes: [{ property: "seen_at", value: note }],
			}),
		);
		const published = servedExport(read);
		const back = readHqApp(await readBackInput(read, published));
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(back.defects).toEqual([]);
		expect(
			readBackDifferences(read, { doc: back.draft.doc, choices: null }),
		).toEqual([]);
	});

	const snapshot = (answer: Uuid, seen: Uuid) =>
		ifExpr(
			eq(term(formField(answer)), literal("yes")),
			term(formField(seen)),
			now(),
		);

	function visitWithSnapshot() {
		return produce(instantWithNote().doc, (draft) => {
			const [visit] = draft.formOrder[draft.moduleOrder[0]];
			const [seen] = draft.fieldOrder[visit];
			const answer = testUuid("use-seen");
			addFixtureField(draft, visit, {
				uuid: answer,
				id: "answer",
				kind: "text",
				label: proseText("Use the visit time?"),
			});
			draft.caseTypes?.[0].properties.push({
				name: "snapshot",
				label: proseText("Snapshot"),
			});
			draft.forms[visit].caseOperations?.push({
				uuid: testUuid("take-snapshot"),
				id: "take_snapshot",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [{ property: "snapshot", value: snapshot(answer, seen) }],
			});
		});
	}

	it("keeps the instant when a second calculation saves a snapshot", async () => {
		const doc = visitWithSnapshot();
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const first = readHqApp(await inputFor(exportedBody(doc)));
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		expect(first.defects).toEqual([]);
		const read = first.draft.doc;
		const [visit] = read.formOrder[read.moduleOrder[0]];
		const [seen, answer] = read.fieldOrder[visit];
		expect(read.fields[seen]).toMatchObject({
			id: "seen",
			kind: "hidden",
			answerType: "datetime",
		});
		expect(read.forms[visit].caseOperations).toContainEqual(
			expect.objectContaining({
				placement: expect.objectContaining({ kind: "save-to-case" }),
				writes: [{ property: "snapshot", value: snapshot(answer, seen) }],
			}),
		);
		expect(effectiveCaseTypes(read)[0].properties).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "seen_at", data_type: "text" }),
				expect.objectContaining({ name: "snapshot", data_type: "datetime" }),
			]),
		);
		const back = readHqApp(await readBackInput(read, servedExport(read)));
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(back.defects).toEqual([]);
		expect(
			readBackDifferences(read, { doc: back.draft.doc, choices: null }),
		).toEqual([]);
	});

	it("keeps a declared snapshot time when the Hidden Value calculates today", async () => {
		// Start with the placements and catalog adopted from HQ. The
		// subsequent edit must preserve the clock across a matched reading.
		const first = readHqApp(await inputFor(exportedBody(visitWithSnapshot())));
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		const doc = produce(first.draft.doc, (draft) => {
			const [visit] = draft.formOrder[draft.moduleOrder[0]];
			const [seen, answer] = draft.fieldOrder[visit];
			const clock = draft.fields[seen];
			const choice = draft.fields[answer];
			const property = draft.caseTypes?.[0].properties.find(
				({ name }) => name === "snapshot",
			);
			if (clock.kind !== "hidden" || choice.kind !== "text" || !property)
				throw new Error("Expected a visit with a saved snapshot.");
			clock.calculate = today();
			choice.label = proseText("Use the start of the day?");
			property.data_type = "datetime";
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const back = readHqApp(await readBackInput(doc, servedExport(doc)));
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(back.defects).toEqual([]);
		expect(
			knownCaseTypesOf(back.draft.doc).declaredTypeOf("patient", "snapshot"),
		).toBe("datetime");
		expect(
			readBackDifferences(doc, { doc: back.draft.doc, choices: null }),
		).toEqual([]);
	});

	it("keeps an intermediate clock in a snapshot without a direct case write", async () => {
		const doc = produce(visitWithSnapshot(), (draft) => {
			const [visit] = draft.formOrder[draft.moduleOrder[0]];
			const own = draft.forms[visit].caseOperations?.find(
				({ action }) => action === "own",
			);
			if (!own) throw new Error("Expected a patient update.");
			delete own.writes;
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const first = readHqApp(await inputFor(exportedBody(doc)));
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		expect(first.defects).toEqual([]);
		const read = first.draft.doc;
		const [visit] = read.formOrder[read.moduleOrder[0]];
		const [seen, answer] = read.fieldOrder[visit];
		expect(read.fields[seen]).toMatchObject({
			id: "seen",
			answerType: "datetime",
			calculate: now(),
		});
		expect(read.forms[visit].caseOperations).toContainEqual(
			expect.objectContaining({
				writes: [{ property: "snapshot", value: snapshot(answer, seen) }],
			}),
		);
		expect(effectiveCaseTypes(read)[0].properties).toContainEqual(
			expect.objectContaining({ name: "snapshot", data_type: "datetime" }),
		);
	});

	function namedVisit() {
		return produce(hiddenSeen("now()"), (draft) => {
			const [visit] = draft.formOrder[draft.moduleOrder[0]];
			const [seen] = draft.fieldOrder[visit];
			draft.caseTypes?.push({ name: "visit", properties: [] });
			draft.forms[visit].caseOperations?.push({
				uuid: testUuid("clock-named-visit"),
				id: "new_visit",
				action: "create",
				caseType: "visit",
				target: { kind: "new" },
				name: term(formField(seen)),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "new_visit"],
				},
			});
		});
	}

	it("saves the same Hidden Value as a case name and a timestamp", async () => {
		const doc = namedVisit();
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const first = readHqApp(await inputFor(exportedBody(doc)));
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		expect(first.defects).toEqual([]);
		const read = first.draft.doc;
		const [visit] = read.formOrder[read.moduleOrder[0]];
		const [seen] = read.fieldOrder[visit];
		const value = term(formField(seen));
		expect(read.forms[visit].caseOperations).toMatchObject([
			{ action: "own", writes: [{ property: "seen_at", value }] },
			{ action: "create", caseType: "visit", name: value },
		]);
		expect(effectiveCaseTypes(read)[0].properties).toContainEqual(
			expect.objectContaining({ name: "seen_at", data_type: "datetime" }),
		);
		const back = readHqApp(await readBackInput(read, servedExport(read)));
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(back.defects).toEqual([]);
		expect(
			readBackDifferences(read, { doc: back.draft.doc, choices: null }),
		).toEqual([]);
	});

	it("refuses a calculated timestamp used as the case name", async () => {
		const body = exportedBody(namedVisit(), {
			xml: (xml) =>
				xml.replace(
					/(nodeset="\/data\/nova_operations\/new_visit\/case\/create\/case_name" calculate=")[^"]*"/,
					'$1now()"',
				),
		});
		const result = readHqApp(await inputFor(body));
		if (result.kind !== "account") throw new Error("Expected a name refusal.");
		expect(result.findings).toContainEqual(
			expect.objectContaining({
				subject: "save-to-case",
				detail: { name: "calculate", reason: "expected-value" },
				place: expect.objectContaining({ path: "nova_operations/new_visit" }),
			}),
		);
	});

	it("types the property it alone writes from its bind, where its value gives no type", async () => {
		const doc = hiddenSeen("#patient/seen_at");
		const outcome = readHqApp(await inputFor(exportedBody(doc)));
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		const seen = outcome.draft.doc.caseTypes
			?.find((type) => type.name === "patient")
			?.properties.find((one) => one.name === "seen_at");
		expect(seen?.data_type).toBe("datetime");
		expect(plain(outcome.draft.doc.caseTypes)).toEqual(
			plain(catalogAsRead(doc)),
		);
	});

	it("declares nothing where its value types the property, and the document's type where it is told it", async () => {
		const doc = hiddenSeen("now()");
		const first = readHqApp(await inputFor(exportedBody(doc)));
		expect(first.kind === "account" ? first.findings : []).toEqual([]);
		if (first.kind !== "read") throw new Error("The export did not read.");
		const seen = first.draft.doc.caseTypes
			?.find((type) => type.name === "patient")
			?.properties.find((one) => one.name === "seen_at");
		expect(seen).toBeDefined();
		expect(seen?.data_type).toBeUndefined();
		const told = readHqApp(
			await inputFor(exportedBody(doc), {
				held: heldAppOf(doc),
			}),
		);
		expect(told.kind === "account" ? told.findings : []).toEqual([]);
		if (told.kind !== "read") throw new Error("The export did not read.");
		expect(plain(told.draft.doc.caseTypes)).toEqual(plain(catalogAsRead(doc)));
		for (const { draft } of [first, told]) {
			const clock = Object.values(draft.doc.fields).find(
				({ id }) => id === "seen",
			);
			if (clock?.kind !== "hidden") throw new Error("Expected a Hidden Value.");
			expect(clock.answerType).toBeUndefined();
		}
	});
});

describe("noteProperty", () => {
	it("places a property in name order, once, and leaves out a standard one and an unknown type", () => {
		const catalog: NonNullable<BlueprintDoc["caseTypes"]> = [
			{ name: "patient", properties: [] },
		];
		noteProperty(catalog, "patient", "weight");
		noteProperty(catalog, "patient", "age");
		noteProperty(catalog, "patient", "weight");
		noteProperty(catalog, "patient", "case_name");
		noteProperty(catalog, "household", "size");
		expect(catalog).toEqual([
			{
				name: "patient",
				properties: [
					{ name: "age", label: proseText("age") },
					{ name: "weight", label: proseText("weight") },
				],
			},
		]);
	});
});

/**
 * A simple Search field that reads a property of a related case. Contract:
 * the property is a property of the case type the field's relation reaches,
 * which the search's own filter prints a read of, so the canonical catalog
 * names it there, as the reading does, with the type a date field's
 * derivation prints by. The plausible failures: the canonical catalog left
 * without the property while a reading of the export holds it, so the
 * document and its reading never compare equal; and a date field's related
 * property left untyped, so the canonical member cannot be printed at all.
 */
describe("a Search field that reads a related case", () => {
	/** A patient menu whose Search field reads the household's `village`,
	 *  a text field, or a date field over a property of `dataType`. */
	function villageSearch(dataType?: "date" | "datetime"): BlueprintDoc {
		return buildDoc({
			caseTypes: [
				{
					name: "household",
					properties: [
						{
							name: "village",
							label: proseText("Village"),
							...(dataType !== undefined && { data_type: dataType }),
						},
					],
				},
				{
					name: "patient",
					parent_type: "household",
					relationship: "child",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
			modules: [
				{
					uuid: testUuid("village-menu"),
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						...caseListConfigOf([
							plainColumn(testUuid("village-name"), "case_name", "Name"),
						]),
						searchInputs: [
							{
								uuid: testUuid("village-input"),
								name: "village",
								label: "Village",
								kind: "simple",
								type: dataType === undefined ? "text" : "date",
								property: "village",
								via: ancestorPath(relationStep("parent", "household")),
							},
						],
					},
					caseSearchConfig: {},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
	}

	/** The canonical member of `doc` holds `village` as `expected` states it,
	 *  the gate admits it, both print one export, and a whole reading of the
	 *  export gives the canonical catalog with no finding. */
	async function holdsAsRead(
		doc: BlueprintDoc,
		expected: NonNullable<BlueprintDoc["caseTypes"]>[number]["properties"],
	) {
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const canonical = READER_CANONICAL_CHOICES.reduce(
			(current, choice) => choice.apply(current),
			doc,
		);
		expect(
			canonical.caseTypes?.find((type) => type.name === "household")
				?.properties,
		).toEqual(expected);
		expect(runValidation(canonical, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(expandDoc(canonical)).toEqual(expandDoc(doc));
		const outcome = readHqApp(
			await inputFor(exportedBody(doc), {
				held: heldAppOf(doc),
			}),
		);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		expect(plain(outcome.draft.doc.caseTypes ?? null)).toEqual(
			plain(canonical.caseTypes ?? null),
		);
	}

	it("names the property on the type the relation reaches, as a reading of the export does", async () => {
		// The label reaches no export, so the canonical member labels the
		// property by its name.
		await holdsAsRead(villageSearch(), [
			{ name: "village", label: proseText("village") },
		]);
	});

	// A date field's derivation prints the boundaries the related property's
	// type gives (`dateSearch.ts::exactDateSearchPredicate`), so the canonical
	// member keeps that type, which a reading declares too.
	it.each(["date", "datetime"] as const)(
		"keeps the %s type of the related property a date field reads",
		async (dataType) => {
			await holdsAsRead(villageSearch(dataType), [
				{ name: "village", label: proseText("village"), data_type: dataType },
			]);
		},
	);
});

describe("case properties retained through changes of type", () => {
	it.each([
		"same-block",
		"later-guard",
		"guard-calculation",
		"skipped-type",
		"create-on-selected-id",
	] as const)(
		"carries any selectable case through a guarded type change (%s)",
		(mode) => {
			const uuid = testUuid("selected-retype");
			const answer = testUuid("selected-retype-answer");
			const built = buildDoc({
				appName: "Transfers",
				caseTypes: [
					{
						name: "household",
						properties: [
							{ name: "members", label: "Members", data_type: "int" },
						],
					},
					{
						name: "clinic",
						properties: [
							{ name: "region", label: "Region", data_type: "text" },
						],
					},
					{
						name: "temporary",
						properties: [
							{ name: "opened", label: "Opened", data_type: "date" },
						],
					},
					{ name: "archive", properties: [] },
					{ name: "draft", properties: [] },
					{ name: "filed", properties: [] },
				],
				modules: [
					{
						name: "Review cases",
						caseType: "household",
						caseListConfig: {
							...caseListConfigOf([]),
							additionalCaseTypes: ["clinic"],
						},
						forms: [
							{
								uuid,
								name: "Archive",
								type: "followup",
								fields: [
									f({ kind: "text", id: "requested_type", uuid: answer }),
								],
							},
						],
					},
				],
			});
			const retype = {
				uuid: testUuid("selected-retype-operation"),
				id: "archive",
				action: "update",
				caseType: "household",
				target: { kind: "session" },
				retypeExpression: term(formField(answer)),
				rename: term(literal("Archived")),
				writes: [{ property: "quantity", value: term(literal(7)) }],
				placement: {
					kind: "save-to-case",
					path: ["archive"],
					fixedRetypeGuardType: "archive",
				},
			} satisfies CaseOperation;
			const {
				placement: _guard,
				rename: _name,
				retypeExpression: _expression,
				...other
			} = retype;
			const doc = editDoc(built, (doc) => {
				doc.forms[uuid].caseOperations = [
					...(mode === "later-guard"
						? [
								{
									...other,
									id: "request_type",
									retypeExpression: retype.retypeExpression,
								},
							]
						: []),
					mode === "create-on-selected-id"
						? {
								...other,
								action: "create",
								caseType: "draft",
								name: retype.rename,
								target: {
									kind: "new",
									expr: term({
										kind: "session-datum",
										datum: {
											kind: "selected-case",
											module: doc.moduleOrder[0],
										},
									}),
								},
								placement: retype.placement,
							}
						: mode === "later-guard"
							? {
									...other,
									uuid: testUuid("later-guard"),
									rename: retype.rename,
									placement: retype.placement,
								}
							: mode === "guard-calculation"
								? {
										...other,
										rename: retype.rename,
										placement: { kind: "save-to-case", path: ["archive"] },
										guardTypeExpressions: [
											{
												guard: "text",
												value: ifExpr(
													eq(formField(answer), literal("promote")),
													term(literal("archive")),
													term(literal("household")),
												),
											},
										],
									}
								: mode === "skipped-type"
									? {
											...retype,
											writes: [],
											retypeCondition: eq(
												formField(answer),
												literal("promote"),
											),
											placement: {
												kind: "save-to-case",
												path: ["archive"],
												skippedRetypeGuardType: "archive",
											},
										}
									: retype,
					{
						uuid: testUuid("new-guarded-type"),
						id: "filed",
						action: "create",
						caseType: "draft",
						target: { kind: "new" },
						name: term(literal("File")),
						writes: [{ property: "label", value: term(literal("Filed")) }],
						links: [
							{
								identifier: "parent",
								targetType: "household",
								target: { kind: "session" },
								relationship: "child",
							},
						],
						placement: {
							kind: "save-to-case",
							path: ["filed"],
							fixedGuardTypes: { type: "temporary", text: "filed" },
						},
					},
				];
			});
			const projected = carryRetypedProperties(doc);
			const properties = (type: string) =>
				projected.caseTypes?.find(({ name }) => name === type)?.properties;
			expect(properties("archive")).toEqual([
				expect.objectContaining({ name: "members", data_type: "int" }),
				...(mode === "skipped-type"
					? []
					: [expect.objectContaining({ name: "quantity", data_type: "int" })]),
				expect.objectContaining({ name: "region", data_type: "text" }),
			]);
			expect(properties("filed")).toEqual([
				expect.objectContaining({ name: "label", data_type: "text" }),
			]);
		},
	);

	it.each([false, true])(
		"joins the properties of every possible source type through a chain (reverse %s)",
		(reverse) => {
			const uuid = testUuid("retype-projection");
			const field = testUuid("retype-projection-branch");
			const built = buildDoc({
				appName: "Case type changes",
				caseTypes: [
					{
						name: "from_text",
						properties: [
							{ name: "value", label: "Value", data_type: "text" },
							{ name: "handoff", label: "Handoff", data_type: "date" },
						],
					},
					{
						name: "from_count",
						properties: [{ name: "value", label: "Value", data_type: "int" }],
					},
					{ name: "merged", properties: [] },
					{ name: "alternate", properties: [] },
					{
						name: "archive",
						properties: [{ name: "handoff", label: "Handoff" }],
					},
					{
						name: "written",
						properties: [
							{ name: "value", label: "Value", data_type: "decimal" },
						],
					},
					{ name: "skipped", properties: [] },
					{ name: "copied", properties: [] },
					{ name: "stored", properties: [] },
				],
				modules: [
					{
						name: "Transfers",
						forms: [
							{
								uuid,
								name: "Transfer",
								type: "survey",
								fields: [f({ kind: "text", id: "branch", uuid: field })],
							},
						],
					},
				],
			});
			const change = (
				source: string,
				to: string,
			): CaseOperation & { action: "update" } => ({
				uuid: testUuid(`${source}-${to}`),
				id: `move_${source}_${to}`,
				action: "update",
				caseType: source,
				target: { kind: "expression", expr: term(literal(`${source}-case`)) },
				retype: to,
			});
			const { retype: _textRetype, ...text } = change("from_text", "merged");
			const { retype: _chainRetype, ...chain } = change("merged", "archive");
			const operations: CaseOperation[] = [
				{
					...text,
					retypeExpression: ifExpr(
						eq(formField(field), literal("merge")),
						term(literal("merged")),
						term(literal("alternate")),
					),
				},
				change("from_count", "merged"),
				{
					...chain,
					placement: {
						kind: "save-to-case",
						path: ["move"],
						fixedRetypeGuardType: "archive",
					},
					rename: term(literal("Recorded case")),
				},
				change("merged", "written"),
				{ ...change("from_text", "skipped"), condition: matchNone() },
				{
					...change("from_text", "copied"),
					writes: [
						{ property: "copied_date", value: term(prop("merged", "handoff")) },
					],
				},
				change("copied", "stored"),
			];
			const doc = editDoc(built, (doc) => {
				doc.forms[uuid].caseOperations = reverse
					? operations.toReversed()
					: operations;
			});
			const catalog = carryRetypedProperties(doc).caseTypes;
			const props = (type: string) =>
				catalog
					?.find(({ name }) => name === type)
					?.properties.map(({ name, data_type }) => [name, data_type]);
			expect(props("merged")).toEqual([
				["handoff", "date"],
				["value", "text"],
			]);
			expect(props("alternate")).toEqual([
				["handoff", "date"],
				["value", "text"],
			]);
			expect(props("archive")).toEqual([
				["handoff", "date"],
				["value", "text"],
			]);
			expect(props("written")).toEqual([
				["handoff", "date"],
				["value", "decimal"],
			]);
			expect(props("skipped")).toEqual([]);
			expect(props("stored")).toContainEqual(["copied_date", "date"]);
		},
	);
});
