/**
 * A `name` step in a searching menu of an app made in CommCare HQ.
 *
 * Contract: the two places read `name` as two different values. HQ's build
 * writes the Case List filter into the device's detail and never into the
 * search request, and Core answers a case row's `name` step with the saved
 * `name` leaf, a property of its own beside `case_name`
 * (`CaseXmlParser.updateCase`, `CaseChildElement.buildAndCacheInternalTree`).
 * CommCare HQ's case search reads `name` in its query as the case's name
 * (`case_search/const.py::INDEXED_METADATA_BY_KEY`, whose `name` and
 * `case_name` both read the `name` field), and no case it searches holds a
 * `name` property (`update_strategy.py::_apply_update_action` saves a `name`
 * update as the case's name). So a bring-in holds the list's read of the leaf
 * and the search's read of the case's name as two identities, keeps the
 * list's condition apart from the search's, and writes both texts back as
 * HQ stored them.
 *
 * The plausible failure: the reading refusing the menu because the list
 * filter, checked while it still stood for the search's condition too, read
 * the leaf where a search reads the case's name (`saved-name-in-search`), or
 * sharing one condition between the two and changing what one of them reads.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { BlueprintDoc } from "@/lib/domain";
import { expandDoc } from "../../../expander";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";

interface Menu {
	case_details: { short: { filter?: string | null } };
	search_config: {
		default_properties: { property: string; defaultValue: string }[];
	};
}
type Body = Record<string, unknown> & { modules: Menu[] };

function searchApp(): Body {
	const answer = JSON.parse(
		readFileSync("proof/hq-apps/hq-search/app-source.json", "utf8"),
	) as { body: string };
	return JSON.parse(answer.body) as Body;
}

async function read(body: Body): Promise<BlueprintDoc> {
	const outcome = readHqApp(await inputFor(body));
	if (outcome.kind !== "read")
		throw new Error(
			`The reading refuses the app: ${JSON.stringify(outcome.findings.map((one) => [one.code, one.detail]))}`,
		);
	expect(outcome.defects).toEqual([]);
	return outcome.draft.doc;
}

function conditions(doc: BlueprintDoc, at: number) {
	const config = doc.modules[doc.moduleOrder[at] ?? ""]?.caseListConfig;
	return { filter: config?.filter, searchCondition: config?.searchCondition };
}

/** The menu's list filter and the search's own query rows, as Nova writes them back. */
function written(doc: BlueprintDoc, at: number) {
	const menu = (expandDoc(doc).modules as unknown as Menu[])[at] as Menu;
	return {
		filter: menu.case_details.short.filter,
		queries: menu.search_config.default_properties
			.filter((row) => row.property === "_xpath_query")
			.map((row) => row.defaultValue),
	};
}

const leaf = (value: string) => ({
	kind: "eq",
	left: {
		kind: "term",
		term: { kind: "prop", property: "name", caseType: "client" },
	},
	right: { kind: "term", term: { kind: "literal", value } },
});
const caseName = (value: string) => ({
	kind: "eq",
	left: {
		kind: "term",
		term: {
			kind: "prop",
			caseType: "client",
			property: "case_name",
			searchNameAlias: true,
		},
	},
	right: { kind: "term", term: { kind: "literal", value } },
});

describe("a `name` step in a searching menu", () => {
	it("holds the list's leaf and the search's case name apart where both texts read `name`", async () => {
		const body = searchApp();
		const menu = body.modules[1] as Menu;
		menu.case_details.short.filter = "name = 'x'";
		menu.search_config.default_properties[0].defaultValue = `"name = 'x'"`;
		const doc = await read(body);
		expect(conditions(doc, 1)).toEqual({
			filter: leaf("x"),
			searchCondition: caseName("x"),
		});
		expect(written(doc, 1)).toEqual({
			filter: "name = 'x'",
			queries: [`"name = 'x'"`],
		});
		expect(conditions(await read(exportedBody(doc) as Body), 1)).toEqual(
			conditions(doc, 1),
		);
	});

	it("holds a list filter on the leaf beside a search that sends no query of its own", async () => {
		const body = searchApp();
		(body.modules[4] as Menu).case_details.short.filter = "name = 'x'";
		const doc = await read(body);
		expect(conditions(doc, 4)).toEqual({
			filter: leaf("x"),
			searchCondition: { kind: "match-all" },
		});
		expect(written(doc, 4)).toEqual({ filter: "name = 'x'", queries: [] });
	});

	it("holds a list filter on the leaf beside a search query on another property", async () => {
		const body = searchApp();
		(body.modules[2] as Menu).case_details.short.filter = "name = 'x'";
		const doc = await read(body);
		const { filter, searchCondition } = conditions(doc, 2);
		expect(filter).toEqual(leaf("x"));
		expect(searchCondition).toMatchObject({
			left: { term: { property: "village" } },
		});
		expect(written(doc, 2)).toEqual({
			filter: "name = 'x'",
			queries: [`"village = 'north'"`],
		});
	});

	it("reads a search query's `name` as the case's name and writes `name` back", async () => {
		const body = searchApp();
		(body.modules[2] as Menu).search_config.default_properties[2].defaultValue =
			`"name = 'x'"`;
		const doc = await read(body);
		expect(conditions(doc, 2).searchCondition).toEqual(caseName("x"));
		expect(written(doc, 2).queries).toEqual([`"name = 'x'"`]);
	});

	it("shares one condition where both texts read `case_name`, which names the case's name in both", async () => {
		const body = searchApp();
		const menu = body.modules[1] as Menu;
		menu.case_details.short.filter = "case_name = 'x'";
		menu.search_config.default_properties[0].defaultValue = `"case_name = 'x'"`;
		const doc = await read(body);
		expect(conditions(doc, 1)).toEqual({
			filter: {
				...leaf("x"),
				left: {
					kind: "term",
					term: { kind: "prop", property: "case_name", caseType: "client" },
				},
			},
			searchCondition: undefined,
		});
		expect(written(doc, 1)).toEqual({
			filter: "case_name = 'x'",
			queries: [`"case_name = 'x'"`],
		});
	});
});
