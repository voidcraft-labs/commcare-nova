import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { formExpressionEmission } from "@/lib/commcare/xform/formExpressions";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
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
		finalStep: "@name",
	},
	{
		shape: "duplicated-field",
		columns: ["id", "name"],
		details: [],
		finalStep: "name[2]",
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
		).toContain(`/unusual_villages_list/unusual_villages[2]/${finalStep}`);
	},
);
