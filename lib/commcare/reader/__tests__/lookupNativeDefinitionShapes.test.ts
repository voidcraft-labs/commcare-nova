import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { formExpressionEmission } from "@/lib/commcare/xform/formExpressions";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import { parseFormExpressionForSlot } from "@/lib/doc/expressionText";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import type { LaneReadInput } from "@/proof/reader/laneReading";
import { readForLane } from "@/proof/reader/laneReading";

type ProjectData = NonNullable<LaneReadInput["projectData"]>;

it.each([
	{
		shape: "row-details-only",
		columns: [],
		details: ["id", "name"],
		finalStep: "/unusual_villages[2]/@name",
	},
	{
		shape: "duplicated-field",
		columns: ["id", "name"],
		details: [],
		finalStep: "/unusual_villages[2]/name[2]",
	},
	{
		shape: "empty-definition",
		columns: [],
		details: [],
		finalStep: "/unusual_villages_list/unusual_villages)",
	},
	{
		shape: "duplicated-indexed-field",
		columns: ["id", "name"],
		details: [],
		finalStep: "name[2]",
	},
	{
		shape: "duplicated-details",
		columns: ["name"],
		details: ["id"],
		finalStep: "/unusual_villages[2]/name/@zone",
	},
])(
	"keeps a saved calculation on a $shape table",
	async ({ shape, columns, details, finalStep }) => {
		const replies = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${shape}-village-hq-source.json`,
				"utf8",
			),
		) as Pick<LaneReadInput, "source" | "application" | "currentVersion"> &
			Omit<ProjectData, "media">;
		const reading = await readForLane({
			...replies,
			appId: `native-lookup-${shape}`,
			identity: "mint",
			claims: "full",
			declaration: { runsOnlyOn: "web-apps", splitDatetime: false },
			projectData: { ...replies, media: [] },
		});
		if (reading.kind !== "read") {
			throw new Error(JSON.stringify(reading));
		}
		if (!reading.lookup) throw new Error("The app has no lookup snapshot.");
		const definition = reading.lookup.definitions.find(
			({ tag }) => tag === "unusual_villages",
		);
		expect(definition?.columns.map(({ wireName }) => wireName)).toEqual(
			columns,
		);
		expect(
			definition?.attributes?.map(({ wireName }) => wireName) ?? [],
		).toEqual(details);
		const field = Object.values(reading.doc.fields).find(
			({ id }) => id === "lookup_check",
		);
		if (field?.kind !== "hidden" || field.calculate === undefined)
			throw new Error("The source calculation was not held.");
		const formUuid = reading.doc.formOrder[reading.doc.moduleOrder[0]][0];
		const input = buildEngineInput(reading.doc, formUuid, null);
		if (!input) throw new Error("The source form cannot open in Preview.");
		const data = previewLookupData(reading.lookup);
		const engine = new FormEngine(input, undefined, undefined, undefined, data);
		const native = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${shape}-village-worker.json`,
				"utf8",
			),
		) as { value: string };
		expect(engine.getState("/data/lookup_check").value).toBe(native.value);
		const calculation = formExpressionEmission(
			reading.doc,
			formUuid,
			data.naming,
			{ lookup: { naming: data.naming, instanceScope: "xform" } },
		).lower(field.calculate, {
			entity: "field",
			uuid: field.uuid,
			slot: "calculate",
		});
		expect(
			serializeWire(calculation, { target: "xform", constraint: false }).text,
		).toContain(finalStep);
	},
);

it("reads an occurrence detail HQ still sends after it leaves the table definition", async () => {
	const directory = "proof/hq-reads/worker-choice-journeys";
	const replies = JSON.parse(
		readFileSync(
			`${directory}/detached-village-details-hq-source.json`,
			"utf8",
		),
	) as Pick<LaneReadInput, "source" | "application" | "currentVersion"> &
		Omit<ProjectData, "media">;
	const delivered = JSON.parse(
		readFileSync(`${directory}/detached-village-details-restore.json`, "utf8"),
	) as { xml: string };
	const native = JSON.parse(
		readFileSync(`${directory}/detached-village-details-workers.json`, "utf8"),
	) as Record<string, { choices: string[]; submitted?: string }>;
	const reading = await readForLane({
		...replies,
		appId: "retained-source-lookup-detail",
		identity: "mint",
		claims: "full",
		declaration: { runsOnlyOn: "web-apps", splitDatetime: false },
		projectData: {
			...replies,
			media: [],
			workerRestore: {
				username: "journey-editor",
				answer: {
					status: 200,
					headers: { "Content-Type": "text/xml" },
					body: delivered.xml,
				},
			},
		},
	});
	if (reading.kind !== "read" || !reading.lookup)
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	expect(
		reading.asked.filter((name) => name.startsWith("fixtureDetail:")),
	).toEqual(
		expect.arrayContaining(
			Object.keys(replies.fixtureDetails ?? {}).map(
				(id) => `fixtureDetail:${id}`,
			),
		),
	);
	const village = Object.values(reading.doc.fields).find(
		({ id }) => id === "village",
	);
	if (village?.kind !== "single_select")
		throw new Error("The lookup question was not held.");
	const slot = {
		entity: "field",
		uuid: village.uuid,
		slot: "lookup_options_source",
	} as const;
	const definitions = new Map(
		reading.lookup.definitions.map((item) => [item.id, item]),
	);
	const revised = parseFormExpressionForSlot(
		reading.doc,
		slot,
		"name/@zone = 'shore'",
		definitions,
	);
	expect(revised).toMatchObject({
		ok: true,
		expression: {
			kind: "eq",
			right: { kind: "term", term: { kind: "literal", value: "shore" } },
		},
	});
	const formUuid = reading.doc.formOrder[reading.doc.moduleOrder[0]][0];
	const input = buildEngineInput(reading.doc, formUuid, null);
	if (!input) throw new Error("The source form cannot open in Preview.");
	const engine = new FormEngine(
		input,
		undefined,
		undefined,
		undefined,
		previewLookupData(reading.lookup),
	);
	for (const [answer, expected] of Object.entries(native)) {
		engine.setValue("/data/farmer_name", answer);
		const choices = engine.getState("/data/village").choices ?? [];
		expect(choices.map(({ label }) => label)).toEqual(expected.choices);
		expect(choices[0]?.value).toBe(expected.submitted);
	}
});
