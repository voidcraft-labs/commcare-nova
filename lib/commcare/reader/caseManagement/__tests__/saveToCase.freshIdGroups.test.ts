import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "./heldReading";

const guardian = {
	identifier: "guardian",
	targetType: "household",
	relationship: "child",
} as const;

type Visit =
	| { type: "survey"; repeated: boolean }
	| { type: "registration"; connect: "always" | "same" | "independent" };

/** The survey creates and converts in one group. The registration
 * creates before either group decides whether to run. */
function visitForm(visit: Visit) {
	const { type } = visit;
	const repeated = type === "survey" && visit.repeated;
	const form = testUuid("visit-form");
	const entries = testUuid("entries");
	const answer = testUuid("answer");
	const other = testUuid("other");
	const independent =
		type === "registration" && visit.connect === "independent";
	const member = testUuid("member");
	const convert = testUuid("convert");
	const connect = testUuid("connect");
	const target = { kind: "op", opUuid: member } as const;
	const name = term(formField(answer));
	const relevant = eq(name, literal("visit"));
	const scope = repeated ? { forEach: { repeat: entries } } : {};
	const groups = [
		f({
			kind: "group",
			id: "visits",
			relevant,
			children: [
				...(type === "survey"
					? [f({ kind: "case_change", id: "member", operationUuid: member })]
					: []),
				f({ kind: "case_change", id: "convert", operationUuid: convert }),
			],
		}),
		f({
			kind: "group",
			id: "connections",
			...((type === "survey" || visit.connect !== "always") && {
				relevant: eq(
					term(formField(independent ? other : answer)),
					literal("visit"),
				),
			}),
			children: [
				f({ kind: "case_change", id: "connect", operationUuid: connect }),
			],
		}),
	];
	const fields = [
		f({ kind: "text", id: "answer", uuid: answer }),
		...(independent ? [f({ kind: "text", id: "other", uuid: other })] : []),
		...groups,
	];
	return buildDoc(
		{
			caseTypes: [
				{ name: "member", properties: [] },
				{ name: "visit", properties: [] },
				{ name: "household", properties: [] },
			],
			modules: [
				{
					name: "Members",
					...(type === "registration" && {
						caseType: "member",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
					}),
					forms: [
						{
							uuid: form,
							name: "Visit",
							type,
							fields: repeated
								? [
										f({
											kind: "repeat",
											id: "entries",
											uuid: entries,
											repeat_mode: "user_controlled",
											children: fields,
										}),
									]
								: fields,
						},
					],
				},
			],
		},
		(doc) => {
			doc.forms[form].caseOperations = [
				type === "registration"
					? {
							uuid: member,
							id: "member",
							action: "own",
							name,
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "member"],
							},
						}
					: {
							uuid: member,
							id: "member",
							action: "create",
							caseType: "member",
							name,
							target: { kind: "new" },
							...scope,
						},
				{
					uuid: convert,
					id: "convert",
					action: "update",
					caseType: "member",
					target,
					retype: "visit",
					...scope,
				},
				{
					uuid: connect,
					id: "connect",
					action: "update",
					caseType: "visit",
					target,
					...scope,
					placement: {
						kind: "save-to-case",
						path: ["connections", "connect"],
						...(repeated && { repeat: entries }),
						noImplicitUpdate: true,
					},
					links: [
						{
							...guardian,
							target: { kind: "expression", expr: term(literal("house-1")) },
							keepTargetId: true,
						},
					],
				},
			];
		},
	);
}

async function checkOwners(
	visit: Visit,
	memberLinks: readonly (typeof guardian)[],
) {
	const doc = visitForm(visit);
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	const first = readHqApp(await inputFor(exportedBody(doc)));
	if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
	const adopted = first.draft.doc;
	const again = readHqApp(await readBackInput(adopted, servedExport(adopted)));
	if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
	for (const reading of [first, again]) {
		expect(reading.defects).toEqual([]);
		const saved = Object.values(reading.draft.doc.forms)[0];
		expect(saved.type).toBe(visit.type);
		const [created, , linked] = saved.caseOperations ?? [];
		expect(linked).toMatchObject({
			target: { kind: "op", opUuid: created.uuid },
			placement: { noImplicitUpdate: true },
			links: [guardian],
		});
		const graph = new CaseRelationCatalog(reading.draft.doc.caseTypes ?? []);
		expect(graph.edges("visit")).toEqual([guardian]);
		expect(graph.edges("member")).toEqual(memberLinks);
	}
}

it.each([false, true])(
	"keeps a later link only on the type assigned in the creation group (repeated %s)",
	async (repeated) => {
		await checkOwners({ type: "survey", repeated }, []);
	},
);

it("keeps both owners when the registration ID exists before the optional conversion", async () => {
	await checkOwners({ type: "registration", connect: "always" }, [guardian]);
});

it("keeps the registration link on visit when both groups require the same answer", async () => {
	await checkOwners({ type: "registration", connect: "same" }, []);
});

it("keeps both owners when the two groups compare different answers to the same text", async () => {
	await checkOwners({ type: "registration", connect: "independent" }, [
		guardian,
	]);
});
