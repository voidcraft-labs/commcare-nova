import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import type { CaseOperation } from "@/lib/domain";
import {
	count,
	dateCoerce,
	dateLiteral,
	eq,
	formField,
	ifExpr,
	literal,
	term,
	today,
} from "@/lib/domain/expression";
import type { SubmissionMutation } from "../caseDataBindingTypes";
import { operationFormFieldRefs } from "../caseOperationInputs";
import {
	caseCalculationRoots,
	decodeWorkerAnswer,
	encodeWorkerAnswer,
	type FormWorkerAnswer,
	formNeedsWorkerHistory,
} from "../formWorkerHistory";
import { unpackSubmissionWorkerHistory } from "../workerHistoryArchive";
import { packSubmissionWorkerHistory } from "../workerHistoryTransport";

it.each(["relative", "absolute"] as const)(
	"includes the %s candidate read in replay while current() stays in the origin",
	(spelling) => {
		const rows = testUuid("rows");
		const hidden = testUuid("row-hidden");
		const requested = testUuid("requested");
		const labels = term({
			kind: "form-node",
			node: {
				kind: "form-case-effect",
				operation: testUuid("save-row"),
				facet: { role: "property", name: "label" },
			},
			spelling: "absolute",
			filters: [
				{
					step: { kind: "field", uuid: rows },
					where: [
						eq(
							{ ...formField(hidden), spelling },
							{ ...formField(requested), spelling: "current" },
						),
					],
				},
			],
		});
		const operation: CaseOperation = {
			uuid: testUuid("count-labels"),
			id: "count_labels",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			writes: [{ property: "matches", value: count(labels) }],
		};
		expect(operationFormFieldRefs([operation], undefined, [])).toEqual(
			new Set([requested]),
		);
		expect(operationFormFieldRefs([operation], "all", [])).toEqual(
			new Set([hidden, requested]),
		);
	},
);

it.each([
	{ role: "case-name" },
	{ role: "case-id" },
	{ role: "owner-id" },
	{ role: "link", name: "parent" },
] as const)(
	"replays a copied $role only when the case block keeps the answer itself",
	(facet) => {
		const form = testUuid("direct-case-copy");
		const change = testUuid("case-change");
		const answer = testUuid("case-value");
		const copy = testUuid("copied-value");
		for (const raw of [true, false]) {
			const value = term(formField(answer));
			const operation: CaseOperation =
				facet.role === "case-id"
					? {
							uuid: change,
							id: "close_case",
							action: "close",
							caseType: "patient",
							target: { kind: "expression", expr: value },
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "close_case"],
								keepTargetId: raw ? true : undefined,
							},
						}
					: {
							uuid: change,
							id: "make_case",
							action: "create",
							target: { kind: "new" },
							caseType: "patient",
							name: value,
							owner: value,
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "make_case"],
								createScalars: raw
									? { rawName: true, rawOwner: true }
									: undefined,
							},
							links: [
								{
									identifier: "parent",
									relationship: "child",
									targetType: "patient",
									target: { kind: "expression", expr: value },
									keepTargetId: raw ? true : undefined,
								},
							],
						};
			const doc = buildDoc(
				{
					caseTypes: [{ name: "patient", properties: [] }],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							forms: [
								{
									uuid: form,
									name: "Visit",
									type: "followup",
									closeCondition: eq(formField(copy), literal("01")),
									fields: [
										{ uuid: answer, kind: "text", id: "value" },
										{
											uuid: copy,
											kind: "hidden",
											id: "copy",
											calculate: term({
												kind: "form-node",
												node: {
													kind: "form-case-effect",
													operation: change,
													facet,
												},
												spelling: "absolute",
											}),
										},
									],
								},
							],
						},
					],
				},
				(draft) => {
					const source = draft.forms[form];
					source.caseOperations = [...(source.caseOperations ?? []), operation];
				},
			);
			expect(formNeedsWorkerHistory(doc, form)).toBe(raw);
		}
	},
);

it.each([
	[1, true],
	["2", false],
] as const)(
	"checks a copied Hidden Value with a %j branch only when it can hold a number",
	(branch, needsHistory) => {
		const form = testUuid("copy-form");
		const visits = testUuid("visits");
		const source = testUuid("source");
		const copy = testUuid("copy");
		const doc = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: form,
							name: "Visit",
							type: "followup",
							closeCondition: eq(formField(copy), literal("01")),
							fields: [
								{ uuid: visits, kind: "int", id: "visits" },
								{
									uuid: source,
									kind: "hidden",
									id: "source",
									calculate: ifExpr(
										eq(formField(visits), literal(1)),
										term(literal(branch)),
										term(literal("1")),
									),
								},
								{
									uuid: copy,
									kind: "hidden",
									id: "copy",
									// depend() returns its first argument and tracks
									// the number in its second argument as a trigger.
									calculate: {
										kind: "call",
										fn: "depend",
										args: [term(formField(source)), term(formField(visits))],
									},
								},
							],
						},
					],
				},
			],
		});
		expect(formNeedsWorkerHistory(doc, form)).toBe(needsHistory);
		expect(caseCalculationRoots(doc, form, new Set([copy]))).toEqual(
			new Set(needsHistory ? [copy] : []),
		);
	},
);

it.each([
	[false, false, false],
	[true, false, false],
	[false, true, false],
	[true, true, false],
	[false, true, true],
	[true, true, true],
] as const)(
	"checks the source of a copied day (variable day %s, timestamp source %s, automatic copy %s)",
	(calculated, clock, automatic) => {
		const form = testUuid("day-comparison");
		const name = testUuid("name");
		const source = testUuid("day-source");
		const copy = testUuid("day-copy");
		const doc = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: form,
							name: "Visit",
							type: "followup",
							closeCondition: eq(formField(copy), dateLiteral("0021-06-15")),
							fields: [
								{ uuid: name, kind: "text", id: "name" },
								{
									uuid: source,
									kind: "hidden",
									id: "day_source",
									...(clock && { answerType: "datetime" as const }),
									calculate: ifExpr(
										eq(formField(name), literal("Ada")),
										today(),
										calculated
											? dateCoerce(term(literal("0021-06-15")))
											: today(),
									),
								},
								{
									uuid: copy,
									kind: "hidden",
									id: "day_copy",
									...(!automatic && { answerType: "date" as const }),
									calculate: term(formField(source)),
								},
							],
						},
					],
				},
			],
		});
		expect(formNeedsWorkerHistory(doc, form)).toBe(calculated);
		// Reading the original timestamp first must not hide a later day use.
		for (const order of [
			[source, copy],
			[copy, source],
		]) {
			expect(caseCalculationRoots(doc, form, new Set(order))).toEqual(
				new Set(calculated ? (clock ? [copy] : [copy, source]) : []),
			);
		}
	},
);

it("keeps a narrative's complete edit history within the form submission body limit", () => {
	const path = "/data/visits[0]/worker_narrative";
	const narrative = "Visit detail 😀 ".repeat(200);
	const encoded: FormWorkerAnswer[] = [];
	let previous: string | undefined;
	for (const next of [
		...Array.from({ length: narrative.length }, (_, index) =>
			narrative.slice(0, index + 1),
		),
		narrative.slice(0, 40),
		"different answer",
		"",
	]) {
		encoded.push(encodeWorkerAnswer(previous, { path, value: next }));
		previous = next;
	}
	expect(Buffer.byteLength(JSON.stringify(encoded))).toBeLessThan(400_000);
	let decoded: string | undefined;
	for (const [index, answer] of encoded.entries()) {
		decoded = decodeWorkerAnswer(decoded, answer)?.value;
		if (index < narrative.length)
			expect(decoded).toBe(narrative.slice(0, index + 1));
	}
	expect(decoded).toBe("");
	expect(
		decodeWorkerAnswer("short", { path, value: "suffix", keepPrefix: 100 }),
	).toBeUndefined();
});

it("keeps both unchanged ends when editing a long note in place", () => {
	const path = "/data/worker_narrative";
	const original = "Visit detail 😀 ".repeat(1024);
	const introduction =
		"During the seasonal rounds, the worker met with both residents present. ";
	const encoded: FormWorkerAnswer[] = [];
	let previous: string | undefined;
	for (const text of [
		original,
		...Array.from(
			{ length: introduction.length },
			(_, index) => introduction.slice(0, index + 1) + original,
		),
		`${introduction}${original.slice(0, 100)}[checked]${original.slice(100)}`,
	]) {
		const answer = encodeWorkerAnswer(previous, { path, value: text });
		encoded.push(answer);
		expect(decodeWorkerAnswer(previous, answer)?.value).toBe(text);
		previous = text;
	}
	expect(Buffer.byteLength(JSON.stringify(encoded))).toBeLessThan(32_000);
	expect(
		decodeWorkerAnswer("short", {
			path,
			value: "x",
			keepPrefix: 3,
			keepSuffix: 3,
		}),
	).toBeUndefined();
});

it("packs a long form history below the action limit and restores the same receipt input", async () => {
	const mutation: SubmissionMutation = {
		kind: "survey",
		formUuid: "form",
		entryKey: "entry",
		attachmentRefs: [],
		operationAnswers: {
			root: [],
			repeats: [],
			workerHistory: {
				actions: Array.from({ length: 12_000 }, (_, index) => ({
					kind: "answers",
					answers: [
						{
							path: "/data/worker_interview/observation",
							value: "x",
							...(index > 0 && { keepPrefix: index }),
						},
					],
				})),
				reads: [],
			},
		},
	};
	expect(Buffer.byteLength(JSON.stringify(mutation))).toBeGreaterThan(
		1024 * 1024,
	);
	const packed = await packSubmissionWorkerHistory(mutation);
	expect(packed.mutation.operationAnswers?.workerHistory).toBeUndefined();
	const archive = packed.historyData;
	expect(archive).toEqual(expect.any(String));
	expect(archive?.length).toBeLessThan(64 * 1024);
	expect(
		await unpackSubmissionWorkerHistory(packed.mutation, packed.historyData),
	).toEqual(mutation);
	await expect(
		unpackSubmissionWorkerHistory(mutation, packed.historyData),
	).rejects.toMatchObject({
		name: "CaptureSubmissionRejectedError",
	});
});
