/**
 * The form node graph's paths.
 *
 * Contract: a path is root-inclusive coordinates of the graph's own nodes,
 * which hold identity only (`formNodeKey`), whatever object a caller named
 * the node with. A field read passed as a node carries its spelling, and
 * the graph keeps each path it computes for every later caller.
 *
 * Plausible failure: the first caller's read, spelling and all, kept in the
 * path every later caller receives, so a case change's filter step built
 * from that path holds a key no step names and its read back fails: the
 * reading of an app whose Hidden Value reads `position(..)` of its repeat
 * and whose later case change filters that repeat then refused the filter.
 */
import { describe, expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { formExpressionFacts } from "../context";
import { formNodeGraph } from "../formNodes";
import type { FormNodeRef } from "../types";

describe("a form node graph's path", () => {
	it("holds the graph's own node, not the read a caller named it with", () => {
		const doc = buildDoc({
			modules: [
				{
					name: "Members",
					forms: [
						{
							name: "Survey",
							type: "survey",
							fields: [
								f({
									kind: "repeat",
									id: "members",
									label: "Members",
									repeat_mode: "user_controlled",
									children: [f({ kind: "text", id: "note", label: "Note" })],
								}),
							],
						},
					],
				},
			],
		});
		const [formUuid] = Object.keys(doc.forms);
		const members = Object.values(doc.fields).find(
			({ id }) => id === "members",
		);
		if (formUuid === undefined || members === undefined)
			throw Error("The survey holds the members repeat.");
		const form = formExpressionFacts(doc, formUuid as never);
		if (form === undefined) throw Error("The survey has expression facts.");
		const graph = formNodeGraph(form);
		const read = {
			kind: "field",
			uuid: members.uuid,
			spelling: "relative",
		} as unknown as FormNodeRef;
		const own = { kind: "field", uuid: members.uuid } as const;
		expect(graph.path(read)).toStrictEqual([graph.root, own]);
		expect(graph.path(own)).toStrictEqual([graph.root, own]);
	});
});
