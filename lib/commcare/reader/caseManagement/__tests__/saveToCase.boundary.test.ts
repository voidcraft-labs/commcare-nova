/**
 * The boundary of a Save to Case block Nova reads as its own.
 *
 * A Save to Case block belongs to its authored position. The reader checks
 * the block and its associated guards against re-emission, and checks HQ's
 * saved case-property inventory against the actual form separately.
 */
import { Element } from "domhandler";
import { appendChild, removeElement } from "domutils";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { readBackDifferences } from "@/lib/deployment/reading/readBack";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import type { GuardKind } from "@/lib/domain/forms";
import { expressionSlotValue } from "@/lib/domain/referenceSlots";
import { expandDoc } from "../../../expander";
import { serializeXml } from "../../../serializeXml";
import { parseXml } from "../../../xmlParse";
import { readFormSyntax } from "../../../xpath/formSyntax";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { withCandidate } from "../../candidate";
import { canonDocument } from "../../canon";
import { catalogAsRead } from "../catalog";
import { knownCaseTypesOf } from "../knownCaseTypes";
import { saveToCaseReading } from "../saveToCase";
import {
	blockTreesEqual,
	emittedFormSource,
	storedFormSource,
} from "../saveToCaseCompare";
import { readCases } from "./caseReading";
import { readHqApp } from "./heldReading";

const OUTSIDE = "questions/savetocase-block-outside-nova-s-own-block-shape";
const STALE_SAVE =
	"forms-and-case-writes/case-references-data-save-differing-from-that-computation";
const FORM = testUuid("boundary-form");
const NOTE = testUuid("boundary-note");

const create: CaseOperation = {
	uuid: testUuid("boundary-photo"),
	id: "photo",
	action: "create",
	caseType: "photo",
	target: { kind: "new" },
	name: term(formField(NOTE)),
};

function app(): BlueprintDoc {
	return buildDoc(
		{
			caseTypes: [
				{ name: "patient", properties: [] },
				{ name: "photo", properties: [] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: "boundary-form",
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "note", uuid: NOTE }),
								f({
									kind: "group",
									id: "details",
									children: [f({ kind: "text", id: "detail" })],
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
				caseOperations: [create],
			} as never;
		},
	);
}

type Node = {
	type?: string;
	name?: string;
	attribs?: Record<string, string>;
	children?: Node[];
	parent?: Node | null;
};

function elements(node: Node): Node[] {
	return [node, ...(node.children ?? []).flatMap(elements)].filter(
		(one) => one.type === "tag",
	);
}

/** The source with the block `photo` moved under the element at `to`, every
 *  bind and setvalue that names it moved with it. */
function moved(to: readonly string[], carryGuard: boolean) {
	return (xml: string) => {
		const document = parseXml(xml) as unknown as Node;
		const all = elements(document);
		const data = all.find((one) => one.name === "data") as Node;
		let target = data;
		for (const name of to)
			target = (target.children ?? []).find((one) => one.name === name) as Node;
		const block = all.find(
			(one) =>
				one.name === "photo" && one.attribs?.["vellum:role"] === "SaveToCase",
		) as Node;
		const from = "/data/nova_operations/photo";
		const into = `/data/${[...to, "photo"].join("/")}`;
		removeElement(block as unknown as Element);
		appendChild(target as unknown as Element, block as unknown as Element);
		const guardName = "nova_guard_photo_text";
		if (carryGuard) {
			const guard = all.find((one) => one.name === guardName) as Node;
			removeElement(guard as unknown as Element);
			appendChild(target as unknown as Element, guard as unknown as Element);
		}
		for (const one of all) {
			for (const key of ["nodeset", "ref"]) {
				const path = one.attribs?.[key];
				if (
					(one.name === "bind" || one.name === "setvalue") &&
					path !== undefined &&
					path.startsWith(from)
				)
					(one.attribs as Record<string, string>)[key] =
						into + path.slice(from.length);
				const guardFrom = `/data/nova_operations/${guardName}`;
				if (carryGuard && path?.startsWith(guardFrom))
					(one.attribs as Record<string, string>)[key] =
						`/data/${[...to, guardName].join("/")}` +
						path.slice(guardFrom.length);
			}
		}
		return serializeXml(document as never);
	};
}

describe("moving an authored block without updating HQ's save metadata", () => {
	for (const [where, to] of [
		["moved to the form root", []],
		["moved into an authored group", ["details"]],
	] as const)
		it(`flags a stale save path for a create ${where}`, async () => {
			const reading = readHqApp(
				await inputFor(exportedBody(app(), { xml: moved(to, true) })),
			);
			if (reading.kind !== "account")
				throw new Error("The save path is stale.");
			expect(reading.defects).toEqual([]);
			expect(reading.findings.map((one) => one.code)).toEqual([STALE_SAVE]);
		});
});

it("flags a guard whose block moved without it", async () => {
	const reading = readHqApp(
		await inputFor(exportedBody(app(), { xml: moved(["details"], false) })),
	);
	if (reading.kind !== "account")
		throw new Error("The detached guard lost its target.");
	expect(reading.defects).toEqual([]);
	// The saved form metadata still names the old path, and the guard's
	// relative target still looks for the create beside the guard: a path
	// that reaches no node, which Core reads as empty
	// (`expressions/findings.ts`, `relative-unknown`).
	expect(reading.findings.map((one) => [one.code, one.detail.reason])).toEqual([
		[
			"forms-and-case-writes/case-references-data-save-differing-from-that-computation",
			undefined,
		],
		[
			"expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant",
			"parse:relative-unknown",
		],
	]);
});

/** The emitted source of the one form, and a reading of it edited by `edit`. */
async function judged(edit: (xml: string) => string) {
	const doc = app();
	const emitted = expandDoc(doc);
	const xml = Object.values(
		emitted._attachments as Record<string, string>,
	).find((one) => one.includes("SaveToCase")) as string;
	const reading = await readCases(doc, { editSource: edit });
	const form = reading.forms[0];
	const proposal =
		form === undefined ? undefined : saveToCaseReading(form)?.proposals[0];
	if (form?.xform == null || proposal === undefined)
		throw new Error("The block is read.");
	const source = emittedFormSource(xml);
	if (source === undefined) throw new Error("The emitted form parses.");
	return blockTreesEqual(
		{ block: proposal.block, form: storedFormSource(form.xform.parsed) },
		source,
	);
}

describe("the re-emission test", () => {
	it("holds Nova's own block equal to the block the emitter writes", async () => {
		expect(await judged((xml) => xml)).toBe(true);
	});

	it("tells a block with an extra bind on a leaf apart", async () => {
		const extra = (xml: string) => {
			const document = parseXml(xml) as unknown as Node;
			const model = elements(document).find(
				(one) => one.name === "model",
			) as Node;
			appendChild(
				model as unknown as Element,
				new Element("bind", {
					nodeset: "/data/nova_operations/photo/case/create/case_name",
					required: "true()",
				}),
			);
			return serializeXml(document as never);
		};
		expect(await judged(extra)).toBe(false);
	});

	it("tells a block whose guard is missing apart", async () => {
		const missing = (xml: string) => {
			const document = parseXml(xml) as unknown as Node;
			for (const one of elements(document))
				if (
					one.name?.startsWith("nova_guard_photo") === true ||
					(one.name === "bind" &&
						(one.attribs?.nodeset ?? "").includes("/nova_guard_photo"))
				)
					removeElement(one as unknown as Element);
			return serializeXml(document as never);
		};
		expect(await judged(missing)).toBe(false);
	});
});

/** Edit a saved guard at its own calculation leaf. */
function editGuardType(xml: string, guard: GuardKind, type: string): string {
	const document = parseXml(xml) as unknown as Node;
	for (const one of elements(document))
		if (
			one.name === "bind" &&
			(one.attribs?.nodeset ?? "").endsWith(
				`/nova_guard_photo_${guard}/case/update/case_type`,
			)
		)
			(one.attribs as Record<string, string>).calculate = type;
	return serializeXml(document as never);
}

function guardEdited(xml: string): string {
	return editGuardType(xml, "text", "'patient'");
}

describe("a block the emitter would write otherwise, read through every stage", () => {
	const extraBind = (xml: string) => {
		const document = parseXml(xml) as unknown as Node;
		const model = elements(document).find(
			(one) => one.name === "model",
		) as Node;
		appendChild(
			model as unknown as Element,
			new Element("bind", {
				nodeset: "/data/nova_operations/photo/case/create/case_name",
				required: "true()",
			}),
		);
		return serializeXml(document as never);
	};
	const missingGuard = (xml: string) => {
		const document = parseXml(xml) as unknown as Node;
		for (const one of elements(document))
			if (
				one.name?.startsWith("nova_guard_photo") === true ||
				(one.name === "bind" &&
					(one.attribs?.nodeset ?? "").includes("/nova_guard_photo"))
			)
				removeElement(one as unknown as Element);
		return serializeXml(document as never);
	};
	it("reports an extra bind on a case leaf at the block's place", async () => {
		const outcome = readHqApp(
			await inputFor(exportedBody(app(), { xml: extraBind })),
		);
		expect(outcome.kind).toBe("account");
		const findings = outcome.kind === "account" ? outcome.findings : [];
		// The block's one finding, with no other beside it: an extra bind on
		// a leaf stands under it, as the stored save map does.
		expect(findings.map((one) => one.code)).toEqual([OUTSIDE]);
		expect(outcome.defects).toEqual([]);
		const outside = findings.filter((one) => one.code === OUTSIDE);
		expect(outside[0]?.place).toMatchObject({
			kind: "question",
			path: "nova_operations/photo",
		});
	});

	it("keeps the type a saved guard assigns after creating the case", async () => {
		const reading = readHqApp(
			await inputFor(exportedBody(app(), { xml: guardEdited })),
		);
		if (reading.kind !== "read")
			throw new Error(JSON.stringify(reading.findings));
		expect(reading.defects).toEqual([]);
		const held = Object.values(reading.draft.doc.forms)[0];
		expect(
			held.caseOperations?.find(({ action }) => action === "create"),
		).toMatchObject({
			caseType: "photo",
			placement: { fixedRetypeGuardType: "patient" },
		});
		const emitted = Object.values(
			expandDoc(reading.draft.doc)._attachments,
		).find(
			(xml): xml is string =>
				typeof xml === "string" && xml.includes("SaveToCase"),
		);
		expect(emitted).toContain('calculate="&apos;patient&apos;"');
	});

	it("keeps the distinct types assigned by a link guard and a text guard", async () => {
		const doc = app();
		if (create.action !== "create")
			throw new Error("Expected the create fixture.");
		doc.forms[FORM].caseOperations = [
			{
				...create,
				links: [
					{
						identifier: "selected",
						targetType: "patient",
						relationship: "child",
						target: { kind: "expression", expr: term(formField(NOTE)) },
					},
				],
			},
		];
		const source = exportedBody(doc, { xml: guardEdited });
		expect(JSON.stringify(source._attachments)).toContain(
			"nova_guard_photo_type",
		);
		const result = readHqApp(await inputFor(source));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const saved = Object.values(result.draft.doc.forms)[0];
		expect(
			saved.caseOperations?.find(({ action }) => action === "create"),
		).toMatchObject({
			caseType: "photo",
			placement: { fixedGuardTypes: { text: "patient" } },
		});
		const emitted = Object.values(
			expandDoc(result.draft.doc)._attachments,
		).find(
			(xml): xml is string =>
				typeof xml === "string" && xml.includes("SaveToCase"),
		);
		if (emitted === undefined)
			throw new Error("Expected the emitted case guards.");
		expect(
			elements(parseXml(emitted) as unknown as Node)
				.filter(
					(node) =>
						node.name === "bind" &&
						node.attribs?.nodeset?.includes("/nova_guard_photo") &&
						node.attribs.nodeset.endsWith("/case/update/case_type"),
				)
				.map(({ attribs }) => attribs?.calculate),
		).toEqual(["'photo'", "'patient'"]);
	});

	const selected = {
		identifier: "selected",
		targetType: "patient",
		relationship: "child",
	} as const;
	async function readLookupWithGuard(calculation: string) {
		const doc = app();
		if (create.action !== "create")
			throw new Error("Expected the create fixture.");
		doc.forms[FORM].caseOperations = [
			{
				...create,
				placement: { kind: "save-to-case", path: ["nova_operations", "photo"] },
				links: [
					{
						...selected,
						target: { kind: "expression", expr: term(formField(NOTE)) },
						nativeIndex: "lookup",
					},
				],
			},
		];
		const first = readHqApp(
			await inputFor(
				exportedBody(doc, {
					xml: (xml) => editGuardType(xml, "text", calculation),
				}),
			),
		);
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		expect(first.defects).toEqual([]);
		return first.draft.doc;
	}

	it("keeps the known link types when another branch takes an answer", async () => {
		const read = await readLookupWithGuard(
			"if(/data/note = 'promote', 'archive', /data/note)",
		);
		expect(catalogAsRead(read)).toEqual(read.caseTypes);
		const graph = new CaseRelationCatalog(read.caseTypes ?? []);
		expect(graph.edges("archive")).toEqual([selected]);
		expect(graph.edges("photo")).toEqual([selected]);
		expect(graph.edges("patient")).toEqual([]);
	});

	it.each([
		"'archive'",
		"concat(if(/data/note = 'promote', 'arch', 'arch'), 'ive')",
		"concat(coalesce('arch', 'arch'), 'ive')",
	])(
		"keeps a lookup on its guard-only case type until HQ removes the writer (%s)",
		async (calculation) => {
			// Only the saved text check names archive. A successful lookup
			// leaves the connection on the same record after its type changes.
			const adopted = await readLookupWithGuard(calculation);
			const form = Object.values(adopted.forms)[0];
			const operation = form.caseOperations?.find(
				(op) => op.action === "create",
			);
			expect(operation).toMatchObject({
				caseType: "photo",
				...(calculation === "'archive'"
					? { placement: { fixedRetypeGuardType: "archive" } }
					: {
							guardTypeExpressions: [
								{ guard: "text", value: { kind: "concat" } },
							],
						}),
				links: [{ ...selected, nativeIndex: "lookup" }],
			});
			const again = readHqApp(
				await readBackInput(adopted, servedExport(adopted)),
			);
			if (again.kind !== "read")
				throw new Error(JSON.stringify(again.findings));
			expect(again.defects).toEqual([]);

			// This second connection is known only to Nova. A later reading must
			// forget the writer HQ removed while carrying that declaration forward.
			const other = { ...selected, identifier: "referral" };
			const held = withCandidate(adopted, (draft) => {
				const archive = draft.caseTypes?.find(
					(type) => type.name === "archive",
				);
				if (!archive) throw new Error("The text check declares archive.");
				archive.relations = [other, ...(archive.relations ?? [])];
			});
			const withoutWriter = withCandidate(adopted, (draft) => {
				const change = draft.forms[form.uuid].caseOperations?.find(
					(op) => op.uuid === operation?.uuid,
				);
				if (!change) throw new Error("Expected the adopted case change.");
				delete change.links;
			});
			const updated = readHqApp(
				await readBackInput(held, servedExport(withoutWriter)),
			);
			if (updated.kind !== "read")
				throw new Error(JSON.stringify(updated.findings));
			expect(updated.defects).toEqual([]);
			const owners = (types: BlueprintDoc["caseTypes"]) => {
				const graph = new CaseRelationCatalog(types ?? []);
				return { archive: graph.edges("archive"), photo: graph.edges("photo") };
			};
			const expected = { archive: [selected], photo: [] };
			expect({
				first: owners(adopted.caseTypes),
				catalog: owners(catalogAsRead(adopted)),
				reread: owners(again.draft.doc.caseTypes),
				differences: readBackDifferences(canonDocument(adopted), {
					doc: again.draft.doc,
					choices:
						again.draft.declaration.kind === "choices"
							? again.draft.declaration.choices
							: [],
				}),
				updated: owners(updated.draft.doc.caseTypes),
			}).toEqual({
				first: expected,
				catalog: expected,
				reread: expected,
				differences: [],
				updated: { archive: [other], photo: [] },
			});
		},
	);

	it.each([
		["('patient')", { placement: { fixedRetypeGuardType: "patient" } }],
		[
			"'Long-term visit'",
			{
				guardTypeExpressions: [
					{ guard: "text", value: term(literal("Long-term visit")) },
				],
			},
		],
	] as const)(
		"reads a saved literal guard type %s at its exact leaf",
		async (type, expected) => {
			const result = readHqApp(
				await inputFor(
					exportedBody(app(), {
						xml: (xml) => editGuardType(xml, "text", type),
					}),
				),
			);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(
				Object.values(result.draft.doc.forms)[0]?.caseOperations?.find(
					({ action }) => action === "create",
				),
			).toMatchObject(expected);
		},
	);

	it("resolves independently saved type guard formulas by guard kind", async () => {
		const doc = app();
		doc.forms[FORM].caseOperations = [
			{
				...create,
				links: [
					{
						identifier: "selected",
						targetType: "patient",
						relationship: "child",
						target: { kind: "expression", expr: term(formField(NOTE)) },
					},
				],
			},
		];
		const source = exportedBody(doc, {
			xml: (xml) =>
				editGuardType(
					editGuardType(xml, "type", "concat('pa', 'tient')"),
					"text",
					"concat('ph', 'oto_file')",
				),
		});
		const result = readHqApp(await inputFor(source));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const [saved] = Object.values(result.draft.doc.forms);
		const operation = saved.caseOperations?.find(
			({ action }) => action === "create",
		);
		if (!operation) throw new Error("Expected the saved create.");
		// The final calculation supersedes both the earlier check and
		// the creation's original type.
		const types = result.draft.doc.caseTypes;
		expect(catalogAsRead(result.draft.doc)).toEqual(types);
		const graph = new CaseRelationCatalog(types ?? []);
		expect(graph.edges("photo_file", "selected")).toEqual([
			{ identifier: "selected", targetType: "patient", relationship: "child" },
		]);
		expect(graph.edges("photo", "selected")).toEqual([]);
		expect(graph.edges("patient", "selected")).toEqual([]);
		for (const [guard, prefix] of [
			["type", "pa"],
			["text", "ph"],
		] as const) {
			const formula = expressionSlotValue(result.draft.doc, {
				entity: "form",
				uuid: saved.uuid,
				slot: "case_operation_guard_type_expression",
				member: { operationUuid: operation.uuid, guard },
			});
			expect(formula).toMatchObject({
				kind: "concat",
				parts: [term(literal(prefix)), expect.anything()],
			});
		}
	});

	it("keeps a calculated guard beside a different guard’s skipped type", async () => {
		const doc = app();
		doc.forms[FORM].caseOperations = [
			{
				...create,
				retype: "patient",
				retypeCondition: eq(formField(NOTE), literal("promote")),
				links: [
					{
						identifier: "selected",
						targetType: "patient",
						relationship: "child",
						target: { kind: "expression", expr: term(formField(NOTE)) },
					},
				],
			},
			{
				uuid: testUuid("boundary-file"),
				id: "file_photo",
				action: "update",
				caseType: "patient",
				target: { kind: "op", opUuid: create.uuid },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "file_photo"],
				},
				writes: [{ property: "caption", value: term(formField(NOTE)) }],
				links: [
					{
						identifier: "contact",
						targetType: "patient",
						relationship: "child",
						target: { kind: "expression", expr: term(formField(NOTE)) },
						nativeIndex: "lookup",
					},
				],
			},
		];
		const source = exportedBody(doc, {
			xml: (xml) => {
				const retype = editGuardType(xml, "type", "concat('pa', 'tient')");
				const parsed = parseXml(retype) as unknown as Node;
				const textGuard = elements(parsed).find(
					(node) =>
						node.name === "bind" &&
						node.attribs?.nodeset?.endsWith(
							"/nova_guard_photo_text/case/update/case_type",
						),
				);
				if (!textGuard?.attribs?.calculate)
					throw new Error("Expected a text guard.");
				const existing = textGuard.attribs.calculate;
				const skipped = existing.lastIndexOf(", ");
				expect(skipped).toBeGreaterThan(0);
				return editGuardType(
					retype,
					"text",
					`${existing.slice(0, skipped)}, 'archived')`,
				);
			},
		});
		const result = readHqApp(await inputFor(source));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(
			Object.values(result.draft.doc.forms)[0]?.caseOperations?.find(
				({ action }) => action === "create",
			),
		).toMatchObject({
			guardTypeExpressions: [{ guard: "type", value: { kind: "concat" } }],
			placement: { skippedGuardTypes: { text: "archived" } },
		});
		// Both the original index and the later change to this exact ID
		// can be read on either surviving type. Neither is a declaration
		// to carry forward independently of HQ's current writers.
		const read = result.draft.doc;
		expect(catalogAsRead(read)).toEqual(read.caseTypes);
		const graph = new CaseRelationCatalog(read.caseTypes ?? []);
		const held = knownCaseTypesOf(read);
		expect(graph.edges("photo")).toEqual([]);
		for (const type of ["patient", "archived"]) {
			expect(graph.edges(type).map((edge) => edge.identifier)).toEqual([
				"contact",
				"selected",
			]);
			expect(held.relationsOf?.(type)).toEqual([]);
		}
	});

	it.each(["text", "type", "none"] as const)(
		"follows the last guard on a direct update of a new case (%s)",
		async (guard) => {
			const doc = app();
			if (create.action !== "create") throw new Error("Expected the create.");
			const update = (id: string, checked: boolean): CaseOperation => ({
				uuid: testUuid(id),
				id,
				action: "update",
				caseType: "photo",
				placement: { kind: "save-to-case", path: ["nova_operations", id] },
				target: { kind: "op", opUuid: create.uuid },
				...(checked && guard === "text" && { rename: term(formField(NOTE)) }),
				links: [
					{
						...selected,
						identifier: id,
						target: { kind: "expression", expr: term(formField(NOTE)) },
						...(!(checked && guard === "type") && {
							nativeIndex: "lookup" as const,
						}),
					},
				],
			});
			doc.forms[FORM].caseOperations = [
				{
					...create,
					typeChoice: {
						condition: eq(formField(NOTE), literal("picture")),
						otherwise: "patient",
					},
				},
				update("contact", true),
				update("alternate", false),
			];
			const read = readHqApp(await inputFor(exportedBody(doc)));
			if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
			expect(read.defects).toEqual([]);
			const adopted = read.draft.doc;
			const names = ["alternate", "contact"];
			// A real check writes the declared type to this ID. Without a check
			// the links stay on whichever type the create selected.
			for (const graph of [
				appCaseRelationCatalog(doc),
				new CaseRelationCatalog(adopted.caseTypes ?? []),
				new CaseRelationCatalog(catalogAsRead(adopted)),
			]) {
				expect(graph.edges("photo").map((edge) => edge.identifier)).toEqual(
					names,
				);
				expect(graph.edges("patient").map((edge) => edge.identifier)).toEqual(
					guard === "none" ? names : [],
				);
			}
		},
	);

	it("flags a stale save entry after its guard has been removed", async () => {
		const outcome = readHqApp(
			await inputFor(exportedBody(app(), { xml: missingGuard })),
		);
		if (outcome.kind !== "account") throw new Error("The save entry is stale.");
		expect(outcome.defects).toEqual([]);
		expect(outcome.findings.map((one) => one.code)).toEqual([STALE_SAVE]);
	});

	it("keeps an authored create without a Nova text guard when the metadata agrees", async () => {
		const outcome = readHqApp(
			await inputFor(
				exportedBody(app(), {
					xml: missingGuard,
					modules: (modules) => {
						const [form] = (modules[0]?.forms ?? []) as {
							case_references_data: { save: Record<string, unknown> };
						}[];
						const saves = form?.case_references_data.save;
						const path = "/data/nova_operations/nova_guard_photo_text";
						if (saves === undefined || !Object.hasOwn(saves, path))
							throw new Error("The stored inventory includes the guard.");
						delete saves[path];
						return modules;
					},
				}),
			),
		);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		const operation = Object.values(
			outcome.draft.doc.forms,
		)[0]?.caseOperations?.find((candidate) => candidate.action === "create");
		expect(operation).toMatchObject({
			id: "photo",
			action: "create",
			caseType: "photo",
			placement: { createScalars: { noTextGuard: true } },
		});
	});

	it("reads Nova's own block, its guard included, with no finding", async () => {
		const outcome = readHqApp(await inputFor(exportedBody(app())));
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
	});
});

it.each(["whole expression", "case ID", "fallback"] as const)(
	"keeps a guard with parentheses around its %s",
	async (part) => {
		const reading = readHqApp(
			await inputFor(
				exportedBody(app(), {
					xml: (xml) => {
						const document = parseXml(xml) as unknown as Node;
						let edited = false;
						for (const bind of elements(document)) {
							if (
								bind.name !== "bind" ||
								!(bind.attribs?.nodeset ?? "").endsWith(
									"/nova_guard_photo_text/case/@case_id",
								)
							)
								continue;
							const attrs = bind.attribs as Record<string, string>;
							const original = attrs.calculate;
							const syntax = readFormSyntax(original);
							if (!syntax.ok || syntax.node?.kind !== "call")
								throw Error("The emitted guard is missing its conditional.");
							const node =
								part === "whole expression"
									? syntax.node
									: syntax.node.args[part === "case ID" ? 1 : 2];
							if (!node)
								throw Error("The emitted guard has no matching branch.");
							attrs.calculate = `${original.slice(0, node.from)}((${original.slice(node.from, node.to)}))${original.slice(node.to)}`;
							edited = true;
						}
						expect(edited).toBe(true);
						return serializeXml(document as never);
					},
				}),
			),
		);
		if (reading.kind !== "read") throw Error(JSON.stringify(reading.findings));
		expect(reading.defects).toEqual([]);
		const operations = Object.values(reading.draft.doc.forms).flatMap(
			(form) => form.caseOperations ?? [],
		);
		expect(operations.filter(({ action }) => action === "create")).toHaveLength(
			1,
		);
	},
);

/** The source with the root create's id setvalue given `value`. */
function createIdSetTo(value: string) {
	return (xml: string) => {
		const document = parseXml(xml) as unknown as Node;
		for (const one of elements(document))
			if (
				one.name === "setvalue" &&
				(one.attribs?.ref ?? "").endsWith("/photo/case/@case_id")
			)
				(one.attribs as Record<string, string>).value = value;
		return serializeXml(document as never);
	};
}

describe("a root create's authored id", () => {
	for (const [what, value, entry] of [
		[
			"blank on every opening",
			"''",
			"questions/savetocase-create-at-the-form-root-whose-authored-case-id-xpath",
		],
		[
			"the bare answer of a question with no starting value",
			"/data/note",
			"questions/savetocase-create-at-the-form-root-whose-authored-case-id-xpath",
		],
	] as const)
		it(`is its entry once where it is ${what}, and no operation`, async () => {
			const reading = await readCases(app(), {
				editSource: createIdSetTo(value),
			});
			expect(reading.findings.filter((one) => one.code === entry)).toHaveLength(
				1,
			);
			expect(
				reading.forms
					.flatMap((form) => form.form.caseOperations ?? [])
					.filter((one) => one.action === "create"),
			).toEqual([]);
		});

	it.each([
		"concat('visit-', today())",
		"concat('visit-', uuid())",
		"concat('visit-', uuid(10))",
	])(
		"keeps the complete opening expression %s without an extra ID prefix",
		async (value) => {
			const doc = app();
			const outcome = readHqApp(
				await inputFor(exportedBody(doc, { xml: createIdSetTo(value) })),
			);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const held = outcome.draft.doc;
			const form = Object.values(held.forms)[0];
			expect(
				form.caseOperations?.find((operation) => operation.action === "create"),
			).toMatchObject({
				target: { kind: "new", expr: { kind: "concat" } },
			});
			const emitted = Object.values(expandDoc(held)._attachments).find(
				(xml): xml is string =>
					typeof xml === "string" && xml.includes("SaveToCase"),
			);
			if (emitted === undefined)
				throw new Error("The raw form source is absent.");
			const opening = elements(parseXml(emitted) as unknown as Node).find(
				(node) =>
					node.name === "setvalue" &&
					node.attribs?.ref?.endsWith("/photo/case/@case_id"),
			);
			expect(opening?.attribs).toMatchObject({ event: "xforms-ready", value });
		},
	);
});

/** The source with the root create's id setvalue edited by `edit`, and the bind of `note` given
 *  the id `note`. */
function createIdSetvalue(edit: (attribs: Record<string, string>) => void) {
	return (xml: string) => {
		const document = parseXml(xml) as unknown as Node;
		for (const one of elements(document)) {
			if (
				one.name === "setvalue" &&
				(one.attribs?.ref ?? "").endsWith("/photo/case/@case_id")
			)
				edit(one.attribs as Record<string, string>);
			if (one.name === "bind" && one.attribs?.nodeset === "/data/note")
				(one.attribs as Record<string, string>).id = "note";
		}
		return serializeXml(document as never);
	};
}

/**
 * A create's id setvalue in a block is held only as Nova writes it, read as Core reads it
 * (`XFormParser.parseSetValueAction`): Core sets the node a `bind` attribute names in place of
 * `ref`, so a block whose id setvalue holds one sets `note` to a new id as the form opens and
 * submits the case with a blank id, which no reading may turn into a working create. Any other
 * attribute is left for the close to report, and test 4 holds the setvalue to the emitter's whole.
 */
describe("a create's id setvalue spelled otherwise than Nova writes it", () => {
	const SETVALUE =
		"questions/setvalue-event-xforms-value-changed-authored-xforms-revalidate";
	const codesOf = async (edit: (xml: string) => string) => {
		const outcome = readHqApp(
			await inputFor(exportedBody(app(), { xml: edit })),
		);
		expect(outcome.kind).toBe("account");
		return outcome.kind === "account"
			? outcome.findings.map((one) => one.code)
			: [];
	};

	it("is not held where a `bind` names its target", async () => {
		const codes = await codesOf(
			createIdSetvalue((attribs) => {
				attribs.bind = "note";
			}),
		);
		// The setvalue is no id of the block's, which is then a create with no id Nova writes.
		expect(codes).toContain(SETVALUE);
		expect(codes).toContain(
			"questions/savetocase-create-with-an-authored-non-uuid-case-id-xpath-inside",
		);
	});

	it("is not held where it sets its text, having no `value`", async () => {
		const codes = await codesOf(
			createIdSetvalue((attribs) => {
				delete attribs.value;
			}),
		);
		expect(codes).toContain(SETVALUE);
	});

	it("is not held where it holds an attribute Nova does not write", async () => {
		const codes = await codesOf(
			createIdSetvalue((attribs) => {
				attribs.if = "false()";
			}),
		);
		expect(codes).toContain(OUTSIDE);
		expect(codes).toContain("unrecognized");
	});
});
