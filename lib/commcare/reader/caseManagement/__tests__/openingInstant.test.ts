import { findAll } from "domutils";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { committed } from "@/lib/deployment/hqChanges/__tests__/hqChangeReadings";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	heldClosed,
	PHONE_FIELD,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import type { BlueprintDoc } from "@/lib/domain";
import {
	dateCoerce,
	type Expression,
	eq,
	formField,
	ifExpr,
	literal,
	now,
	term,
	today,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { parseXml } from "../../../xmlParse";
import { canonDocument } from "../../canon";
import { readHqApp } from "./heldReading";

const CLOCK = testUuid("opening-stamp");
const key = { property: "date_opened" };
const instant = term(formField(CLOCK));

/** A follow-up with a held time question and a separate Hidden Value. */
function followUp(binding: "automatic" | "datetime", placed: boolean) {
	return editDoc(heldClosed(), (draft) => {
		draft.fields[CLOSED_FIELD] = {
			kind: "time",
			id: "time",
			uuid: CLOSED_FIELD,
			label: proseText("Time"),
		};
		draft.fields[CLOCK] = {
			kind: "hidden",
			id: "stamp",
			uuid: CLOCK,
			...(binding === "datetime" && { answerType: "datetime" as const }),
			calculate: now(),
		};
		draft.fieldOrder[FORM].push(CLOCK);
		draft.fieldParent[CLOCK] = FORM;
		const update = draft.forms[FORM].caseOperations?.find(
			(one) => one.uuid === HELD,
		);
		if (!update) throw new Error("Missing the follow-up update.");
		if (placed)
			update.placement = {
				kind: "save-to-case",
				path: ["nova_operations", "review"],
			};
		update.writes = [
			{ ...key, value: term(formField(CLOSED_FIELD)), reservedName: true },
		];
	});
}

/** This saved document has to work before the first edit or replay. */
function savedWith(held: BlueprintDoc, value: Expression) {
	return editDoc(held, (draft) => {
		const update = draft.forms[FORM].caseOperations?.find(
			(one) => one.uuid === HELD,
		);
		if (!update) throw new Error("Missing the follow-up update.");
		update.writes = [{ ...key, value }];
	});
}

function openingWrites(doc: BlueprintDoc) {
	return (doc.forms[FORM].caseOperations ?? []).flatMap((operation) =>
		(operation.writes ?? []).filter((write) => write.property === key.property),
	);
}

/** Inspect the two actual binds. Reading a formatted timestamp as a bare
 * clock would change the next submission to the worker's calendar day. */
function openingCalculation(
	body: Record<string, unknown>,
	formula: string | RegExp = "now()",
	id = "review",
) {
	const attachments = body._attachments;
	if (!attachments || typeof attachments !== "object")
		throw new Error("Missing the exported form.");
	const [xml] = Object.values(attachments);
	if (typeof xml !== "string") throw new Error("Expected an XML attachment.");
	const binds = findAll((node) => node.name === "bind", parseXml(xml).children);
	const bind = (path: string) => {
		const found = binds.filter((node) => node.attribs.nodeset === path);
		expect(found).toHaveLength(1);
		return found[0].attribs;
	};
	const stamp = bind("/data/stamp");
	expect(stamp.type).toBe("xsd:dateTime");
	if (typeof formula === "string") expect(stamp.calculate).toBe(formula);
	else expect(stamp.calculate).toMatch(formula);
	return bind(`/data/nova_operations/${id}/case/update/date_opened`).calculate;
}

async function publishAndRead(doc: BlueprintDoc) {
	const published = servedExport(doc);
	const calculation = openingCalculation(published.body);
	const result = readHqApp(await readBackInput(doc, published));
	expect(result.defects).toEqual([]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const back = result.draft.doc;
	expect(back.fields[CLOCK]).toMatchObject({
		kind: "hidden",
		answerType: "datetime",
		calculate: now(),
	});
	expect(openingWrites(back)).toEqual(openingWrites(doc));
	const expected = canonDocument(doc);
	expect(back.fields[CLOCK]).toEqual(expected.fields[CLOCK]);
	expect(openingWrites(back)).toEqual(openingWrites(expected));
	expect(openingCalculation(servedExport(back).body)).toBe(calculation);
	return calculation;
}

it.each([
	["automatic", false],
	["automatic", true],
	["datetime", false],
	["datetime", true],
] as const)(
	"keeps a saved %s opening instant through edits, replay and publish (placed %s)",
	async (binding, placed) => {
		const held = followUp(binding, placed);
		const saved = savedWith(held, instant);
		const renamed = committed(saved, [
			{ kind: "setAppName", name: "Updated visits" },
		]);
		expect(renamed.appName).toBe("Updated visits");
		const edit = admitMutationBatch([
			{
				kind: "updateForm",
				uuid: FORM,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: HELD,
					key,
					patch: { value: instant },
				},
			},
		]);
		const replay = appliedBatch(held, edit).doc;
		for (const doc of [renamed, committed(held, edit), replay])
			expect(openingWrites(doc)).toEqual([{ ...key, value: instant }]);

		const calculation = await publishAndRead(saved);
		expect(calculation).toContain("if(/data/stamp = '', '', concat(");
		expect(calculation).toContain("format-date(coalesce(/data/stamp, '')");
		expect(calculation).toContain("'000Z'");
	},
);

it.each([
	["before", false],
	["after", false],
	["before", true],
	["after", true],
] as const)(
	"keeps the opening instant %s a second save (another case %s)",
	async (order, anotherCase) => {
		const saved = editDoc(
			savedWith(followUp("datetime", true), instant),
			(draft) => {
				const property = {
					name: "recorded_at",
					label: proseText("Recorded at"),
					data_type: "datetime" as const,
				};
				const operations = draft.forms[FORM].caseOperations;
				const operation = operations?.find((one) => one.uuid === HELD);
				if (!operations || !operation?.writes)
					throw new Error("Missing the visit.");
				const other = { property: property.name, value: instant };
				if (anotherCase) {
					draft.caseTypes?.push({ name: "receipt", properties: [property] });
					operations.splice(
						operations.indexOf(operation) + (order === "before" ? 1 : 0),
						0,
						{
							uuid: testUuid("opening-receipt"),
							id: "receipt",
							action: "create",
							caseType: "receipt",
							target: { kind: "new" },
							name: term(literal("Visit receipt")),
							writes: [other],
						},
					);
				} else {
					draft.caseTypes?.[0].properties.push(property);
					operation.writes.splice(order === "before" ? 1 : 0, 0, other);
				}
			},
		);
		const renamed = committed(saved, [{ kind: "setAppName", name: "Visits" }]);
		expect(openingWrites(renamed)).toEqual([{ ...key, value: instant }]);
		expect(await publishAndRead(renamed)).toContain("format-date(");
	},
);

it.each(["conditional", "today"] as const)(
	"keeps a bare %s opening update on its calendar day through two publishes",
	async (kind) => {
		const conditional = kind === "conditional";
		let saved = savedWith(
			followUp(conditional ? "datetime" : "automatic", true),
			instant,
		);
		saved = editDoc(saved, (draft) => {
			const field = draft.fields[CLOCK];
			if (field.kind !== "hidden") throw new Error("Missing the clock.");
			field.calculate = conditional
				? ifExpr(eq(formField(PHONE_FIELD), literal("")), now(), today())
				: today();
		});
		for (let pass = 0; pass < 2; pass++) {
			const published = servedExport(saved);
			expect(
				openingCalculation(
					published.body,
					conditional ? /if\(.*now\(\).*today\(\)/ : "today()",
				),
			).toBe("/data/stamp");
			const expected = canonDocument(saved);
			const result = readHqApp(await readBackInput(saved, published));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			saved = result.draft.doc;
			expect(openingWrites(saved)).toEqual([
				{ ...key, value: dateCoerce(instant) },
			]);
			expect(openingWrites(saved)).toEqual(openingWrites(expected));
			expect(saved.fields[CLOCK]).toEqual(expected.fields[CLOCK]);
		}
	},
);

function openingOnOwnCase(doc: BlueprintDoc) {
	return editDoc(doc, (draft) => {
		const ops = draft.forms[FORM].caseOperations;
		const own = ops?.find((op) => op.action === "own");
		if (!ops || !own?.writes) throw new Error("Missing own update.");
		own.writes.push({ ...key, value: instant });
		draft.forms[FORM].caseOperations = [own];
	});
}

it.each([
	["additional", "datetime", false],
	["additional", "automatic", true],
	["own", "datetime", false],
	["own", "automatic", true],
] as const)(
	"keeps the opening day of %s case from a copied %s conditional clock (two copies %s)",
	async (target, binding, twice) => {
		const base = followUp(binding, target !== "own");
		const source = editDoc(base, (draft) => {
			let value: Expression = ifExpr(
				eq(formField(PHONE_FIELD), literal("")),
				now(),
				today(),
			);
			for (const id of twice ? ["source", "relay"] : ["source"]) {
				const uuid = testUuid(`opening-${id}`);
				draft.fields[uuid] = {
					kind: "hidden",
					id,
					uuid,
					answerType: "datetime",
					calculate: value,
				};
				draft.fieldParent[uuid] = FORM;
				const order = draft.fieldOrder[FORM];
				order.splice(order.indexOf(CLOCK), 0, uuid);
				value = term(formField(uuid));
			}
			const field = draft.fields[CLOCK];
			if (field.kind !== "hidden") throw new Error("Missing the clock.");
			field.calculate = value;
		});
		let saved =
			target === "own" ? openingOnOwnCase(source) : savedWith(source, instant);
		const path = twice ? "/data/relay" : "/data/source";
		const operation = target === "own" ? "patient" : "review";
		for (let pass = 0; pass < 2; pass++) {
			const published = servedExport(saved);
			expect(openingCalculation(published.body, path, operation)).toBe(
				"/data/stamp",
			);
			const result = readHqApp(await readBackInput(saved, published));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const expected = canonDocument(saved);
			saved = result.draft.doc;
			expect(openingWrites(saved)).toEqual([
				{ ...key, value: dateCoerce(instant) },
			]);
			expect(openingWrites(saved)).toEqual(openingWrites(expected));
			expect(saved.fields[CLOCK]).toEqual(expected.fields[CLOCK]);
		}
	},
);

it("keeps a new calculation's own opening instant when a branch copies a mixed clock", async () => {
	const source = testUuid("conditional-clock");
	const saved = editDoc(
		savedWith(followUp("datetime", true), instant),
		(draft) => {
			const condition = eq(formField(PHONE_FIELD), literal(""));
			draft.fields[source] = {
				kind: "hidden",
				id: "source",
				uuid: source,
				answerType: "datetime",
				calculate: ifExpr(condition, now(), today()),
			};
			draft.fieldParent[source] = FORM;
			draft.fieldOrder[FORM].unshift(source);
			const field = draft.fields[CLOCK];
			if (field.kind !== "hidden") throw new Error("Missing the clock.");
			field.calculate = ifExpr(condition, term(formField(source)), now());
		},
	);
	const published = servedExport(saved);
	expect(openingCalculation(published.body, /if\(.*source.*now\(\)/)).toContain(
		"format-date(",
	);
	const result = readHqApp(await readBackInput(saved, published));
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	expect(openingWrites(result.draft.doc)).toEqual([{ ...key, value: instant }]);
});

it("keeps a bare HQ clock as a calendar day through publish", async () => {
	const day = savedWith(followUp("datetime", true), dateCoerce(instant));
	expect(await publishAndRead(day)).toBe("/data/stamp");
});

it.each(["text", "untyped"] as const)(
	"refuses a lost opening instant at export admission under a %s bind",
	(binding) => {
		const saved = savedWith(followUp("automatic", true), instant);
		const mixed = editDoc(saved, (draft) => {
			const field = draft.fields[CLOCK];
			if (field.kind !== "hidden") throw new Error("Missing the clock.");
			field.answerType = binding;
			field.calculate = ifExpr(
				eq(formField(PHONE_FIELD), literal("")),
				now(),
				today(),
			);
		});
		const verdict = mutationCommitVerdict(
			mixed,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(
			verdict.ok ? [] : verdict.findings.map(({ code }) => code),
		).toContain("HIDDEN_VALUE_WRITER_TYPE_MISMATCH");
	},
);

it("refuses an unmarked opening clock that can also give unrelated text", () => {
	const saved = savedWith(followUp("datetime", true), instant);
	const mixed = editDoc(saved, (draft) => {
		const field = draft.fields[CLOCK];
		if (field.kind !== "hidden") throw new Error("Missing the clock.");
		field.calculate = ifExpr(
			eq(formField(PHONE_FIELD), literal("")),
			now(),
			term(literal("unknown")),
		);
	});
	const verdict = mutationCommitVerdict(mixed, [], LOOKUP_CONTEXT_UNAVAILABLE);
	expect(verdict.ok ? [] : verdict.findings.map(({ code }) => code)).toContain(
		"HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
	);
});
