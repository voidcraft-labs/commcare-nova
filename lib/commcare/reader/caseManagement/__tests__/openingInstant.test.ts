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
	coalesce,
	dateCoerce,
	type Expression,
	eq,
	formatDate,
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

function openingOnOwnCase(doc: BlueprintDoc, value: Expression) {
	return editDoc(doc, (draft) => {
		const ops = draft.forms[FORM].caseOperations;
		const own = ops?.find((op) => op.action === "own");
		if (!ops || !own?.writes) throw new Error("Missing own update.");
		own.writes.push({ ...key, value });
		draft.forms[FORM].caseOperations = [own];
	});
}

// Older Nova exports contain a bare update even when the answer itself
// has an explicit date and time bind. The same calculation can also be
// saved with its formatter. The update decides which value to keep.
it.each([
	["conditional", false, /if\(.*now\(\).*today\(\)/],
	["copy", false, "/data/source"],
	["chain", true, "/data/relay"],
	["automatic chain", false, "/data/relay"],
	["choice", false, /if\(.*source.*now\(\)/],
	["two sources", true, /if\(.*source.*other/],
] as const)(
	"keeps bare and formatted opening updates distinct through two publishes (%s, own %s)",
	async (kind, own, formula) => {
		const source = editDoc(
			followUp(kind === "automatic chain" ? "automatic" : "datetime", !own),
			(draft) => {
				const addClock = (id: string, calculate: Expression) => {
					const uuid = testUuid(`opening-${id}`);
					draft.fields[uuid] = {
						kind: "hidden",
						id,
						uuid,
						answerType: "datetime",
						calculate,
					};
					draft.fieldParent[uuid] = FORM;
					const order = draft.fieldOrder[FORM];
					order.splice(order.indexOf(CLOCK), 0, uuid);
					return term(formField(uuid));
				};
				const field = draft.fields[CLOCK];
				if (field.kind !== "hidden") throw new Error("Missing the clock.");
				const when = (value: string) =>
					eq(formField(PHONE_FIELD), literal(value));
				const mixed = ifExpr(when(""), now(), today());
				if (kind === "conditional") field.calculate = mixed;
				else {
					const first = addClock("source", mixed);
					if (kind === "copy") field.calculate = first;
					if (kind === "chain" || kind === "automatic chain")
						field.calculate = addClock("relay", first);
					if (kind === "choice")
						field.calculate = ifExpr(when("1"), first, now());
					if (kind === "two sources") {
						const other = addClock("other", ifExpr(when("2"), today(), now()));
						field.calculate = ifExpr(when("1"), first, other);
					}
				}
			},
		);
		// Only a direct write supplies the automatic final copy's bind.
		// The explicit chains above also exercise the calendar projection.
		for (const value of kind === "automatic chain"
			? [instant]
			: [dateCoerce(instant), instant]) {
			let saved = own
				? openingOnOwnCase(source, value)
				: savedWith(source, value);
			for (let pass = 0; pass < 2; pass++) {
				const published = servedExport(saved);
				const update = openingCalculation(
					published.body,
					formula,
					own ? "patient" : "review",
				);
				if (value.kind === "date-coerce") expect(update).toBe("/data/stamp");
				else expect(update).toContain("format-date(coalesce(/data/stamp, '')");
				const result = readHqApp(await readBackInput(saved, published));
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				const expected = canonDocument(saved);
				saved = result.draft.doc;
				expect(openingWrites(saved)).toEqual([{ ...key, value }]);
				expect(openingWrites(saved)).toEqual(openingWrites(expected));
				expect(saved.fields[CLOCK]).toEqual(expected.fields[CLOCK]);
			}
		}
	},
);

it.each([false, true])(
	"keeps an automatic opening calculation of today on its day (another write %s)",
	async (sibling) => {
		const doc = editDoc(
			savedWith(followUp("automatic", true), instant),
			(draft) => {
				const field = draft.fields[CLOCK];
				if (field.kind !== "hidden") throw new Error("Missing the clock.");
				field.calculate = today();
				if (sibling) {
					draft.caseTypes?.[0].properties.push({
						name: "visit_day",
						label: proseText("Visit day"),
						data_type: "text",
					});
					const update = draft.forms[FORM].caseOperations?.find(
						(one) => one.uuid === HELD,
					);
					if (!update?.writes) throw new Error("Missing the update.");
					update.writes.push({ property: "visit_day", value: instant });
				}
			},
		);
		const published = servedExport(doc);
		expect(openingCalculation(published.body, "today()")).toBe("/data/stamp");
		const result = readHqApp(await readBackInput(doc, published));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const expected = canonDocument(doc);
		const back = result.draft.doc;
		expect(openingWrites(back)).toEqual([
			{ ...key, value: dateCoerce(instant) },
		]);
		expect(openingWrites(back)).toEqual(openingWrites(expected));
		const rows = (document: BlueprintDoc) =>
			document.forms[FORM].caseOperations?.find((one) => one.uuid === HELD)
				?.writes;
		expect(rows(back)).toEqual(rows(expected));
		if (sibling)
			expect(rows(back)).toContainEqual({
				property: "visit_day",
				value: dateCoerce(instant),
			});
		expect(back.fields[CLOCK]).toEqual(expected.fields[CLOCK]);
		expect(openingCalculation(servedExport(back).body, "today()")).toBe(
			"/data/stamp",
		);
	},
);

it.each([
	"mixed",
	"mixed sibling",
	"text",
	"text sibling",
	"coalesce sibling",
	"constant sibling",
] as const)(
	"keeps an ISO calendar calculation through two publishes (%s)",
	async (example) => {
		const sibling = example.endsWith("sibling");
		const mixed = example.startsWith("mixed");
		const calendarOnly =
			example === "coalesce sibling" || example === "constant sibling";
		let doc = editDoc(
			savedWith(followUp("automatic", true), instant),
			(draft) => {
				const field = draft.fields[CLOCK];
				if (field.kind !== "hidden") throw new Error("Missing the clock.");
				const iso = formatDate(today(), "%Y-%m-%d");
				field.calculate =
					example === "coalesce sibling"
						? coalesce(today(), iso)
						: example === "constant sibling"
							? ifExpr(term(literal(true)), today(), iso)
							: mixed
								? ifExpr(
										eq(formField(PHONE_FIELD), literal("text")),
										iso,
										today(),
									)
								: iso;
				if (!sibling) return;
				draft.caseTypes?.[0].properties.push({
					name: "visit_day",
					label: proseText("Visit day"),
					data_type: "text",
				});
				const update = draft.forms[FORM].caseOperations?.find(
					(one) => one.uuid === HELD,
				);
				if (!update?.writes) throw new Error("Missing the update.");
				update.writes.push({ property: "visit_day", value: instant });
			},
		);
		const rows = (source: BlueprintDoc) =>
			source.forms[FORM].caseOperations?.find((one) => one.uuid === HELD)
				?.writes;
		for (let pass = 0; pass < 2; pass++) {
			const published = servedExport(doc);
			expect(openingCalculation(published.body, /format-date/)).toBe(
				"/data/stamp",
			);
			const read = readHqApp(await readBackInput(doc, published));
			if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
			const expected = canonDocument(doc);
			doc = read.draft.doc;
			expect(rows(doc)).toEqual(
				calendarOnly
					? [
							{ ...key, value: dateCoerce(instant) },
							{ property: "visit_day", value: dateCoerce(instant) },
						]
					: [
							{ ...key, value: instant, ...(mixed && { reservedName: true }) },
							...(sibling
								? [
										{
											property: "visit_day",
											value: instant,
											untypedAnswer: true,
										},
									]
								: []),
						],
			);
			expect(rows(doc)).toEqual(rows(expected));
			expect(doc.fields[CLOCK]).toEqual(expected.fields[CLOCK]);
			expect(
				openingCalculation(servedExport(expected).body, /format-date/),
			).toBe("/data/stamp");
		}
	},
);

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
