import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { eq, formField, gt, literal } from "@/lib/domain/expression";
import { evaluateForm } from "../evaluateForm";
import {
	type EvaluationScenario,
	evaluationScenarioCases,
} from "../evaluationScenario";
import { previewAsMe } from "../identity";
import type { PreviewDevice } from "../previewDevice";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const formUuid = testUuid("visit-comparisons");

function context(
	doc: BlueprintDoc,
	device: PreviewDevice,
	records: EvaluationScenario["records"] = [],
) {
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const identity = previewAsMe({ id: "worker" }, doc);
	if (!identity) throw new Error("Missing preview identity");
	return {
		identity,
		device,
		cases: evaluationScenarioCases(doc, identity.ownerId, { records }),
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
	};
}

// In each pair only the imported question keeps the original bare operator.
function questions(later: ReturnType<typeof gt>, same: ReturnType<typeof eq>) {
	return [
		f({
			kind: "text",
			id: "imported_later",
			relevant: { ...later, heldCoreComparison: true },
		}),
		f({ kind: "text", id: "later", relevant: later }),
		f({
			kind: "text",
			id: "imported_same",
			relevant: { ...same, heldCoreComparison: true },
		}),
		f({ kind: "text", id: "same", relevant: same }),
	];
}

it.each([webAppsDevice(), androidDevice()])(
	"keeps numeric ordering and exact text equality for imported case timestamp tests on $platform",
	async (device) => {
		const seen = {
			kind: "form-case",
			caseType: "visit",
			property: "seen_at",
		} as const;
		const doc = buildDoc({
			caseTypes: [
				{
					name: "visit",
					properties: [
						{ name: "seen_at", label: "Seen at", data_type: "datetime" },
					],
				},
			],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: formUuid,
							name: "Review visit",
							type: "followup",
							fields: [
								...questions(
									gt(seen, literal("2026-04-06T11:00:00.000Z")),
									eq(seen, literal("2026-04-06T07:00:00.000-05:00")),
								),
								f({
									kind: "text",
									id: "after_fine",
									relevant: {
										...gt(seen, literal("2026-04-06T11:00:00.1234Z")),
										heldCoreComparison: true,
									},
								}),
								f({
									kind: "text",
									id: "exact_spelling",
									relevant: {
										...eq(seen, literal("2026-04-06T12:00:00.000000Z")),
										heldCoreComparison: true,
									},
								}),
							],
						},
					],
				},
			],
		});
		const result = await evaluateForm(
			doc,
			{ formUuid, caseIds: ["visit-1"], answers: [] },
			context(doc, device, [
				{
					id: "visit-1",
					caseType: "visit",
					properties: { seen_at: "2026-04-06T12:00:00.000000Z" },
				},
			]),
		);
		// The stored text is not numeric and differs from the offset spelling.
		expect(result.fields).toMatchObject([
			{ path: "imported_later", visible: false },
			{ path: "later", visible: true },
			{ path: "imported_same", visible: false },
			{ path: "same", visible: true },
			{ path: "after_fine", visible: false },
			{ path: "exact_spelling", visible: true },
		]);
	},
);

it("compares two Android date and time answers by day only for the imported questions", async () => {
	const start = testUuid("visit-start");
	const end = testUuid("visit-end");
	const doc = buildDoc({
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: formUuid,
						name: "Visit",
						type: "survey",
						fields: [
							f({ kind: "datetime", id: "arrived", uuid: start }),
							f({ kind: "datetime", id: "departed", uuid: end }),
							...questions(
								gt(formField(end), formField(start)),
								eq(formField(end), formField(start)),
							),
						],
					},
				],
			},
		],
	});
	const result = await evaluateForm(
		doc,
		{
			formUuid,
			answers: [
				{ path: "arrived", value: "2026-04-06T12:10:00.000Z" },
				{ path: "departed", value: "2026-04-06T12:11:00.000Z" },
			],
		},
		context(doc, androidDevice()),
	);
	expect(result.fields).toMatchObject([
		{ path: "arrived", visible: true },
		{ path: "departed", visible: true },
		{ path: "imported_later", visible: false },
		{ path: "later", visible: true },
		{ path: "imported_same", visible: true },
		{ path: "same", visible: false },
	]);
});
