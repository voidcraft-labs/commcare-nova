/**
 * A Save to Case block as CommCare HQ's form builder writes it, read.
 *
 * Contract: a block inside a repeat whose value reads an answer of the same
 * repeat by its absolute path, `/data/r/j`, the form builder's own spelling
 * (Vellum `tests/static/saveToCase/update_property.xml`: `calculate="/data/name"`
 * beside `vellum:calculate="#form/name"`), reads as the same operation Nova's
 * own print of the block gives, with no finding and no defect: Core resolves
 * the absolute path in the block's own entry, as it resolves Nova's
 * `current()` path. The stored value is the plain read of the answer, which
 * Nova prints from `current()`, so the reading's export is Nova's own export
 * byte for byte and reads back to the same document.
 *
 * The plausible failures: the slot held by the expression stage and the block
 * then refused as outside Nova's shape, because the block's comparison held
 * the source's text to Nova's print of it (what the reader did before), the
 * read held as a read of another entry of the repeat, or stored with a
 * spelling that prints the absolute path back.
 *
 * The builder also writes the create's name bare (`/data/r/k`), where Nova
 * writes every create's name inside its trim: CommCare HQ stores a name as
 * submitted, so that block is one Nova does not write, and it stays out as
 * outside Nova's own block shape, once, at the block, never as a defect.
 *
 * A save in the form builder of every Save to Case shape Nova writes respells
 * what no runtime reads otherwise: a `vellum:ref` or `vellum:nodeset` on each
 * group and repeat, a `vellum:jr__count` on a keyed create's repeat, and a
 * bind holding only its path on each group and repeat with none and on a
 * close-only block's `case/close` (Core binds such a node its defaults). Each
 * form reads as Nova's own export reads, with no finding and no defect. The
 * plausible failures: a shadow on a block's control claimed twice, which
 * stands as `unrecognized` at the form, and a bind that does nothing read as
 * a difference from Nova's block, which keeps every block out.
 */
import { Element, isTag } from "domhandler";
import { appendChild } from "domutils";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { committed } from "@/lib/deployment/hqChanges/__tests__/hqChangeReadings";
import {
	acceptanceInput,
	readingInput,
} from "@/lib/deployment/reading/__tests__/acceptanceInput";
import {
	servedSource,
	unsummarized,
} from "@/lib/deployment/reading/__tests__/servedReading";
import { acceptReading } from "@/lib/deployment/reading/acceptance";
import { type BlueprintDoc, effectiveCaseTypes, type Uuid } from "@/lib/domain";
import {
	arith,
	formField,
	ifExpr,
	literal,
	qualifiedLiteral,
	slotContext,
	term,
} from "@/lib/domain/expression";
import { expressionSlotValue } from "@/lib/domain/referenceSlots";
import { saveToCaseShapesApp } from "@/proof/targeted/documents/saveToCaseShapes";
import { serializeXml } from "../../../serializeXml";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { parseXml } from "../../../xmlParse";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { canonicalExpression } from "../../expressions/canonical";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "./heldReading";

const id = (key: string) => testUuid(`builder-block-in-repeat-${key}`);
const MAKE = id("make");
const FORM = id("form");

/** A survey whose repeat `r` makes a clinic case in each row, named by the
 *  row's `k` and saving its `j`. */
function clinicsInARepeat(): BlueprintDoc {
	return buildDoc(
		{
			appId: "app-1",
			appName: "Clinics",
			caseTypes: [
				{
					name: "clinic",
					properties: [{ name: "clinic_name", label: "Clinic name" }],
				},
			],
			modules: [
				{
					uuid: id("menu"),
					name: "Survey",
					forms: [
						{
							uuid: FORM,
							name: "Survey",
							type: "survey",
							fields: [
								f({
									kind: "repeat",
									uuid: id("r"),
									id: "r",
									label: "Clinics",
									repeat_mode: "user_controlled",
									children: [
										f({ kind: "text", uuid: id("k"), id: "k", label: "Kind" }),
										f({ kind: "text", uuid: id("j"), id: "j", label: "Name" }),
									],
								}),
							],
						},
					],
				},
			],
		},
		(built) => {
			built.forms[FORM] = {
				...built.forms[FORM],
				caseOperations: [
					{
						uuid: MAKE,
						id: "make_clinic",
						action: "create",
						caseType: "clinic",
						target: { kind: "new" },
						name: term(formField(id("k"))),
						forEach: { repeat: id("r") },
						writes: [
							{ property: "clinic_name", value: term(formField(id("j"))) },
						],
					},
				],
			} as never;
		},
	);
}

/** Every element of a parsed source, in document order. */
function elementsOf(node: { children?: unknown[] }): Element[] {
	const all: Element[] = [];
	for (const child of (node.children ?? []) as Element[])
		if (isTag(child)) all.push(child, ...elementsOf(child));
	return all;
}

const UPDATE = "/case/update/clinic_name";
const NAME = "/case/create/case_name";

/** The form's source with each named bind of the block as the form builder
 *  writes it: the absolute path of the row's answer, and its `#form/` shadow. */
function writtenByTheBuilder(
	binds: Readonly<Record<string, string>>,
): (xml: string) => string {
	return (xml) => {
		const document = parseXml(xml);
		const all = elementsOf(document as { children?: unknown[] });
		for (const [nodeset, question] of Object.entries(binds)) {
			const bind = all.find(
				(one) => one.name === "bind" && one.attribs.nodeset?.endsWith(nodeset),
			);
			if (bind === undefined)
				throw new Error(`The form's source has no bind on ${nodeset}.`);
			bind.attribs.calculate = `/data/r/${question}`;
			bind.attribs["vellum:calculate"] = `#form/r/${question}`;
		}
		return serializeXml(document);
	};
}

function blockBind(document: ReturnType<typeof parseXml>, nodeset: string) {
	const bind = elementsOf(document).find(
		(one) => one.name === "bind" && one.attribs.nodeset?.endsWith(nodeset),
	);
	if (bind === undefined)
		throw new Error(`The form's source has no bind on ${nodeset}.`);
	return bind.attribs;
}

/** The value's bind of the one form of an export. */
function valueBind(
	body: Record<string, unknown>,
	nodeset = UPDATE,
): Record<string, string> {
	const [xml] = Object.values(body._attachments as Record<string, string>);
	return blockBind(parseXml(xml as string), nodeset);
}

async function readBody(doc: BlueprintDoc, body: Record<string, unknown>) {
	return readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				"app-1",
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
	);
}

it.each([
	["/data/k", "term", "/data/k"],
	["concat(/data/k, ' ')", "concat", "concat(/data/k, &apos; &apos;)"],
	["concat('Mrs ', /data/k)", "concat", "concat(&apos;Mrs &apos;, /data/k)"],
])(
	"keeps the bare case name %s from a standalone Survey",
	async (calculate, kind, wire) => {
		const doc = buildDoc(
			{
				appId: "app-1",
				appName: "Clinics",
				caseTypes: [{ name: "clinic", properties: [] }],
				modules: [
					{
						name: "Survey",
						forms: [
							{
								uuid: FORM,
								name: "Survey",
								type: "survey",
								fields: [
									f({ kind: "text", uuid: id("k"), id: "k", label: "Name" }),
								],
							},
						],
					},
				],
			},
			(built) => {
				built.forms[FORM] = {
					...built.forms[FORM],
					caseOperations: [
						{
							uuid: MAKE,
							id: "make_clinic",
							action: "create",
							caseType: "clinic",
							target: { kind: "new" },
							name: term(formField(id("k"))),
						},
					],
				} as never;
			},
		);
		const storedBody = exportedBody(doc, {
			xml(source) {
				const xml = parseXml(source);
				blockBind(xml, NAME).calculate = calculate;
				return serializeXml(xml);
			},
		});
		const result = await readBody(doc, storedBody);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.draft.doc.forms[FORM]?.caseOperations?.[0]).toMatchObject({
			action: "create",
			keepNameText: true,
			name: { kind },
		});
		const printed = exportedBody(result.draft.doc);
		const [xml] = Object.values(printed._attachments as Record<string, string>);
		expect(xml).toContain(`calculate="${wire}"`);
		const again = await readBody(doc, printed);
		if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
		expect(again.draft.doc.forms[FORM]?.caseOperations).toEqual(
			result.draft.doc.forms[FORM]?.caseOperations,
		);
	},
);

describe("a Save to Case calculation over form answers", () => {
	const calculations = {
		total: "/data/age + /data/amount",
		converted: "number(/data/amount)",
		explicit: "/data/age + number(/data/amount)",
		backwards: "/data/amount - /data/age",
		adjusted: "-number(/data/amount)",
		remainder: "/data/amount mod /data/weight",
		weighted: "(/data/age - number(/data/amount)) * /data/weight",
		ratio: "/data/age div /data/weight",
		adjustment: "number(/data/weight) - (/data/amount + 0.25)",
		from_hidden: "/data/amount + number(/data/hidden_count)",
		from_text: "number(/data/amount * (/data/extra + /data/amount))",
	};

	// Supply the formulas as stored source. No Nova expression or property
	// type from a held document can tell the reader how to bind them.
	function source(unknownAttribute = false) {
		const doc = buildDoc(
			{
				appName: "Visit totals",
				caseTypes: [
					{
						name: "visit",
						properties: Object.keys(calculations).map((name) => ({
							name,
							label: name,
						})),
					},
				],
				modules: [
					{
						name: "Visits",
						forms: [
							{
								uuid: FORM,
								name: "Visit",
								type: "survey",
								fields: [
									f({ uuid: id("age"), id: "age", kind: "int" }),
									f({ uuid: id("amount"), id: "amount", kind: "text" }),
									f({ id: "extra", kind: "text" }),
									f({ id: "weight", kind: "decimal" }),
									f({
										id: "hidden_count",
										kind: "hidden",
										calculate: "#form/age + 2",
									}),
								],
							},
						],
					},
				],
			},
			(built) => {
				built.forms[FORM].caseOperations = [
					{
						uuid: MAKE,
						id: "make_visit",
						action: "create",
						caseType: "visit",
						target: { kind: "new" },
						name: term(literal("Visit")),
						writes: [
							...Object.keys(calculations).map((property) => ({
								property,
								value: term(literal("pending")),
							})),
							// Keep both previously accepted sums under Nova's
							// generated fixed-column trim and length checks.
							{
								property: "external_id",
								value: arith(
									"+",
									term(formField(id("age"))),
									term(formField(id("amount"))),
								),
							},
							{
								property: "location_id",
								value: arith("+", term(formField(id("age"))), {
									kind: "call",
									fn: "number",
									args: [term(formField(id("amount")))],
								}),
							},
						],
					},
				];
			},
		);
		return exportedBody(doc, {
			xml(original) {
				const xml = parseXml(original);
				const elements = elementsOf(xml);
				for (const [property, calculate] of Object.entries(calculations)) {
					const bind = elements.find(
						(node) =>
							node.name === "bind" &&
							node.attribs.nodeset?.endsWith(`/case/update/${property}`),
					);
					if (!bind) throw new Error(`Missing ${property} bind.`);
					bind.attribs.calculate = calculate;
					if (unknownAttribute && property === "weighted")
						bind.attribs.unexpected = "true()";
				}
				return serializeXml(xml);
			},
		});
	}

	it("keeps each operand, conversion and group on the accepted document and its next export", async () => {
		const outcome = readHqApp(
			await inputFor(source(), { recordDialect: recordDialectRoundTrip }),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		const [form] = Object.values(doc.forms);
		const [operation] = form.caseOperations ?? [];
		expect(operation.action).toBe("create");
		const field = (name: string) => {
			const found = Object.values(doc.fields).find((one) => one.id === name);
			if (!found) throw new Error(`Missing ${name} question.`);
			return term(formField(found.uuid));
		};
		expect(
			operation.writes?.find((write) => write.property === "weighted")?.value,
		).toEqual(
			arith(
				"*",
				arith("-", field("age"), {
					kind: "call",
					fn: "number",
					args: [field("amount")],
				}),
				field("weight"),
			),
		);
		const visit = effectiveCaseTypes(doc).find((type) => type.name === "visit");
		const printed = exportedBody(doc);
		for (const [property, calculate] of Object.entries(calculations)) {
			const bind = valueBind(printed, `/case/update/${property}`);
			expect(bind.calculate, property).toBe(calculate);
			expect(bind.type, property).toBeUndefined();
			expect(
				visit?.properties.find((item) => item.name === property)?.data_type,
				property,
			).toBe(property === "ratio" ? "decimal" : "text");
		}
		const again = readHqApp(
			await inputFor(printed, { recordDialect: recordDialectRoundTrip }),
		);
		expect(again.defects).toEqual([]);
		if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
		const second = exportedBody(again.draft.doc);
		for (const exported of [printed, second]) {
			const guard = valueBind(
				exported,
				"/nova_guard_make_visit_text/case/@case_id",
			);
			for (const [property, calculation] of [
				["external_id", calculations.total],
				["location_id", calculations.explicit],
			]) {
				const path = `/case/update/${property}`;
				expect(valueBind(exported, path).calculate).toContain(
					`replace(${calculation},`,
				);
				expect(guard.calculate).toContain(`${path}) <= 255`);
			}
		}
		for (const [property, calculate] of Object.entries(calculations))
			expect(valueBind(second, `/case/update/${property}`).calculate).toBe(
				calculate,
			);
	});

	it("still reports an unknown setting on a calculated property bind", async () => {
		const outcome = readHqApp(
			await inputFor(source(true), { recordDialect: recordDialectRoundTrip }),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "account")
			throw new Error("The unknown setting was lost.");
		expect(outcome.findings.map((finding) => finding.code)).toContain(
			"unrecognized",
		);
	});
});

type AnswerKind = "text" | "single_select" | "multi_select" | "int";

/** Start with HQ's calculation on a property row, before Nova has assigned
 *  identities or inferred a type for the saved property. */
async function calculatedWrite(kind: AnswerKind, calculate: string) {
	const selection = f({
		kind,
		id: "selection",
		...((kind === "single_select" || kind === "multi_select") && {
			options: [
				{ value: "1", label: "One" },
				{ value: "2", label: "Two" },
				{ value: "3", label: "Three" },
			],
		}),
	});
	const name = f({ kind: "text", uuid: id("k"), id: "k", label: "Name" });
	const doc = buildDoc(
		{
			caseTypes: [
				{
					name: "clinic",
					properties: [{ name: "clinic_name", label: "Clinic name" }],
				},
			],
			modules: [
				{
					name: "Survey",
					forms: [
						{
							uuid: FORM,
							name: "Survey",
							type: "survey",
							fields: [name, selection],
						},
					],
				},
			],
		},
		(built) => {
			const form = built.forms[FORM];
			if (form === undefined) throw new Error("Missing survey.");
			form.caseOperations = [
				{
					uuid: MAKE,
					id: "make_clinic",
					action: "create",
					caseType: "clinic",
					target: { kind: "new" },
					name: term(formField(id("k"))),
					writes: [
						{ property: "clinic_name", value: term(formField(id("k"))) },
					],
				},
			];
		},
	);
	const source = await servedSource(doc, (xml) => {
		const document = parseXml(xml);
		blockBind(document, UPDATE).calculate = calculate;
		return serializeXml(document);
	});
	return readingInput(source, unsummarized(source));
}

function acceptedDocument(reader: ReturnType<typeof readingInput>) {
	const first = readHqApp(reader);
	expect(first.defects).toEqual([]);
	if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));

	// Acceptance rebuilds the document and reads its export back under the
	// original identities. The wire also has to retain each literal's type.
	const accepted = acceptReading(acceptanceInput(reader, first));
	if (!accepted.ok) throw new Error(JSON.stringify(accepted.differences));
	const doc = accepted.declarations.find((one) => one.preselected)?.doc;
	if (!doc) throw new Error("No accepted document.");
	return doc;
}

async function acceptedWrite(kind: AnswerKind, calculate: string) {
	const doc = acceptedDocument(await calculatedWrite(kind, calculate));
	expect(valueBind(exportedBody(doc)).calculate).toBe(calculate);
	return doc;
}

describe("a Save to Case calculation that tests one answer repeatedly", () => {
	const numeric =
		"if(/data/selection = 1, 'A', if(/data/selection = 2, 'B', 'C'))";
	const quoted =
		"if(/data/selection = '1', 'A', if(/data/selection = '2', 'B', 'C'))";

	it.each<[AnswerKind, string, "if" | "switch"]>([
		["text", numeric, "if"],
		["single_select", numeric, "if"],
		["int", quoted, "if"],
		[
			"int",
			"if(/data/selection = '1', 'A', if(/data/selection = '', 'B', if(/data/selection = 2, 'C', 'D')))",
			"if",
		],
		["multi_select", quoted, "switch"],
		["multi_select", "if(selected(/data/selection, '1'), 'yes', 'no')", "if"],
		[
			"multi_select",
			"if(selected(/data/selection, '1'), 'A', if(selected(/data/selection, '2'), 'B', 'C'))",
			"if",
		],
		[
			"int",
			"if(/data/selection = 1, 'A', if(/data/selection = 0, 'B', if(/data/selection = 2, 'C', 'D')))",
			"switch",
		],
		[
			"text",
			`if(/data/selection = '01', ${numeric}, if(/data/selection = 2, 'B', 'C'))`,
			"if",
		],
		[
			"text",
			"if(/data/selection = '1', 'A', if(/data/selection = 2, 'B', 'C'))",
			"if",
		],
		[
			"int",
			"if(/data/selection = '1', 'A', if(/data/selection = 2, 'B', if(/data/selection = 3, 'C', 'D')))",
			"if",
		],
		["text", quoted, "switch"],
	])(
		"accepts and preserves a %s answer in %s",
		async (kind, calculate, expected) => {
			const doc = await acceptedWrite(kind, calculate);
			const [form] = Object.values(doc.forms);
			expect(form?.caseOperations?.[0]?.writes).toMatchObject([
				{ property: "clinic_name", value: { kind: expected } },
			]);
		},
	);

	it.each<["single_select" | "multi_select", string, string]>([
		[
			"single_select",
			"if(/data/selection = 1, 'A', if(/data/selection = '2', 'B', if(/data/selection = '3', 'C', 'D')))",
			`if(/data/selection = 1, 'A', if(/data/selection = concat('it', "'", 's"two"'), 'B', if(/data/selection = 'code_3', 'C', 'D')))`,
		],
		[
			"single_select",
			"if(/data/selection = 1 or /data/selection = '2' or /data/selection = '3', 'A', 'B')",
			`if(/data/selection = 1 or /data/selection = concat('it', "'", 's"two"') or /data/selection = 'code_3', 'A', 'B')`,
		],
		[
			"multi_select",
			quoted,
			`if(/data/selection = 'code_1', 'A', if(/data/selection = concat('it', "'", 's"two"'), 'B', 'C'))`,
		],
	])(
		"follows edits to quoted choices in %s and preserves the comparisons in %s",
		async (kind, calculate, expected) => {
			const doc = await acceptedWrite(kind, calculate);
			const field = Object.values(doc.fields).find(
				(one) => one.id === "selection",
			);
			if (field?.kind !== kind || field.optionsSource?.kind !== "inline")
				throw new Error("Missing the question's inline choices.");
			const edited = committed(
				doc,
				field.optionsSource.options.map((option) => ({
					kind: "updateOption" as const,
					fieldUuid: field.uuid,
					uuid: option.uuid,
					option: {
						...option,
						value: option.value === "2" ? `it's"two"` : `code_${option.value}`,
					},
				})),
			);
			const published = exportedBody(edited);
			expect(valueBind(published).calculate).toBe(expected);
			const again = await readBody(edited, published);
			if (again.kind !== "read")
				throw new Error(JSON.stringify(again.findings));
			const [form] = Object.values(edited.forms);
			if (!form) throw new Error("Missing edited survey.");
			expect(again.draft.doc.forms[form.uuid]?.caseOperations).toEqual(
				form.caseOperations,
			);
		},
	);

	it("binds Boolean and typed selected-all tokens on readback and keeps unmatched text exact", async () => {
		const doc = await acceptedWrite(
			"multi_select",
			"if(selected(/data/selection, '1'), 'yes', 'no')",
		);
		const [form] = Object.values(doc.forms);
		const operation = form?.caseOperations?.[0];
		const field = Object.values(doc.fields).find(
			(one) => one.id === "selection",
		);
		if (
			!form ||
			!operation ||
			field?.kind !== "multi_select" ||
			field.optionsSource?.kind !== "inline"
		)
			throw new Error("Missing the calculation or its inline choices.");
		const [one, two] = field.optionsSource.options;
		if (!one || !two) throw new Error("Missing the choices to rename.");
		const rename = (option: typeof one, value: string) => ({
			kind: "updateOption" as const,
			fieldUuid: field.uuid,
			uuid: option.uuid,
			option: { ...option, value },
		});

		// Start with stored literals. Parsing authored text here would already
		// bind the two exact values to choices before the reader saw them.
		const value = ifExpr(
			{
				kind: "multi-select-contains",
				property: term(formField(field.uuid)),
				quantifier: "all",
				values: [
					literal(true),
					qualifiedLiteral("1", "text"),
					qualifiedLiteral("true  1", "multi_select"),
				],
			},
			term(literal("yes")),
			term(literal("no")),
		);
		const authored = committed(doc, [
			rename(two, "true"),
			{
				kind: "updateForm",
				uuid: form.uuid,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: operation.uuid,
					key: { property: "clinic_name" },
					patch: { value },
				},
			},
		]);
		const slot = {
			entity: "form",
			uuid: form.uuid,
			slot: "case_operation_write_value",
			member: { operationUuid: operation.uuid, property: "clinic_name" },
		} as const;
		expect(expressionSlotValue(authored, slot)).toEqual(value);
		const source = await servedSource(authored);
		const read = acceptedDocument(
			readingInput(source, unsummarized(source), {
				held: heldAppOf(authored),
				resolver: matchingResolver(
					authored.appId,
					externalIdentityMap(authored, DERIVED_WIRE_IDENTITY),
				),
			}),
		);
		const context = slotContext(read, slot, new Map());
		if (!context) throw new Error("Missing the saved calculation.");
		expect(expressionSlotValue(read, slot)).toEqual(
			canonicalExpression(value, context),
		);
		const renamed = committed(read, [
			rename(one, "first"),
			rename(two, "confirmed"),
		]);
		expect(valueBind(exportedBody(renamed)).calculate).toBe(
			"if(selected(/data/selection, 'confirmed') and selected(/data/selection, 'first') and selected(/data/selection, 'true  1'), 'yes', 'no')",
		);
	});

	it("still refuses a Whole Number compared with '01'", async () => {
		const result = readHqApp(
			await calculatedWrite(
				"int",
				"if(/data/selection = '1', 'A', if(/data/selection = '01', 'B', 'C'))",
			),
		);
		expect(result.defects).toEqual([]);
		const findings = result.kind === "account" ? result.findings : [];
		expect(findings).toMatchObject([
			{
				code: "questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id",
				detail: { reason: "incompatible-values" },
			},
		]);
	});
});

describe("a Save to Case block the form builder wrote inside a repeat", () => {
	it("reads a value read by its absolute path into the same repeat as the block's own read", async () => {
		const doc = clinicsInARepeat();
		const body = exportedBody(doc, {
			xml: writtenByTheBuilder({ [UPDATE]: "j" }),
		});
		// The source holds the builder's spelling, which Nova's own print does not.
		expect(valueBind(body).calculate).toBe("/data/r/j");
		expect(valueBind(exportedBody(doc)).calculate).not.toBe("/data/r/j");

		const outcome = await readBody(doc, body);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The source did not read.");
		const read = outcome.draft.doc;
		// Core resolves both spellings to the block's own entry, so the reading
		// reports no rewrite a worker sees (`default-reads-current` is none).
		expect(
			outcome.draft.facts.rewrites
				.map((one) => one.id)
				.filter((one) => one !== "default-reads-current"),
		).toEqual([]);
		const want = READER_CANONICAL_CHOICES.reduce(
			(current, choice) => choice.apply(current),
			doc,
		);

		// The held operation: the create of each row, its value the plain read
		// of the row's own answer, with no spelling that would print it back
		// as the absolute path.
		const [operation] = read.forms[FORM]?.caseOperations ?? [];
		expect(read.forms[FORM]?.caseOperations).toEqual(
			want.forms[FORM]?.caseOperations,
		);
		expect(operation?.action).toBe("create");
		expect(
			operation?.action === "create" ? operation.forEach?.repeat : undefined,
		).toBe(id("r"));
		expect(
			operation?.action === "create" ? operation.writes : undefined,
		).toEqual([{ property: "clinic_name", value: term(formField(id("j"))) }]);
		expect(JSON.stringify(operation)).not.toContain('"spelling"');

		// Read back: the reading prints Nova's own export, which reads to itself.
		const printed = exportedBody(read);
		expect(printed).toEqual(exportedBody(want));
		expect(valueBind(printed).calculate).not.toBe("/data/r/j");
		const again = await readBody(read, printed);
		expect(again.defects).toEqual([]);
		if (again.kind !== "read") throw new Error("The export did not read.");
		expect(again.draft.doc.forms[FORM]?.caseOperations).toEqual(
			read.forms[FORM]?.caseOperations,
		);
		expect((again.draft.doc.forms as Record<Uuid, unknown>)[FORM]).toEqual(
			(read.forms as Record<Uuid, unknown>)[FORM],
		);
	});

	it("preserves a repeated create's bare case name for HQ", async () => {
		const doc = clinicsInARepeat();
		const outcome = await readBody(
			doc,
			exportedBody(doc, {
				xml: writtenByTheBuilder({ [NAME]: "k", [UPDATE]: "j" }),
			}),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The repeated create did not read.");
		expect(outcome.draft.doc.forms[FORM]?.caseOperations).toContainEqual(
			expect.objectContaining({
				id: "make_clinic",
				placement: expect.objectContaining({
					kind: "save-to-case",
					createScalars: expect.objectContaining({ rawName: true }),
				}),
			}),
		);
		expect(valueBind(exportedBody(outcome.draft.doc), NAME).calculate).toBe(
			"current()/../../../../../k",
		);
	});
});

/** `#form/…`, the form builder's shadow of an absolute path under `/data/`. */
function formShadow(path: string): string {
	const root = "/data/";
	if (!path.startsWith(root))
		throw new Error(`The fixture expected a path under ${root}, not ${path}.`);
	return `#form/${path.slice(root.length)}`;
}

/** The data path of an element of the form's instance, from `/data` down. */
function dataPathOf(element: Element): string {
	const steps: string[] = [];
	for (
		let at: Element | null = element;
		at !== null && at.name !== "data";
		at = at.parent as Element | null
	)
		steps.unshift(at.name);
	return `/data/${steps.join("/")}`;
}

/** A form's source as a save in HQ's form builder respells it, none of which a runtime reads:
 *  each group's and repeat's shadow, a keyed create's count shadow, and a bind of its path alone
 *  on each group and repeat with none and on each close-only block's `case/close`
 *  (`saveToCase.js`, the close's `relevant` left blank). */
function savedByTheBuilder(xml: string): string {
	const document = parseXml(xml);
	const all = elementsOf(document as { children?: unknown[] });
	const model = all.find((one) => one.name === "model");
	if (model === undefined) throw new Error("The form's source has no model.");
	const bound = new Set(
		all.filter((one) => one.name === "bind").map((one) => one.attribs.nodeset),
	);
	const bindPath = (path: string, shadow: boolean) => {
		if (bound.has(path)) return;
		bound.add(path);
		appendChild(
			model,
			new Element(
				"bind",
				shadow
					? { "vellum:nodeset": formShadow(path), nodeset: path }
					: { nodeset: path },
			),
		);
	};
	for (const control of all) {
		if (control.name !== "group" && control.name !== "repeat") continue;
		const path = control.attribs.ref ?? control.attribs.nodeset;
		if (path === undefined) continue;
		control.attribs[
			control.name === "group" ? "vellum:ref" : "vellum:nodeset"
		] = formShadow(path);
		const count = control.attribs["jr:count"];
		// A model iteration's count is the repeat's own `@count`, which the builder names by no hashtag.
		if (count !== undefined && path !== "/data/nova_selected_cases/item")
			control.attribs["vellum:jr__count"] = formShadow(count);
		bindPath(path, true);
	}
	for (const close of all)
		if (
			close.name === "close" &&
			(close.parent as Element | null)?.name === "case"
		)
			bindPath(dataPathOf(close), false);
	return serializeXml(document);
}

describe("every Save to Case shape Nova writes, saved in the form builder", () => {
	it("reads as Nova's own export reads", async () => {
		const doc = saveToCaseShapesApp();
		const read = async (body: Record<string, unknown>) =>
			readHqApp(
				await inputFor(body, {
					resolver: matchingResolver(
						doc.appId,
						externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
					),
					held: heldAppOf(doc),
				}),
			);
		const saved = exportedBody(doc, { xml: savedByTheBuilder });
		const sources = Object.values(saved._attachments as Record<string, string>);
		expect(sources.some((xml) => xml.includes("vellum:jr__count"))).toBe(true);
		expect(sources.some((xml) => xml.includes('/case/close"/>'))).toBe(true);

		const outcome = await read(saved);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		expect(outcome.defects).toEqual([]);
		const plain = await read(exportedBody(doc));
		if (outcome.kind !== "read" || plain.kind !== "read")
			throw new Error("A source did not read.");
		expect(outcome.draft.doc).toEqual(plain.draft.doc);
	});
});
