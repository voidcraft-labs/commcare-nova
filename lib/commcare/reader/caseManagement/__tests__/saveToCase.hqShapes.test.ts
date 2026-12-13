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
import { cloneNode, Element, isTag } from "domhandler";
import { appendChild, removeElement } from "domutils";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseOperationLink, Uuid } from "@/lib/domain";
import { concat, formField, literal, term } from "@/lib/domain/expression";
import { saveToCaseShapesApp } from "@/proof/targeted/documents/saveToCaseShapes";
import { serializeXml } from "../../../serializeXml";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { caseSaveReferences } from "../../../xform/caseSaveReferences";
import { parseXml } from "../../../xmlParse";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { legacySharedLookup } from "../../__tests__/sharedLookup";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { withCandidate } from "../../candidate";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "./heldReading";

const id = (key: string) => testUuid(`builder-block-in-repeat-${key}`);
const MAKE = id("make");
const FORM = id("form");

/** A survey whose repeat `r` makes a clinic case in each row, named by the
 *  row's `k` and saving its `j`. */
function clinicsInARepeat(links?: CaseOperationLink[]): BlueprintDoc {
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
						...(links && { links }),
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

/** The value's bind of the one form of an export. */
function valueBind(
	body: Record<string, unknown>,
	nodeset = UPDATE,
): Record<string, string> {
	const [xml] = Object.values(body._attachments as Record<string, string>);
	const bind = elementsOf(
		parseXml(xml as string) as { children?: unknown[] },
	).find(
		(one) => one.name === "bind" && one.attribs.nodeset?.endsWith(nodeset),
	);
	if (bind === undefined)
		throw new Error("The export has no bind on the block's value.");
	return bind.attribs;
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
				const bind = elementsOf(xml as { children?: unknown[] }).find(
					(node) =>
						node.name === "bind" && node.attribs.nodeset?.endsWith(NAME),
				);
				if (bind === undefined)
					throw new Error("The form has no case name bind.");
				bind.attribs.calculate = calculate;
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

it("checks the link to the new type on first import and after HQ swaps the link names", async () => {
	const key = term(formField(id("key")));
	const target = { kind: "expression", expr: key } as const;
	const doc = buildDoc({
		appId: "app-1",
		caseTypes: ["household", "clinic", "visit"].map((name) => ({
			name,
			properties: [],
		})),
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: FORM,
						name: "Visit",
						type: "survey",
						fields: [f({ kind: "text", uuid: id("key"), id: "key" })],
					},
				],
			},
		],
	});
	doc.forms[FORM].caseOperations = [
		{
			uuid: id("convert"),
			id: "convert",
			action: "update",
			target,
			caseType: "household",
			retype: "clinic",
		},
		{
			uuid: MAKE,
			id: "record_visit",
			action: "create",
			target: { kind: "new" },
			caseType: "visit",
			name: key,
			links: [
				{
					identifier: "home",
					relationship: "child",
					target,
					targetType: "household",
					nativeIndex: "lookup",
				},
				{
					identifier: "site",
					relationship: "child",
					target,
					targetType: "clinic",
				},
			],
		},
	];
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const body = exportedBody(doc);
	const selector = valueBind(body, "/case/index/home").calculate;
	expect(selector).toContain("@case_type = 'household'");
	expect(valueBind(body, "/case/index/site").calculate).toBe(selector);
	// The old guarded name now belongs to the unguarded link. The selector
	// and the number of checks alone still match the old choice.
	const swapped = withCandidate(doc, (draft) => {
		const links = draft.forms[FORM].caseOperations?.[1]?.links;
		if (!links) throw new Error("Missing the visit's links.");
		links[0].identifier = "site";
		links[1].identifier = "home";
	});
	for (const [result, lookup, checked] of [
		[readHqApp(await inputFor(body)), "home", "site"],
		[await readBody(doc, exportedBody(swapped)), "site", "home"],
	] as const) {
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.defects).toEqual([]);
		const [form] = Object.values(result.draft.doc.forms);
		expect(
			form.caseOperations?.[1]?.links?.map((link) => [
				link.identifier,
				link.targetType,
				link.nativeIndex,
			]),
		).toEqual([
			[lookup, "household", "lookup"],
			[checked, "clinic", undefined],
		]);
		const printed = exportedBody(result.draft.doc);
		for (const name of [lookup, checked])
			expect(valueBind(printed, `/case/index/${name}`).calculate).toBe(
				selector,
			);
	}
});

it("refuses a shared update and its added lookup guard together", async () => {
	const body = exportedBody(legacySharedLookup());
	const accepted = readHqApp(await inputFor(body));
	if (accepted.kind !== "read")
		throw new Error(JSON.stringify(accepted.findings));
	const [form] = Object.values(accepted.draft.doc.forms);
	expect(form.caseOperations?.[0]?.links?.[0].nativeIndex).toBe("lookup");

	const attachments = body._attachments as Record<string, string>;
	const [file] = Object.keys(attachments);
	const parsed = parseXml(attachments[file]);
	const all = elementsOf(parsed);
	const root = parsed.children.find(isTag);
	const block = all.find((one) => one.attribs["vellum:role"] === "SaveToCase");
	const model = all.find((one) => one.name === "model");
	if (!root || !block?.parent || !model)
		throw new Error("Missing the shared update.");
	const path = dataPathOf(block);
	const guard = cloneNode(block, true);
	guard.name = `nova_guard_${block.name}_type`;
	const index = elementsOf(guard).find((node) => node.name === "index");
	if (!index) throw new Error("Missing the shared connection.");
	removeElement(index);
	appendChild(block.parent, guard);
	const selector = valueBind(body, "/case/index/home").calculate;
	const owner = `current()/../../../${block.name}/case/@case_id`;
	for (const bind of all) {
		const nodeset = bind.attribs.nodeset;
		if (bind.name !== "bind" || !nodeset?.startsWith(`${path}/case/`)) continue;
		if (nodeset.includes("/index/")) continue;
		const copy = cloneNode(bind, true);
		copy.attribs.nodeset = dataPathOf(guard) + nodeset.slice(path.length);
		if (nodeset.endsWith("/@case_id"))
			copy.attribs.calculate = `if(count(${selector}) > 0 and string(${selector}) != ${owner}, ${owner}, '')`;
		appendChild(model, copy);
	}
	attachments[file] = serializeXml(parsed);
	const modules = body.modules as {
		forms: { case_references_data: { save: unknown } }[];
	}[];
	modules[0].forms[0].case_references_data.save = caseSaveReferences(root);

	const result = readHqApp(await inputFor(body), { claims: "full" });
	if (result.kind !== "account")
		throw new Error("Expected the guard to be refused.");
	expect(result.defects).toEqual([]);
	const outside = "questions/savetocase-block-outside-nova-s-own-block-shape";
	expect(result.findings).toMatchObject([
		{ code: outside, place: { path: path.slice("/data/".length) } },
	]);
	const claims = [...result.claims.records()];
	expect(claims).toContainEqual(
		expect.objectContaining({
			entry: outside,
			where: expect.stringContaining(guard.name),
		}),
	);
	// The form's own namespace still covers the selected-row wrappers.
	// No Save to Case claim may take the guard, its binds or those rows.
	const held = claims.filter(
		(one) =>
			one.standing === "held" &&
			(one.entry === "questions/savetocase-update-case-id-xpath" ||
				one.where.includes("nova_selected_cases[")),
	);
	expect(new Set(held.map((one) => one.entry))).toEqual(
		new Set(["forms-and-case-writes/xmlns-form-json-and-xform-data-node"]),
	);
});

describe("a Save to Case block the form builder wrote inside a repeat", () => {
	const removals: CaseOperationLink[] = [
		{
			identifier: "previous",
			targetType: "clinic",
			target: null,
			relationship: "extension",
			nativeIndex: "empty",
		},
		{
			identifier: "former",
			targetType: "clinic",
			target: null,
			relationship: "child",
		},
	];
	const removed = (xml: string, edit: (link: Element) => void) => {
		const document = parseXml(xml);
		for (const element of elementsOf(document as { children?: unknown[] }))
			if ((element.parent as Element | null)?.name === "index") edit(element);
		return serializeXml(document);
	};

	it.each(["clinic", ""])(
		"keeps a calculated and an uncalculated unlink with type '%s'",
		async (type) => {
			const doc = clinicsInARepeat(removals);
			const body = exportedBody(doc, {
				xml: (xml) =>
					removed(xml, (element) => {
						element.attribs.case_type = type;
					}),
			});
			const result = await readBody(doc, body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const read = result.draft.doc;
			expect(read.forms[FORM].caseOperations?.[0].links).toEqual(
				removals.map((link) => ({ ...link, targetType: type })),
			);
			expect(read.caseTypes?.map(({ name }) => name)).not.toContain("");
			const printed = exportedBody(read);
			expect(valueBind(printed, "/case/index/previous").calculate).toBe("''");
			const [xml] = Object.values(
				printed._attachments as Record<string, string>,
			);
			const elements = elementsOf(parseXml(xml) as { children?: unknown[] });
			expect(
				elements.filter(
					(node) =>
						node.name === "bind" &&
						node.attribs.nodeset?.endsWith("/case/index/former"),
				),
			).toHaveLength(0);
			for (const { identifier, relationship } of removals)
				expect(
					elements.find((node) => node.name === identifier)?.attribs,
				).toEqual({ case_type: type, relationship });
			expect((await readBody(read, printed)).kind).toBe("read");
		},
	);

	it.each(["case_type", "relationship", "extra", "active", "invalid type"])(
		"keeps the strict index comparison for a changed attribute (%s)",
		async (attribute) => {
			const doc = clinicsInARepeat(
				attribute === "active" || attribute === "invalid type"
					? [
							{
								identifier: "previous",
								relationship: "child",
								targetType: "clinic",
								target: { kind: "expression", expr: term(formField(id("j"))) },
								keepTargetId: true,
							},
						]
					: removals,
			);
			const body = exportedBody(doc, {
				xml: (xml) =>
					removed(xml, (link) => {
						if (link.name !== "previous") return;
						if (attribute === "active") link.attribs.case_type = "";
						else if (attribute === "invalid type")
							link.attribs.case_type = "a.b";
						else if (attribute === "extra") link.attribs.extra = "value";
						else delete link.attribs[attribute];
					}),
			});
			const result = await readBody(doc, body);
			expect(result.kind).toBe("account");
			expect(result.defects).toEqual([]);
			if (attribute === "active" || attribute === "invalid type") {
				expect(
					result.kind === "account" &&
						result.findings.map((finding) => finding.code),
				).toEqual([
					attribute === "active"
						? "questions/savetocase-block-outside-nova-s-own-block-shape"
						: "questions/a-savetocase-case-type-outside-the-case-type-grammar-or-longer-than-255-characters",
				]);
			}
		},
	);

	it.each(["alone", "mixed", "identical"])(
		"keeps a lookup that can remove a connection beside a guarded lookup (%s)",
		async (shape) => {
			const mixed = shape !== "alone";
			const guarded = concat(
				term(literal("prefix-")),
				term(formField(id("k"))),
			);
			const links: CaseOperationLink[] = [
				{
					identifier: "contact",
					relationship: "child",
					targetType: "clinic",
					target: {
						kind: "expression",
						expr: shape === "identical" ? guarded : term(formField(id("j"))),
					},
					nativeIndex: "lookup",
				},
			];
			if (mixed)
				links.push({
					identifier: "alternate",
					relationship: "extension",
					targetType: "clinic",
					target: { kind: "expression", expr: guarded },
				});
			const doc = clinicsInARepeat(links);
			const body = exportedBody(doc);
			expect(valueBind(body, "/case/index/contact").calculate).toContain(
				"@case_type",
			);
			const [xml] = Object.values(body._attachments as Record<string, string>);
			const guards = elementsOf(
				parseXml(xml) as { children?: unknown[] },
			).filter(
				(node) =>
					node.name === "bind" &&
					node.attribs.nodeset?.endsWith("/case/@case_id") &&
					node.attribs.calculate?.includes("@case_type") &&
					node.attribs.calculate?.includes("count("),
			);
			expect(guards).toHaveLength(mixed ? 1 : 0);
			if (mixed) {
				expect(guards[0].attribs.calculate).toContain("/k");
				expect(guards[0].attribs.calculate).toContain("prefix-");
				expect(guards[0].attribs.calculate).not.toContain("/j");
			}
			const result = await readBody(doc, body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.draft.doc.forms[FORM].caseOperations?.[0].links).toEqual(
				links,
			);
		},
	);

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
