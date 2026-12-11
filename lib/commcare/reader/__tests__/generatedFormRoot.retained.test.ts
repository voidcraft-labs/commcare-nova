import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { buildXForm } from "@/lib/commcare/xform/builder";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";

it("reads the primary instance from the hashtag and XPath saved together in HQ", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/generated-form-metadata-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const result = await readForLane({ ...source, claims: "counts" });
	if (result.kind !== "read") throw new Error(JSON.stringify(result));
	const field = Object.values(result.doc.fields).find(
		({ id }) => id === "form_root",
	);
	expect(field).toMatchObject({
		kind: "hidden",
		calculate: {
			kind: "count",
			via: {
				kind: "term",
				term: { kind: "form-node", node: { kind: "form-root" } },
			},
		},
	});
	if (field?.kind !== "hidden" || field.calculate === undefined)
		throw new Error(
			"Expected the root calculation on the imported Hidden Value.",
		);
	const slot = {
		entity: "field",
		uuid: field.uuid,
		slot: "calculate",
	} as const;
	const projected = projectFormExpression(
		result.doc,
		slot,
		field.calculate,
		"unavailable",
	);
	expect(projected).toMatchObject({ text: "count(/data)", unresolved: [] });
	expect(
		parseFormExpressionForSlot(result.doc, slot, projected.text, "unavailable"),
	).toMatchObject({ ok: true, expression: field.calculate });
});

it("keeps a saved calculated repeat count visible to a wildcard without a named read", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/generated-repeat-count-source.json",
			"utf8",
		),
	) as LaneReadInput;
	if (source.source.body === undefined)
		throw new Error("The retained HQ response has no app source.");
	const app = JSON.parse(source.source.body) as {
		_attachments: Record<string, string>;
	};
	const [name, saved] =
		Object.entries(app._attachments).find(([, value]) =>
			value.includes('nodeset="/data/requested_visits"'),
		) ?? [];
	if (name === undefined || saved === undefined)
		throw new Error("The retained HQ source has no count-reading form.");
	app._attachments[name] = saved.replace(
		'vellum:calculate="string(#form/nova_count_visit_rows)" calculate="string(/data/nova_count_visit_rows)"',
		'calculate="count(/data/*[999])"',
	);
	expect(app._attachments[name]).not.toBe(saved);
	const result = await readForLane({
		...source,
		source: { ...source.source, body: JSON.stringify(app) },
		claims: "counts",
	});
	if (result.kind !== "read") throw new Error(JSON.stringify(result));
	const repeat = Object.values(result.doc.fields).find(
		({ id }) => id === "visit_rows",
	);
	expect(repeat).toMatchObject({
		kind: "repeat",
		repeat_mode: "count_bound",
		countCarrier: "retained",
	});
	const form = Object.values(result.doc.forms).find(
		({ uuid }) =>
			repeat !== undefined &&
			result.doc.fieldOrder[uuid]?.includes(repeat.uuid) === true,
	);
	if (form === undefined) throw new Error("Expected the repeat's owning form.");
	const xml = buildXForm(result.doc, form.uuid, {
		xmlns: "https://example.org/generated-repeat-count",
		moduleCaseType: "patient",
	});
	expect(xml).toContain("<nova_count_visit_rows");
	expect(xml).toContain('jr:count="/data/nova_count_visit_rows"');
});
