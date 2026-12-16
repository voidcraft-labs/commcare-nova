import { produce } from "immer";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { readingAppStrings } from "@/lib/deployment/reading/appStrings";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { NEW_APP_SETTINGS } from "@/lib/domain";
import { checkExpression, slotContext } from "@/lib/domain/expression";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import { implicitFormSelectionId } from "@/lib/domain/formEntryCases";
import { contentRunsOn } from "@/lib/domain/platformUses";
import { androidDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import {
	formLogicFindings,
	OPENING_VALUE_SHARES_COMPANION_SLOT_MESSAGE,
} from "../../../validator/formLogicFindings";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";
import { readExpression } from "../readExpression";
import { readEnv, registration } from "./expressionReadFixture";

const MENU = testUuid("lookup-count-menu");
const FORM = testUuid("lookup-count-form");
const FIELD = testUuid("lookup-count-field");
const MIRROR = testUuid("lookup-count-mirror");
const leaf: Expression = { kind: "case-list-lookup-count", module: MENU };
const slot: SlotContextRef = {
	entity: "field",
	uuid: FIELD,
	slot: "calculate",
};
const node = "instance('commcaresession')/session/data/fingerprintquery";
const guard = `if(count(${node}) = 1, number(${node}[1]), '')`;
const unindexedGuard = `if(count(${node}) = 1, number(${node}), '')`;
const guardAttribute = guard.replaceAll("'", "&apos;");
const unindexedAttribute = unindexedGuard.replaceAll("'", "&apos;");

function document() {
	return buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [{ name: "visit", properties: [] }],
		modules: [
			{
				uuid: MENU,
				name: "Visits",
				caseType: "visit",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					deviceLookup: {
						action: "org.nova.proof.CASE_LOOKUP",
						label: "Find a visit",
						extras: [{ name: "mode", value: "visits" }],
						responses: ["first"],
					},
				},
				forms: [
					{
						uuid: FORM,
						name: "Visit",
						type: "followup",
						fields: [
							f({ kind: "text", id: "note", label: "Note" }),
							f({
								kind: "hidden",
								id: "lookup_count",
								uuid: FIELD,
								calculate: leaf,
							}),
						],
					},
				],
			},
		],
	});
}

it("binds the singleton shortcut to the physical entry's one lookup", () => {
	const doc = document();
	expect(
		parseFormExpressionForSlot(
			doc,
			slot,
			"case-list-lookup-count()",
			new Map(),
		),
	).toMatchObject({
		ok: true,
		expression: leaf,
	});
	expect(
		readExpression(doc, registration(doc, slot, guard), readEnv()),
	).toMatchObject({
		kind: "bound",
		candidate: leaf,
		equal: true,
	});
	expect(
		readExpression(doc, registration(doc, slot, node), readEnv()),
	).toMatchObject({
		kind: "bound",
		candidate: { kind: "case-list-lookup-counts" },
	});
	const alternate = registration(doc, slot, unindexedGuard);
	expect(
		readExpression(doc, alternate, readEnv(), {
			rewrites: { withhold: new Set(["lookup-count-singleton-index"]) },
		}),
	).toMatchObject({ kind: "bound", candidate: leaf, equal: true });
	for (const source of [
		guard.replace(" = 1", " > 0"),
		unindexedGuard.replace(" = 1", " > 0"),
		guard.replace("[1]", "[2]"),
	]) {
		expect(
			readExpression(doc, registration(doc, slot, source), readEnv()),
		).toMatchObject({
			kind: "bound",
			candidate: { kind: "if" },
		});
	}
});

it.each([guardAttribute, unindexedAttribute])(
	"holds a singleton count through an HQ app reading and reprint of %s",
	async (source) => {
		const body = exportedBody(document(), {
			xml: (xml) => xml.replace(guardAttribute, source),
		});
		expect(
			Object.values(body._attachments as Record<string, string>).join(""),
		).toContain(source);
		const input = await inputFor(body, {
			appStrings: readingAppStrings(LOOKUP_CONTEXT_UNAVAILABLE),
		});
		const read = readHqApp(input);
		if (read.kind === "account") throw new Error(JSON.stringify(read.findings));
		const doc = read.draft.doc;
		const count = Object.values(doc.fields).find(
			(field) => field.id === "lookup_count",
		);
		if (count?.kind !== "hidden")
			throw new Error("Missing hidden lookup count.");
		expect(count.calculate).toEqual({
			kind: "case-list-lookup-count",
			module: doc.moduleOrder[0],
		});
		const reprinted = exportedBody(doc)._attachments as Record<string, string>;
		expect(Object.values(reprinted).join("")).toContain(guardAttribute);
	},
);

it("refuses a mirror route and keeps the reference bound when the source is renamed", () => {
	let doc = editDoc(document(), (doc) => {
		doc.modules[MENU].name = "Home visits";
	});
	expect(
		readExpression(doc, registration(doc, slot, guard), readEnv()),
	).toMatchObject({
		kind: "bound",
		candidate: leaf,
		equal: true,
	});
	const mirror = {
		uuid: MIRROR,
		id: "other_route",
		name: "Other route",
		formsFromMenu: { menuUuid: MENU },
	};
	const verdict = mutationCommitVerdict(
		doc,
		[{ kind: "addModule", module: mirror }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict).toMatchObject({
		ok: false,
		findings: expect.arrayContaining([
			expect.objectContaining({
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				details: expect.objectContaining({
					reason: "case-list-lookup-count-source",
				}),
			}),
		]),
	});
	doc = editDoc(doc, (doc) => {
		doc.modules[MIRROR] = mirror;
		doc.moduleOrder.push(MIRROR);
	});
	const context = slotContext(doc, slot, new Map());
	expect(context).toBeDefined();
	if (!context) throw new Error("Missing calculation slot.");
	expect(checkExpression(leaf, context)).toMatchObject({
		errors: [
			expect.objectContaining({ reason: "case-list-lookup-count-source" }),
		],
	});
	for (const source of [guard, unindexedGuard]) {
		expect(
			readExpression(doc, registration(doc, slot, source), readEnv()),
		).toMatchObject({
			kind: "bound",
			candidate: { kind: "if" },
		});
	}
});

it("attributes the same lookup to a parent shared across direct and mirror routes", () => {
	const original = document();
	const parent = testUuid("lookup-count-parent");
	const lookup = original.modules[MENU].caseListConfig?.deviceLookup;
	if (!lookup) throw new Error("The fixture needs a lookup.");
	let doc = editDoc(original, (doc) => {
		delete doc.modules[MENU].caseListConfig?.deviceLookup;
		doc.modules[parent] = {
			uuid: parent,
			id: "households",
			name: "Households",
			caseType: "household",
			caseListConfig: {
				...caseListConfig([{ field: "case_name", header: "Household" }]),
				deviceLookup: lookup,
			},
		};
		doc.modules[MENU].parentCaseModuleUuid = parent;
		doc.modules[MIRROR] = {
			uuid: MIRROR,
			id: "other_route",
			name: "Other route",
			formsFromMenu: { menuUuid: MENU },
		};
		doc.moduleOrder.unshift(parent);
		doc.moduleOrder.push(MIRROR);
	});
	const expected = { kind: "case-list-lookup-count", module: parent };
	expect(
		parseFormExpressionForSlot(
			doc,
			slot,
			"case-list-lookup-count()",
			new Map(),
		),
	).toMatchObject({ ok: true, expression: expected });
	expect(
		readExpression(doc, registration(doc, slot, guard), readEnv()),
	).toMatchObject({ kind: "bound", candidate: expected, equal: true });

	// Either list can return the only node on this route. Its value is
	// meaningful but there is no way to recover its supplier from the node.
	doc = editDoc(doc, (doc) => {
		const config = doc.modules[MENU].caseListConfig;
		if (config) config.deviceLookup = lookup;
	});
	expect(
		readExpression(doc, registration(doc, slot, guard), readEnv()),
	).toMatchObject({ kind: "bound", candidate: { kind: "if" }, equal: true });
	for (const source of [
		`if(count(${node}) = 1, string(${node}), 'none')`,
		`if(1 != count(${node}), 'none', string(${node}))`,
		`if(count(${node}) > 0 and count(${node}) < 2, string(${node}), 'none')`,
	]) {
		expect(
			readExpression(doc, registration(doc, slot, source), readEnv()),
		).toMatchObject({ kind: "bound", candidate: { kind: "if" }, equal: true });
		const authored = parseFormExpressionForSlot(
			doc,
			slot,
			source.replaceAll(node, "case-list-lookup-counts()"),
			new Map(),
		);
		if (!authored.ok || !authored.expression)
			throw new Error(JSON.stringify(authored));
		const context = slotContext(doc, slot, new Map());
		if (!context) throw new Error("The count calculation is missing.");
		expect(checkExpression(authored.expression, context).errors).toEqual([]);
	}
});

it.each([
	[`count(${node}[2])`, true],
	[
		`if(count(${node}) > 0 and count(${node}) < 2, string(${node}[1]), 'none')`,
		true,
	],
	[`if(count(${node}) = '0', 'none', string(${node}[1]))`, true],
	[`if(count(${node}) + 1 > 1, string(${node}[1]), 'none')`, true],
	[`if(count(${node}) + 1 >= 1, string(${node}[1]), 'none')`, false],
	[`if(count(${node}) = 0.0000000000005, 'none', string(${node}[1]))`, true],
	[`if(count(${node}) = 0.000000000001, 'none', string(${node}[1]))`, false],
	[`concat('Result: ', string(${node}[1]))`, false],
] as const)(
	"checks Web Apps using the reachable companion reads in %s",
	(source, allowed) => {
		const doc = document();
		const parsed = parseFormExpressionForSlot(
			doc,
			slot,
			source.replaceAll(node, "case-list-lookup-counts()"),
			new Map(),
		);
		if (!parsed.ok || !parsed.expression)
			throw new Error(JSON.stringify(parsed));
		const ctx = slotContext(
			produce(doc, (draft) => {
				draft.appSettings = structuredClone(NEW_APP_SETTINGS);
			}),
			slot,
			new Map(),
		);
		if (!ctx) throw new Error("The count calculation is missing.");
		const calculation = parsed.expression;
		const written = editDoc(doc, (doc) => {
			const field = doc.fields[FIELD];
			if (field.kind !== "hidden")
				throw new Error("The count calculation is missing.");
			field.calculate = calculation;
		});
		const unavailable = checkExpression(parsed.expression, ctx).errors.filter(
			({ reason }) => reason === "platform-unavailable",
		);
		expect(unavailable.map(({ platform }) => platform)).toEqual(
			allowed
				? []
				: [{ feature: "case-list-lookup-count", platform: "web-apps" }],
		);
		expect(contentRunsOn(written)).toEqual(
			allowed ? ["web-apps", "android"] : ["android"],
		);
	},
);

it("leaves the count empty in Android Preview without a companion response", () => {
	const doc = document();
	const input = buildEngineInput(doc, FORM, null);
	if (!input) throw new Error("Missing Preview form.");
	const engine = new FormEngine(
		input,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{ device: androidDevice() },
	);
	engine.evaluatePathsInto(engine.getAllPaths());
	expect(engine.getState("/data/lookup_count")?.value).toBe("");
});

it.each([".", "./."])(
	"checks a predicate against the selected lookup-count node read as %s",
	(self) => {
		const doc = document();
		const source = `count(${node}[number(${self}) >= 2])`;
		const fromHq = readExpression(
			doc,
			registration(doc, slot, source),
			readEnv(),
		);
		const authored = parseFormExpressionForSlot(
			doc,
			slot,
			"count(case-list-lookup-counts()[number(.) >= 2])",
			new Map(),
		);
		expect(authored).toMatchObject({ ok: true, expression: { kind: "count" } });
		if (fromHq.kind !== "bound" || !authored.ok)
			throw new Error("Missing filtered count.");
		expect(fromHq.equal).toBe(true);
		expect(fromHq.candidate).toEqual(authored.expression);
	},
);

it("keeps the ordered result sequence without attributing a position to a list", async () => {
	const source = `concat(count(${node}), ':', if(count(${node}) >= 2, string(${node}[2]), '-'))`;
	const doc = document();
	const bound = readExpression(doc, registration(doc, slot, source), readEnv());
	expect(bound).toMatchObject({
		kind: "bound",
		equal: true,
		candidate: {
			kind: "concat",
			parts: expect.arrayContaining([
				expect.objectContaining({ kind: "count" }),
				expect.objectContaining({ kind: "if" }),
			]),
		},
	});
	const attribute = source.replaceAll("'", "&apos;").replaceAll(">", "&gt;");
	const body = exportedBody(doc, {
		xml: (xml) => xml.replace(guardAttribute, attribute),
	});
	expect(
		Object.values(body._attachments as Record<string, string>).join(""),
	).toContain(attribute);
	const read = readHqApp(
		await inputFor(body, {
			appStrings: readingAppStrings(LOOKUP_CONTEXT_UNAVAILABLE),
		}),
	);
	if (read.kind === "account") throw new Error(JSON.stringify(read.findings));
	const held = Object.values(read.draft.doc.fields).find(
		(field) => field.id === "lookup_count",
	);
	if (held?.kind !== "hidden" || bound.kind !== "bound")
		throw new Error("Missing ordered lookup count.");
	expect(held.calculate).toEqual(bound.candidate);
	const output = exportedBody(read.draft.doc)._attachments as Record<
		string,
		string
	>;
	expect(Object.values(output).join("")).toContain(
		"/session/data/fingerprintquery[2]",
	);
	const input = buildEngineInput(
		read.draft.doc,
		read.draft.doc.formOrder[read.draft.doc.moduleOrder[0]][0],
		null,
	);
	if (!input) throw new Error("Missing Preview form.");
	const engine = new FormEngine(
		input,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{
			device: androidDevice(),
		},
	);
	engine.evaluatePathsInto(engine.getAllPaths());
	expect(engine.getState("/data/lookup_count")?.value).toBe("0:-");
});

it("keeps the identity of an opening value read through XPath predicates", () => {
	const opening = testUuid("companion-slot-used-by-opening-value");
	const doc = editDoc(document(), (doc) => {
		const config = doc.modules[MENU].caseListConfig;
		if (!config) throw new Error("Expected a case list.");
		delete config.deviceLookup;
		doc.forms[FORM].computedDatums = [
			{
				uuid: opening,
				key: "fingerprintquery",
				value: { kind: "term", term: { kind: "literal", value: "Clinic A" } },
			},
		];
	});
	const formula = `count(${node}[. = 'Clinic A'][1])`;
	const reading = readExpression(doc, registration(doc, slot, formula), {
		...readEnv(),
		computedDatums: new Map([[FORM, new Set(["fingerprintquery"])]]),
	});
	expect(reading).toMatchObject({ kind: "bound", equal: true });
	const authored = parseFormExpressionForSlot(
		doc,
		slot,
		`count(opening-value('fingerprintquery')[. = 'Clinic A'][1])`,
		new Map(),
	);
	if (reading.kind !== "bound" || !authored.ok)
		throw new Error(JSON.stringify({ reading, authored }));
	expect(authored.expression).toEqual(reading.candidate);
	expect(reading.candidate).toMatchObject({
		kind: "count",
		via: {
			kind: "filtered-nodes",
			of: {
				kind: "term",
				term: {
					kind: "session-datum",
					datum: { kind: "entry-value", datum: opening },
				},
			},
		},
	});
	expect(
		parseFormExpressionForSlot(
			doc,
			slot,
			"count(case-list-lookup-counts())",
			new Map(),
		),
	).toMatchObject({ ok: false });
	const renamed = editDoc(doc, (doc) => {
		const saved = doc.forms[FORM].computedDatums?.[0];
		if (!saved) throw new Error("Missing opening value.");
		saved.key = "clinic";
	});
	expect(
		projectFormExpression(renamed, slot, reading.candidate, "unavailable").text,
	).toBe("count(opening-value('clinic')[. = 'Clinic A'][1])");
});

const LINK = testUuid("lookup-count-link");
const SEEN = testUuid("lookup-count-opening-value");
const COMPANION_SLOT = testUuid("lookup-count-companion-slot");
const linkSlot: SlotContextRef = {
	entity: "form",
	uuid: FORM,
	slot: "form_link_condition",
	member: { linkUuid: LINK },
};
const openingSlot: SlotContextRef = {
	entity: "form",
	uuid: FORM,
	slot: "form_entry_value",
	member: { supplyUuid: SEEN },
};
const blank: Expression = {
	kind: "term",
	term: { kind: "literal", value: "" },
};
const carried = { kind: "selected-case" as const, module: MENU };
const datumSlot: SlotContextRef = {
	entity: "form",
	uuid: FORM,
	slot: "form_link_datum_xpath",
	member: { linkUuid: LINK, datum: carried },
};

/** The follow-up with a link back to itself, the case that link carries
 * and an opening value, each reading the counts the entry's frame holds. */
function frameReadingDocument(runsOnlyOnAndroid = true) {
	const placeholders = editDoc(document(), (doc) => {
		if (!runsOnlyOnAndroid) doc.appSettings = structuredClone(NEW_APP_SETTINGS);
		doc.forms[FORM].formLinks = [
			{
				uuid: LINK,
				condition: blank,
				target: { type: "this-form" },
				datums: [{ name: carried, xpath: blank }],
			},
		];
		doc.forms[FORM].computedDatums = [
			{ uuid: SEEN, key: "seen", value: blank },
		];
	});
	const authored = (ref: SlotContextRef, text: string) => {
		const parsed = parseFormExpressionForSlot(
			placeholders,
			ref,
			text,
			new Map(),
		);
		if (!parsed.ok || !parsed.expression)
			throw new Error(JSON.stringify(parsed));
		return parsed.expression;
	};
	const condition = authored(linkSlot, "count(case-list-lookup-counts()) > 0");
	const value = authored(
		openingSlot,
		"if(count(case-list-lookup-counts()) > 0, case-list-lookup-counts(1), 'none')",
	);
	const datum = authored(
		datumSlot,
		"if(count(case-list-lookup-counts()) > 0, 'visit-found', 'visit-none')",
	);
	const doc = editDoc(placeholders, (doc) => {
		doc.forms[FORM].formLinks = [
			{
				uuid: LINK,
				condition,
				target: { type: "this-form" },
				datums: [{ name: carried, xpath: datum }],
			},
		];
		doc.forms[FORM].computedDatums = [{ uuid: SEEN, key: "seen", value }];
	});
	return { doc, condition, value, datum };
}

it("checks the counts in an opening value and a link, which run on the entry's frame", () => {
	const { doc, condition, value, datum } = frameReadingDocument();
	for (const [ref, expression] of [
		[linkSlot, condition],
		[datumSlot, datum],
		[openingSlot, value],
	] as const) {
		const context = slotContext(doc, ref, new Map());
		if (!context) throw new Error(`Missing ${ref.slot}.`);
		expect(checkExpression(expression, context).errors).toEqual([]);
	}
});

it("refuses the counts by the lookup-count gate where no entry frame is evaluated", () => {
	const { doc } = frameReadingDocument();
	const counts: Expression = { kind: "case-list-lookup-counts", position: 1 };
	const places: readonly SlotContextRef[] = [
		{ entity: "module", uuid: MENU, slot: "case_list_filter" },
		{ entity: "module", uuid: MENU, slot: "module_display_condition" },
		{ entity: "form", uuid: FORM, slot: "form_display_condition" },
		{
			entity: "form",
			uuid: FORM,
			slot: "form_selection_source",
			member: { supplyUuid: implicitFormSelectionId(FORM, MENU) },
		},
	];
	for (const ref of places) {
		const context = slotContext(doc, ref, new Map());
		if (!context) throw new Error(`Missing ${ref.slot}.`);
		expect({
			slot: ref.slot,
			reasons: checkExpression(counts, context).errors.map(
				(error) => error.reason,
			),
		}).toEqual({ slot: ref.slot, reasons: ["case-list-lookup-count-slot"] });
	}
	// A record rule refuses `count(...)` of any node list before it reaches
	// the counts, so the link's own condition names the count rule there; a
	// later selection reads node lists and reaches the lookup-count gate.
	const { condition } = frameReadingDocument();
	const reasons = (ref: SlotContextRef) => {
		const context = slotContext(doc, ref, new Map());
		if (!context) throw new Error(`Missing ${ref.slot}.`);
		return checkExpression(condition, context).errors.map(
			({ reason, path }) => ({ reason, path }),
		);
	};
	for (const ref of places.slice(0, 3))
		expect(reasons(ref)).toEqual([{ reason: "count", path: ["left"] }]);
	expect(reasons(places[3] as SlotContextRef)).toEqual([
		{
			reason: "case-list-lookup-count-slot",
			path: ["left", "count", "via"],
		},
	]);
});

it("keeps Web Apps for a guarded link and refuses it for a read that needs a result", () => {
	const { doc, condition } = frameReadingDocument(false);
	const context = slotContext(doc, linkSlot, new Map());
	if (!context) throw new Error("Missing link condition.");
	expect(checkExpression(condition, context).errors).toEqual([]);
	const required = parseFormExpressionForSlot(
		doc,
		linkSlot,
		"case-list-lookup-counts(1) > 0",
		new Map(),
	);
	if (!required.ok || !required.expression)
		throw new Error(JSON.stringify(required));
	expect(
		checkExpression(required.expression, context).errors.map(
			({ platform }) => platform,
		),
	).toEqual([{ feature: "case-list-lookup-count", platform: "web-apps" }]);
});

it("holds the counts a link, its carried case and an opening value read through an HQ app reading", async () => {
	const { doc, condition, value, datum } = frameReadingDocument();
	const body = exportedBody(doc);
	const json = JSON.stringify(body);
	expect(json).toContain(
		"count(instance('commcaresession')/session/data/fingerprintquery) > 0",
	);
	const read = readHqApp(
		await inputFor(body, {
			appStrings: readingAppStrings(LOOKUP_CONTEXT_UNAVAILABLE),
		}),
		{ claims: "full" },
	);
	if (read.kind === "account") throw new Error(JSON.stringify(read.findings));
	const held = Object.values(read.draft.doc.forms).find(
		(form) => form.computedDatums !== undefined,
	);
	expect(held?.formLinks?.[0]?.condition).toEqual(condition);
	expect(held?.formLinks?.[0]?.datums?.[0]?.xpath).toEqual(datum);
	expect(held?.computedDatums?.[0]?.value).toEqual(value);
	expect([...read.claims.records()]).toContainEqual(
		expect.objectContaining({
			key: "session-path:session/data/fingerprintquery",
			entry: "expressions-and-data/companion-lookup-counts",
			standing: "held",
		}),
	);
	expect([...read.claims.records()]).not.toContainEqual(
		expect.objectContaining({
			entry: "expressions-and-data/session-data-fingerprintquery",
		}),
	);
});

it("refuses the counts in an opening value beside one named for the companion slot", () => {
	const { doc: framed, value } = frameReadingDocument();
	const doc = editDoc(framed, (doc) => {
		doc.forms[FORM].computedDatums = [
			{
				uuid: COMPANION_SLOT,
				key: "fingerprintquery",
				value: { kind: "term", term: { kind: "literal", value: "Clinic A" } },
			},
			{ uuid: SEEN, key: "seen", value },
		];
	});
	const context = slotContext(doc, openingSlot, new Map());
	if (!context) throw new Error("Missing opening value.");
	expect(formLogicFindings(value, context, doc)).toContainEqual(
		expect.objectContaining({
			code: "SESSION_DATUM_NOT_SUPPLIED",
			message: OPENING_VALUE_SHARES_COMPANION_SLOT_MESSAGE,
		}),
	);
	const source = `if(count(${node}) > 0, ${node}[1], 'none')`;
	expect(
		readExpression(doc, registration(doc, openingSlot, source), {
			...readEnv(),
			computedDatums: new Map([[FORM, new Set(["fingerprintquery", "seen"])]]),
		}),
	).not.toMatchObject({
		kind: "bound",
		candidate: {
			kind: "if",
			cond: { left: { via: { kind: "case-list-lookup-counts" } } },
		},
	});
});

it.each([
	"session/data[1]/fingerprintquery",
	"session[1]/data/fingerprintquery",
	"session/data/fingerprintquery/.",
])(
	"refuses a form calculate reading the counts spelled %s as not yet held",
	async (spelling) => {
		const odd = guardAttribute.replace(
			"count(instance(&apos;commcaresession&apos;)/session/data/fingerprintquery)",
			`count(instance(&apos;commcaresession&apos;)/${spelling})`,
		);
		expect(odd).not.toBe(guardAttribute);
		const body = exportedBody(document(), {
			xml: (xml) => xml.replace(guardAttribute, odd),
		});
		expect(
			Object.values(body._attachments as Record<string, string>).join(""),
		).toContain(odd);
		const read = readHqApp(
			await inputFor(body, {
				appStrings: readingAppStrings(LOOKUP_CONTEXT_UNAVAILABLE),
			}),
		);
		expect(read.kind).toBe("account");
		if (read.kind !== "account") return;
		expect(read.findings).toEqual([
			expect.objectContaining({
				code: "expressions-and-data/session-data-fingerprintquery",
				standing: "not-yet",
				place: expect.objectContaining({
					kind: "question",
					path: "lookup_count",
				}),
			}),
		]);
	},
);

it("refuses an opening value and a link reading the counts by another path as not yet held", async () => {
	const { doc } = frameReadingDocument();
	const body = JSON.parse(
		JSON.stringify(exportedBody(doc)).replaceAll(
			"session/data/fingerprintquery",
			"session/data[1]/fingerprintquery",
		),
	);
	const read = readHqApp(
		await inputFor(body, {
			appStrings: readingAppStrings(LOOKUP_CONTEXT_UNAVAILABLE),
		}),
	);
	expect(read.kind).toBe("account");
	if (read.kind !== "account") return;
	const form = expect.objectContaining({ kind: "form", menu: 0, form: 0 });
	expect(read.findings).toEqual(
		expect.arrayContaining(
			["datum_function", "xpath"].map((name) =>
				expect.objectContaining({
					code: "expressions-and-data/session-data-fingerprintquery",
					standing: "not-yet",
					place: form,
					detail: expect.objectContaining({ name }),
				}),
			),
		),
	);
});

it("holds a link reading the opening value named for the companion slot and the counts after it", async () => {
	const { doc: framed, condition, datum } = frameReadingDocument();
	const doc = editDoc(framed, (doc) => {
		doc.forms[FORM].computedDatums = [
			{
				uuid: COMPANION_SLOT,
				key: "fingerprintquery",
				value: { kind: "term", term: { kind: "literal", value: "Clinic A" } },
			},
		];
	});
	const read = readHqApp(
		await inputFor(exportedBody(doc), {
			appStrings: readingAppStrings(LOOKUP_CONTEXT_UNAVAILABLE),
		}),
		{ claims: "full" },
	);
	if (read.kind === "account") throw new Error(JSON.stringify(read.findings));
	const link = Object.values(read.draft.doc.forms).find(
		(form) => form.formLinks !== undefined,
	)?.formLinks?.[0];
	// Core evaluates the link after the named opening value is computed, so
	// the slot holds that value first and the counts after it.
	const mixed = (expression: Expression): Expression =>
		JSON.parse(
			JSON.stringify(expression).replaceAll(
				'{"kind":"case-list-lookup-counts"}',
				'{"kind":"case-list-lookup-counts","includesOpeningValue":true}',
			),
		);
	expect(link?.condition).toEqual(mixed(condition));
	expect(link?.datums?.[0]?.xpath).toEqual(mixed(datum));
	const records = [...read.claims.records()].filter(
		({ key }) => key === "session-path:session/data/fingerprintquery",
	);
	expect(records.length).toBeGreaterThan(0);
	expect(records).toEqual(
		records.map(() =>
			expect.objectContaining({
				entry: "expressions-and-data/companion-lookup-values",
				standing: "held",
			}),
		),
	);
});
