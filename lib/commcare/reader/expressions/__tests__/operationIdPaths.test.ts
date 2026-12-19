/**
 * A Save to Case block's read of an earlier create's case id, spelled by the
 * create block's absolute path.
 *
 * Contract: Nova prints the read from the node the block's expression stands
 * in, through `current()` (`xform/caseOps.ts::bindOperationPaths`); an author
 * in CommCare HQ may write the create block's absolute path, which Core
 * resolves to the same node wherever that path names one (a create outside
 * every repeat, or one in the block's own repeat, which Core contextualizes
 * to the block's entry). So the reading binds the absolute path as the read
 * of the create's id (`folds.ts::operationId`), held where Core reads what
 * Nova's print reads (the relocation `default-reads-current`,
 * `readExpression.ts::relocatedOperationIds`), and where Nova cannot hold
 * the read, refused under the same entry the `current()` spelling is: a
 * lookup for an ID unavailable in the restore, a change at the root that reads
 * the case a repeat's create makes, and one in another repeat. Each of those
 * is one finding, and a slot the checker refuses is left out of the document
 * the block's other slots are printed over (`index.ts::readExpressions`), so
 * no other slot of the block is left unrecognized beside it.
 *
 * The plausible failure: the absolute path read as an expression Core
 * cannot evaluate (`parse:unknown-field`), which is untrue, since Core reads
 * it; or a refused read written into the document every other slot prints
 * over, so the block's case wire fails to print and its other slots are
 * unrecognized beside reader defects.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import {
	ancestorPath,
	type Expression,
	eq,
	exists,
	formField,
	idOf,
	ifExpr,
	literal,
	prop,
	relationStep,
	term,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import {
	onlyXml,
	readXmlEvidence,
	xmlChildren,
} from "../../../__tests__/xmlEvidence";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { buildXForm } from "../../../xform/builder";
import { parseFormExpression } from "../../../xpath/expressionAst";
import {
	type ExportEdits,
	exportedBody,
	inputFor,
} from "../../__tests__/novaExport";
import { readHqApp } from "../../caseManagement/__tests__/heldReading";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";

const FORM = testUuid("op-path-form") as Uuid;
const NOTE = testUuid("op-path-note");
const KIDS = testUuid("op-path-kids");
const KID = testUuid("op-path-kid");
const PETS = testUuid("op-path-pets");
const PET = testUuid("op-path-pet");
const VISIT = testUuid("op-path-visit") as Uuid;
const answer = term(formField(NOTE));
/** `concat(<the create's id>, 'x')`. */
const idPlus: Expression = {
	kind: "concat",
	parts: [idOf(VISIT), term(literal("x"))],
};

/** A question's logic Nova prints as this literal, which a test's edit
 *  respells as a read of a create block's id. */
const MARK = "424242";

function app(
	operations: CaseOperation[],
	logic: { readonly root?: object; readonly kids?: object } = {},
): BlueprintDoc {
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "outcome", label: "Outcome" },
						{ name: "visit_id", label: "Visit" },
					],
				},
				{
					name: "visit",
					properties: [
						{ name: "outcome", label: "Outcome" },
						{ name: "echo", label: "Copy" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "op-path-form",
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "note", uuid: NOTE }),
								...(logic.root === undefined
									? []
									: [f({ id: "link", ...logic.root } as never)]),
								f({
									kind: "repeat",
									id: "kids",
									uuid: KIDS,
									repeat_mode: "user_controlled",
									children: [
										f({ kind: "text", id: "kid", uuid: KID }),
										...(logic.kids === undefined
											? []
											: [f({ id: "kid_link", ...logic.kids } as never)]),
									],
								} as never),
								f({
									kind: "repeat",
									id: "pets",
									uuid: PETS,
									repeat_mode: "user_controlled",
									children: [f({ kind: "text", id: "pet", uuid: PET })],
								} as never),
							],
						},
					],
				},
			],
		},
		(built) => {
			built.forms[FORM] = {
				...built.forms[FORM],
				caseOperations: operations,
			} as never;
		},
	);
}

const own: CaseOperation = {
	uuid: testUuid("op-path-own") as Uuid,
	id: "patient",
	action: "own",
	writes: [{ property: "outcome", value: answer }],
};

async function readBack(doc: BlueprintDoc, edits: ExportEdits = {}) {
	return readHqApp(
		await inputFor(exportedBody(doc, edits), {
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
	);
}

const create = (extra: object = {}) =>
	({
		uuid: VISIT,
		id: "mk",
		action: "create",
		caseType: "visit",
		target: { kind: "new" },
		name: answer,
		...extra,
	}) as CaseOperation;

/** The document of `key`. */
function docOf(key: string): BlueprintDoc {
	const make = docs[key];
	if (make === undefined) throw new Error(`No document is named ${key}.`);
	return make();
}

const docs: Record<string, () => BlueprintDoc> = {
	heldWrite: () =>
		app([
			own,
			create(),
			{
				uuid: testUuid("op-path-upd"),
				id: "again",
				action: "update",
				caseType: "visit",
				target: { kind: "op", opUuid: VISIT },
				writes: [{ property: "outcome", value: idPlus }],
			} as CaseOperation,
		]),
	targetExpr: () =>
		app([
			own,
			create(),
			{
				uuid: testUuid("op-path-upd"),
				id: "again",
				action: "update",
				caseType: "visit",
				target: { kind: "expression", expr: idPlus },
				writes: [
					{
						property: "outcome",
						value: answer,
						condition: eq(answer, literal("y")),
					},
				],
			} as CaseOperation,
		]),
	rootFromRepeat: () =>
		app([
			own,
			create({ forEach: { repeat: KIDS } }),
			{
				uuid: testUuid("op-path-upd"),
				id: "again",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "visit_id",
						value: idPlus,
						condition: eq(answer, literal("y")),
					},
				],
			} as CaseOperation,
		]),
	sameRepeat: () =>
		app([
			own,
			create({ forEach: { repeat: KIDS } }),
			{
				uuid: testUuid("op-path-upd"),
				id: "again",
				action: "update",
				caseType: "visit",
				forEach: { repeat: KIDS },
				target: { kind: "op", opUuid: VISIT },
				writes: [{ property: "outcome", value: idPlus }],
			} as CaseOperation,
		]),
	otherRepeat: () =>
		app([
			own,
			create({ forEach: { repeat: KIDS } }),
			{
				uuid: testUuid("op-path-upd"),
				id: "again",
				action: "update",
				caseType: "patient",
				forEach: { repeat: PETS },
				target: { kind: "session" },
				writes: [
					{
						property: "visit_id",
						value: idPlus,
						condition: eq(answer, literal("y")),
					},
				],
			} as CaseOperation,
		]),
};

function gateCodes(doc: BlueprintDoc): string[] {
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	return verdict.ok ? [] : verdict.findings.map((one) => one.code);
}

function bindsOf(xml: string) {
	const root = readXmlEvidence(xml);
	const head = onlyXml(root.children.filter((node) => node.name === "head"));
	const model = onlyXml(head.children.filter((node) => node.name === "model"));
	const binds = xmlChildren(model, "bind");
	return (path: string) =>
		onlyXml(binds.filter((bind) => bind.attributes.nodeset === path))
			.attributes;
}

/** `xml` with its one `from` replaced by `to`; a test whose source lacks it fails. */
function replaceOnce(xml: string, from: string, to: string): string {
	const at = xml.indexOf(from);
	if (at < 0 || xml.indexOf(from, at + 1) >= 0)
		throw new Error(
			"The export does not hold the text this edit replaces once.",
		);
	return xml.slice(0, at) + to + xml.slice(at + from.length);
}

/** The export of `doc` with the read Nova prints from `current()` spelled
 *  by the create block's absolute path. */
function absolute(from: string, to: string): ExportEdits {
	return { xml: (xml) => replaceOnce(xml, `concat(${from}`, `concat(${to}`) };
}

const ROOT_CREATE = "/data/nova_operations/mk/case/@case_id";
const REPEAT_CREATE = "/data/kids/nova_operations/mk/case/@case_id";
const OUTSIDE =
	"questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id";

function operationsOf(outcome: Awaited<ReturnType<typeof readBack>>) {
	if (outcome.kind !== "read")
		throw new Error(
			`The source was not read: ${JSON.stringify(outcome.findings.map((one) => one.code))}`,
		);
	return Object.values(outcome.draft.doc.forms).flatMap(
		(form) => form.caseOperations ?? [],
	);
}

describe("relative reads from a Save to Case bind", () => {
	const property = (name: string) =>
		({
			kind: "form-case-effect",
			operation: VISIT,
			facet: { role: "property", name },
		}) as const;
	const copy = term({
		kind: "form-node",
		node: property("outcome"),
		spelling: "relative",
	});
	const slot = {
		entity: "form",
		uuid: FORM,
		slot: "case_operation_write_value",
		member: { operationUuid: VISIT, property: "echo" },
	} as const;
	const makeDoc = () =>
		app([
			own,
			create({
				writes: [
					{ property: "outcome", value: answer },
					{ property: "echo", value: copy },
				],
			}),
		]);

	it("reads its own export as a sibling write even when the selected case has the same property", async () => {
		const doc = makeDoc();
		expect(recordDialectRoundTrip(doc, slot, copy, new Map())).toBeUndefined();
		const result = await readBack(doc, {
			xml(source) {
				expect(source).toContain('calculate="../outcome"');
				return source;
			},
		});
		expect(result.defects).toEqual([]);
		const visit = operationsOf(result).find((op) => op.uuid === VISIT);
		expect(
			visit?.writes?.find((write) => write.property === "echo")?.value,
		).toEqual(copy);
	});

	it.each([
		{ question: "note", uuid: NOTE, repeat: undefined },
		{ question: "kid", uuid: KID, repeat: KIDS },
	])(
		"keeps a sibling write and a relative read of $question in one calculation",
		async ({ question, uuid, repeat }) => {
			const value = ifExpr(
				eq(answer, literal("north")),
				copy,
				term({ kind: "field", uuid, spelling: "relative" }),
			);
			const doc = app([
				own,
				create({
					...(repeat && { forEach: { repeat } }),
					writes: [
						{ property: "outcome", value: term(literal("North")) },
						{ property: "echo", value },
					],
				}),
			]);
			expect(gateCodes(doc)).toEqual([]);
			expect(
				recordDialectRoundTrip(doc, slot, value, new Map()),
			).toBeUndefined();
			const result = await readBack(doc, {
				xml(source) {
					expect(source).toContain(`, ../outcome, ../../../../../${question})`);
					return source;
				},
			});
			expect(result.defects).toEqual([]);
			const visit = operationsOf(result).find((op) => op.uuid === VISIT);
			expect(
				visit?.writes?.find((write) => write.property === "echo")?.value,
			).toEqual(value);
		},
	);

	const answers = [
		{ question: "note", uuid: NOTE, repeat: undefined, parent: "/data" },
		{ question: "kid", uuid: KID, repeat: KIDS, parent: "/data/kids" },
	];
	it.each(answers)(
		"reads $question from both the create and the separate group guarding it",
		async ({ question, uuid, repeat, parent }) => {
			const condition = eq(
				term({ kind: "field", uuid, spelling: "relative" }),
				literal("yes"),
			);
			const doc = app([
				own,
				create({
					...(repeat && { forEach: { repeat } }),
					condition,
					writes: [
						{ property: "outcome", value: answer },
						{ property: "echo", value: copy },
					],
				}),
			]);
			expect(gateCodes(doc)).toEqual([]);
			const result = await readBack(doc, {
				xml(source) {
					const bind = bindsOf(source);
					const group = `${parent}/nova_operations`;
					expect(bind(`${group}/mk/case`).relevant).toBe(
						`../../../${question} = 'yes'`,
					);
					expect(bind(`${group}/nova_condition_mk`).relevant).toBe(
						`../../${question} = 'yes'`,
					);
					expect(bind(`${group}/mk/case/update/echo`).calculate).toBe(
						"../outcome",
					);
					return source;
				},
			});
			expect(result.defects).toEqual([]);
			const visit = operationsOf(result).find((op) => op.uuid === VISIT);
			expect(visit?.condition).toEqual(condition);
			expect(
				visit?.writes?.find((write) => write.property === "echo")?.value,
			).toEqual(copy);
		},
	);

	const savedGuard = (value: Expression, repeat?: Uuid) =>
		app([
			own,
			create({
				...(repeat && { forEach: { repeat } }),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "mk"],
					...(repeat && { repeat }),
				},
				guardTypeExpressions: [{ guard: "text", value }],
			}),
		]);
	it.each(answers)(
		"keeps a saved type calculation that reads $question from the guard itself",
		async ({ question, uuid, repeat, parent }) => {
			const value = term({ kind: "field", uuid, spelling: "relative" });
			const doc = savedGuard(value, repeat);
			expect(gateCodes(doc)).toEqual([]);
			const result = await readBack(doc, {
				xml(source) {
					const guard = `${parent}/nova_operations/nova_guard_mk_text`;
					const bind = bindsOf(source)(`${guard}/case/update/case_type`);
					expect(bind.calculate).toBe(`../../../../../${question}`);
					return source;
				},
			});
			expect(result.defects).toEqual([]);
			const visit = operationsOf(result).find((op) => op.uuid === VISIT);
			expect(visit?.guardTypeExpressions).toEqual([{ guard: "text", value }]);
		},
	);

	it("refuses a guard calculation whose climb stops inside the check", async () => {
		const doc = savedGuard(
			term({ kind: "field", uuid: NOTE, spelling: "relative" }),
		);
		// From the nearest named ancestor (nova_operations), ../note would
		// reach the answer. From the actual check it names a missing property.
		const result = await readBack(doc, {
			xml: (source) =>
				replaceOnce(
					source,
					'calculate="../../../../../note"',
					'calculate="../note"',
				),
		});
		expect(result.defects).toEqual([]);
		expect(result).toMatchObject({
			kind: "account",
			findings: [{ detail: { reason: "parse:relative-unknown" } }],
		});
	});

	it("rebases an inherited condition and the text check on a guard's case ID", () => {
		const kid = term({ kind: "field", uuid: KID, spelling: "current" });
		const note = term({ kind: "field", uuid: NOTE, spelling: "relative" });
		const outcome = property("outcome");
		const filtered = term({
			kind: "form-node",
			node: outcome,
			spelling: "relative",
			filters: [{ step: outcome, where: [eq(note, kid)] }],
		});
		const doc = app([
			own,
			create({
				forEach: { repeat: KIDS },
				condition: eq(note, literal("yes")),
				writes: [{ property: "outcome", value: answer }],
			}),
			{
				uuid: testUuid("op-path-upd"),
				id: "again",
				action: "update",
				caseType: "visit",
				forEach: { repeat: KIDS },
				target: { kind: "op", opUuid: VISIT },
				rename: answer,
				renameCondition: eq(filtered, literal("rename")),
			} as CaseOperation,
		]);
		expect(gateCodes(doc)).toEqual([]);
		const bind = bindsOf(buildXForm(doc, FORM, { xmlns: "urn:guard" }));
		const group = "/data/kids/nova_operations/nova_condition_again";
		expect(bind(group).relevant).toBe("../../../note = 'yes'");
		// Both filters see the same outcome. Only current() follows the
		// bind from case_name to the guard's case ID one level higher.
		expect(bind(`${group}/again/case/update/case_name`).relevant).toBe(
			"../../../../../mk/case/update/outcome[../../../../../../note = current()/../../../../../../kid] = 'rename'",
		);
		const guard = bind(`${group}/nova_guard_again_text/case/@case_id`);
		expect(guard.calculate).toContain(
			"not(../../../../mk/case/update/outcome[../../../../../../note = current()/../../../../../kid] = 'rename')",
		);
	});

	it("resolves equivalent parent steps and keeps the original anchor inside a query", () => {
		const scope = {
			doc: makeDoc(),
			slot,
			sourceNode: property("echo"),
			lookup: new Map(),
		};
		for (const path of [
			"../outcome",
			"./../outcome",
			"self::node()/parent::node()/outcome",
		])
			expect(parseFormExpression(path, scope), path).toMatchObject({
				ok: true,
				expression: copy,
			});
		expect(parseFormExpression("outcome", scope)).toMatchObject({
			ok: true,
			expression: {
				kind: "term",
				term: { kind: "prop", property: "outcome", caseType: "patient" },
			},
		});
		const cases = "instance('casedb')/casedb/case[@case_type = 'patient']";
		const query = (path: string) => `${cases}[outcome = ${path}]/@case_id`;
		expect(
			parseFormExpression(query("current()/../outcome"), scope),
		).toMatchObject({ ok: true });
		for (const path of [
			query("../outcome"),
			`../outcome[${query("../outcome")}]`,
		])
			expect(parseFormExpression(path, scope), path).toMatchObject({
				ok: false,
				issues: [{ code: "row-leaves-record" }],
			});
		expect(parseFormExpression(query("parent::node()/outcome"), scope).ok).toBe(
			false,
		);
		expect(parseFormExpression("../unknown", scope)).toMatchObject({
			ok: false,
			issues: [{ code: "relative-unknown" }],
		});
		expect(
			parseFormExpression("../outcome", { ...scope, sourceNode: undefined }),
		).toMatchObject({
			ok: false,
			issues: [{ code: "row-leaves-record" }],
		});
	});

	it.each([
		{ question: "note", uuid: NOTE, repeat: undefined },
		{ question: "kid", uuid: KID, repeat: KIDS },
	])(
		"reads a numeric conversion of the relative $question answer",
		async ({ question, uuid, repeat }) => {
			const value: Expression = {
				kind: "call",
				fn: "number",
				args: [term({ kind: "field", uuid, spelling: "relative" })],
			};
			const doc = app([
				own,
				create({
					...(repeat && { forEach: { repeat } }),
					writes: [{ property: "echo", value }],
				}),
			]);
			expect(gateCodes(doc)).toEqual([]);
			expect(
				recordDialectRoundTrip(doc, slot, value, new Map()),
			).toBeUndefined();
			const result = await readBack(doc, {
				xml(source) {
					expect(source).toContain(
						`calculate="number(../../../../../${question})"`,
					);
					return source;
				},
			});
			expect(result.defects).toEqual([]);
			expect(
				operationsOf(result).find((op) => op.uuid === VISIT)?.writes,
			).toEqual([{ property: "echo", value }]);
		},
	);

	it.each(["implicit", "explicit"])(
		"refuses a relative form answer in an %s parent predicate beside a sibling write",
		(scope) => {
			const parent = ancestorPath(relationStep("parent"));
			const doc = (read: Expression) => {
				const condition =
					scope === "explicit"
						? exists(parent, eq(prop("household", "case_name"), read))
						: eq(prop("patient", "case_name", parent), read);
				return produce(makeDoc(), (draft) => {
					const types = draft.caseTypes;
					const operations = draft.forms[FORM].caseOperations;
					if (!types || !operations) throw new Error("Missing patient case.");
					types[0].parent_type = "household";
					types.push({ name: "household", properties: [] });
					operations[0].writes = [
						{ property: "outcome", value: answer, condition },
					];
				});
			};
			expect(gateCodes(doc(answer))).toEqual([]);
			expect(
				gateCodes(
					doc(term({ kind: "field", uuid: NOTE, spelling: "relative" })),
				),
			).toEqual(["CASE_OPERATION_EXPRESSION_TYPE"]);
		},
	);

	it.each(["case", "link"])(
		"rejects a relative answer inside the generated %s selector",
		(kind) => {
			const select = (expr: Expression) => {
				const target = { kind: "expression", expr } as const;
				return app([
					own,
					kind === "case"
						? {
								uuid: testUuid("select-visit"),
								id: "select_visit",
								action: "update",
								caseType: "visit",
								target,
								writes: [{ property: "outcome", value: answer }],
							}
						: create({
								links: [
									{
										identifier: "parent",
										relationship: "child",
										targetType: "patient",
										target,
									},
								],
							}),
				]);
			};
			expect(gateCodes(select(answer))).toEqual([]);
			const relative = term({
				kind: "field",
				uuid: NOTE,
				spelling: "relative",
			});
			expect(gateCodes(select(relative))).toEqual([
				"CASE_OPERATION_EXPRESSION_TYPE",
			]);
		},
	);

	it.each(["left", "right"])(
		"rejects a relative answer on the %s of a restored case ID test",
		(side) => {
			const id = term({ kind: "prop", property: "case_id" });
			const doc = (key: Expression) =>
				app([
					own,
					create({
						writes: [
							{
								property: "echo",
								value: {
									kind: "project",
									of: {
										kind: "cases",
										source: "casedb",
										where: [side === "left" ? eq(key, id) : eq(id, key)],
									},
									value: { kind: "restored-property", name: "outcome" },
								},
							},
						],
					}),
				]);
			expect(gateCodes(doc(answer))).toEqual([]);
			expect(
				gateCodes(
					doc(term({ kind: "field", uuid: NOTE, spelling: "relative" })),
				),
			).toContain("CASE_OPERATION_EXPRESSION_TYPE");
		},
	);

	it("checks a relative answer from the nearest predicate inside a case update filter", () => {
		const tableId = "01890000-0000-7000-8000-000000000201" as LookupTableId;
		const columnId = "01890000-0000-7000-8000-000000000202" as LookupColumnId;
		const context = slotContext(
			makeDoc(),
			slot,
			new Map([[tableId, new Map([[columnId, "text" as const]])]]),
		);
		if (!context) throw new Error("Missing update slot");
		const relative = term({ kind: "field", uuid: NOTE, spelling: "relative" });
		const errors = (value: Expression) =>
			checkExpression(
				term({
					kind: "form-node",
					node: property("outcome"),
					spelling: "relative",
					filters: [
						{ step: property("outcome"), where: [eq(value, literal("north"))] },
					],
				}),
				context,
			).errors;
		const lookup = (key: Expression): Expression => ({
			kind: "table-lookup",
			tableId,
			resultColumnId: columnId,
			where: eq(term({ kind: "table-column", tableId, columnId }), key),
		});
		expect(errors(relative)).toEqual([]);
		expect(errors(lookup(answer))).toEqual([]);
		expect(errors(lookup(relative))).toContainEqual(
			expect.objectContaining({ reason: "relative-form-read-in-record" }),
		);
	});

	it("keeps a generated case selector scoped to its candidate when the reader extracts the ID", () => {
		const update = testUuid("select-visit");
		const doc = app([
			own,
			{
				uuid: update,
				id: "select_visit",
				action: "update",
				caseType: "visit",
				target: { kind: "expression", expr: answer },
				writes: [{ property: "outcome", value: answer }],
			},
		]);
		const scope = {
			doc,
			lookup: new Map(),
			slot: {
				entity: "form",
				uuid: FORM,
				slot: "case_operation_target_expression",
				member: { operationUuid: update },
			},
			sourceNode: {
				kind: "form-case-effect",
				operation: update,
				facet: { role: "case-id" },
			},
		} as const;
		expect(parseFormExpression("../update/outcome", scope)).toMatchObject({
			ok: false,
			issues: [{ code: "row-leaves-record" }],
		});
		expect(
			parseFormExpression("current()/../update/outcome", scope),
		).toMatchObject({ ok: true });
	});
});

describe("a create's id read by the create block's absolute path", () => {
	const held = [
		[
			"a create outside every repeat",
			"heldWrite",
			"current()/../../../../mk/case/@case_id",
			ROOT_CREATE,
		],
		[
			"a create in the block's own repeat",
			"sameRepeat",
			"current()/../../../../mk/case/@case_id",
			REPEAT_CREATE,
		],
	] as const;
	for (const [name, key, from, to] of held)
		it(`holds the read of ${name}, as the read Nova prints from current()`, async () => {
			const doc = docOf(key);
			expect(gateCodes(doc).filter((code) => code.startsWith("CASE_"))).toEqual(
				[],
			);
			const printed = await readBack(doc);
			const edited = await readBack(doc, absolute(from, to));
			expect(edited.defects).toEqual([]);
			const operations = operationsOf(edited);
			expect(operations).toEqual(operationsOf(printed));
			const again = operations.find((one) => one.id === "again");
			expect(
				again !== undefined && "writes" in again
					? again.writes?.[0]?.value
					: undefined,
			).toEqual(idPlus);
		});

	it("refuses a case lookup by a fresh UUID even after the create", async () => {
		const doc = docOf("targetExpr");
		expect(gateCodes(doc)).toContain("CASE_OPERATION_TARGET_INVALID");
		const id = "current()/../../../mk/case/@case_id";
		for (const result of [
			await readBack(doc),
			await readBack(doc, absolute(id, ROOT_CREATE)),
			await readBack(doc, {
				xml: (xml) =>
					replaceOnce(xml, `concat(${id}, &apos;x&apos;)`, ROOT_CREATE),
			}),
		]) {
			expect(result.defects).toEqual([]);
			expect(result.kind).toBe("account");
			if (result.kind === "account")
				expect(result.findings.map(({ code }) => code)).toEqual([
					"questions/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself",
				]);
		}
	});

	it("keeps a case lookup with the same suffix on a worker's answer", async () => {
		const doc = docOf("targetExpr");
		const result = await readBack(
			doc,
			absolute("current()/../../../mk/case/@case_id", "/data/note"),
		);
		expect(result.defects).toEqual([]);
		const update = operationsOf(result).find((one) => one.id === "again");
		expect(update).toMatchObject({
			target: {
				kind: "expression",
				expr: { kind: "concat", parts: [answer, term(literal("x"))] },
			},
		});
	});

	const refused = [
		[
			"a change at the root that reads the case a repeat's create makes",
			"rootFromRepeat",
			"CASE_OPERATION_AMBIGUOUS_REFERENCE",
			"current()/../../../../../kids/nova_operations/mk/case/@case_id",
			REPEAT_CREATE,
		],
		[
			"a change in another repeat that reads the case a repeat's create makes",
			"otherRepeat",
			"CASE_OPERATION_REPEAT_CORRELATION",
			"current()/../../../../../../kids/nova_operations/mk/case/@case_id",
			REPEAT_CREATE,
		],
	] as const;
	for (const [name, key, code, from, to] of refused)
		it(`refuses ${name} under the entry its current() spelling takes, as one finding`, async () => {
			const doc = docOf(key);
			expect(gateCodes(doc)).toContain(code);
			const printed = await readBack(doc);
			const edited = await readBack(doc, absolute(from, to));
			for (const outcome of [printed, edited]) {
				expect(outcome.defects).toEqual([]);
				if (outcome.kind !== "account")
					throw new Error(`${name}, which the gate refuses, was read.`);
				expect(outcome.findings.map((one) => one.code)).toEqual([OUTSIDE]);
				expect(outcome.findings[0]?.place).toMatchObject({
					kind: "question",
				});
			}
			if (edited.kind !== "account") return;
			// The absolute path is never read as an expression Core cannot evaluate.
			expect(
				edited.findings.map(
					(one) => (one.detail as { reason?: string } | undefined)?.reason,
				),
			).not.toContain("parse:unknown-field");
		});
});

// A question can read the generated transaction's case ID through the
// physical path Vellum saves. Cases cover root and repeat positions, as
// well as the Vellum hashtag saved beside its calculation.
describe("a question's logic that reads a create's id by its block's path", () => {
	const cases = [
		[
			"a Hidden Value's calculate at the root reading a root create's id",
			() =>
				app([own, create()], {
					root: { kind: "hidden", calculate: MARK },
				}),
			`calculate="${MARK}"`,
			`calculate="${ROOT_CREATE}"`,
		],
		[
			"a Hidden Value's calculate as HQ's form builder saves it, with its shadow",
			() =>
				app([own, create()], {
					root: { kind: "hidden", calculate: MARK },
				}),
			`calculate="${MARK}"`,
			`calculate="${ROOT_CREATE}" vellum:calculate="#form/nova_operations/mk/case/@case_id"`,
		],
		[
			"a question's display condition reading a root create's id",
			() =>
				app([own, create()], {
					root: { kind: "text", relevant: `${MARK} = 7` },
				}),
			`relevant="${MARK} = 7"`,
			`relevant="${ROOT_CREATE} = 7"`,
		],
		[
			"a Hidden Value's calculate in a repeat reading its repeat's create's id",
			() =>
				app([own, create({ forEach: { repeat: KIDS } })], {
					kids: { kind: "hidden", calculate: MARK },
				}),
			`calculate="${MARK}"`,
			`calculate="${REPEAT_CREATE}"`,
		],
		// A relative path, and one from `current()`, are read from the
		// question the bind is on, as Core reads them.
		[
			"a Hidden Value's calculate at the root reading a root create's id by a relative path",
			() =>
				app([own, create()], {
					root: { kind: "hidden", calculate: MARK },
				}),
			`calculate="${MARK}"`,
			`calculate="../nova_operations/mk/case/@case_id"`,
		],
		[
			"a question's display condition reading a root create's id from current()",
			() =>
				app([own, create()], {
					root: { kind: "text", relevant: `${MARK} = 7` },
				}),
			`relevant="${MARK} = 7"`,
			`relevant="current()/../nova_operations/mk/case/@case_id = 7"`,
		],
		[
			"a Hidden Value's calculate in a repeat reading its repeat's create's id by a relative path",
			() =>
				app([own, create({ forEach: { repeat: KIDS } })], {
					kids: { kind: "hidden", calculate: MARK },
				}),
			`calculate="${MARK}"`,
			`calculate="../nova_operations/mk/case/@case_id"`,
		],
	] as const;
	for (const [name, build, from, to] of cases)
		it(`preserves ${name} and binds the original case change`, async () => {
			const doc = build();
			const printed = await readBack(doc);
			expect(printed.kind).toBe("read");
			expect(printed.defects).toEqual([]);
			const edited = await readBack(doc, {
				xml: (xml) => replaceOnce(xml, from, to),
			});
			if (edited.kind !== "read")
				throw new Error(JSON.stringify(edited.findings));
			expect(edited.defects).toEqual([]);
			const byRow = name.includes("in a repeat");
			const field = Object.values(edited.draft.doc.fields).find(
				({ id }) => id === (byRow ? "kid_link" : "link"),
			);
			const read = {
				kind: "term",
				term: {
					kind: "form-node",
					node: {
						kind: "form-case-effect",
						operation: VISIT,
						facet: { role: "case-id" },
					},
					spelling: to.includes("current()")
						? "current"
						: to.includes("../")
							? "relative"
							: "absolute",
				},
			};
			if (from.startsWith("calculate"))
				expect(field).toMatchObject({ kind: "hidden", calculate: read });
			else
				expect(field).toMatchObject({
					kind: "text",
					relevant: { kind: "eq", left: read, right: term(literal(7)) },
				});
			expect(operationsOf(edited)).toEqual(operationsOf(printed));
		});
});
