import { expect, it, vi } from "vitest";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { appCaseRelationCatalog } from "../appCaseRelations";
import type { CaseType } from "../blueprint";
import { type CaseRelation, CaseRelationCatalog } from "../caseRelations";
import {
	columnPropertyBindings,
	columnPropertyScope,
	reachedPropertyType,
} from "../columnRelation";
import { proseText } from "../prose";

const types: CaseType[] = [
	{
		name: "visit",
		properties: [],
		relations: [
			{ identifier: "site", targetType: "clinic", relationship: "child" },
			{ identifier: "site", targetType: "outreach", relationship: "extension" },
		],
	},
	{
		name: "clinic",
		properties: [
			{ name: "total", label: proseText("Total"), data_type: "decimal" },
		],
	},
	{
		name: "outreach",
		properties: [
			{ name: "total", label: proseText("Total"), data_type: "text" },
		],
	},
];

it("binds an unrestricted native property to both destinations and keeps mixed values as text", () => {
	const column = {
		field: "total",
		via: [{ identifier: "site" }] as [{ identifier: string }],
	};
	expect(columnPropertyScope(column, "visit", types)).toEqual({
		types: ["clinic", "outreach"],
		open: false,
	});
	expect(columnPropertyBindings(column, "visit", types)).toEqual([
		"clinic",
		"outreach",
	]);
	expect(reachedPropertyType(column, "visit", types)).toBe("text");
	expect(
		reachedPropertyType(
			column,
			"visit",
			types.map((type) => ({
				...type,
				properties: type.properties.map((property) => ({
					...property,
					data_type: "decimal",
				})),
			})),
		),
	).toBe("decimal");
});

it.each([8, 64])(
	"walks the settled catalog once for %i linked columns",
	(size) => {
		const doc = buildDoc({
			caseTypes: [
				{ name: "site", properties: [] },
				...Array.from({ length: size }, (_, i) => ({
					name: `visit_${i}`,
					parent_type: "site",
					properties: [],
				})),
			],
			modules: [],
		});
		const catalog = doc.caseTypes;
		if (!catalog) throw new Error("Expected linked visits");
		const column = {
			via: [{ identifier: "parent" }] as [{ identifier: string }],
		};
		const notes = vi.spyOn(CaseRelationCatalog.prototype, "note");
		try {
			// Direct property columns need no relation graph, even when
			// the catalog contains a link for every menu.
			for (let i = 0; i < size; i++)
				expect(columnPropertyScope({}, `visit_${i}`, catalog)).toEqual({
					types: [`visit_${i}`],
					open: false,
				});
			expect(notes).not.toHaveBeenCalled();
			for (let i = 0; i < size; i++)
				expect(columnPropertyScope(column, `visit_${i}`, catalog)).toEqual({
					types: ["site"],
					open: false,
				});
			expect(notes).toHaveBeenCalledTimes(size);
		} finally {
			notes.mockRestore();
		}
		const open = structuredClone(catalog);
		expect(columnPropertyScope(column, "visit_0", open).types).toEqual([
			"site",
		]);
		open[1].parent_type = "elsewhere";
		expect(columnPropertyScope(column, "visit_0", open).types).toEqual([
			"elsewhere",
		]);
	},
);

it("keeps a historical index open and includes matching declarations in rename and retirement planning", () => {
	const column = {
		field: "total",
		via: [{ identifier: "old_site" }] as [{ identifier: string }],
	};
	expect(columnPropertyScope(column, "visit", types)).toEqual({
		types: [],
		open: true,
	});
	expect(columnPropertyBindings(column, "visit", types)).toEqual([
		"clinic",
		"outreach",
	]);
	expect(reachedPropertyType(column, "visit", types)).toBe("text");
});

/**
 * A catalog the table of answers keeps is shared by every reader of its
 * document, and the table does not freeze a class instance, so the catalog
 * seals itself. The failures: a later `note` changing the links every other
 * reader sees, a list it hands out written in place, and sealing freezing an
 * edge its caller still owns.
 */
it("refuses a link and every write to its lists once sealed, and freezes no edge a caller owns", () => {
	const catalog = new CaseRelationCatalog(types);
	const owned: CaseRelation = { identifier: "home", targetType: "clinic" };
	catalog.note("visit", owned);
	const sealed = catalog.seal();
	expect(sealed).toBe(catalog);
	expect(() =>
		catalog.note("visit", { identifier: "next", targetType: "visit" }),
	).toThrow(/already shared/);
	const sites = sealed.edges("visit", "site");
	expect(sites.map((edge) => edge.targetType)).toEqual(["clinic", "outreach"]);
	expect(Object.isFrozen(sites)).toBe(true);
	expect(sealed.edges("visit", "home")).toEqual([owned]);
	expect(Object.isFrozen(sealed.edges("visit", "home")[0])).toBe(true);
	expect(Object.isFrozen(owned)).toBe(false);
});

it("keeps one sealed catalog per document", () => {
	const doc = buildDoc({
		appName: "Clinic",
		caseTypes: types,
		modules: [{ name: "Visits", caseType: "visit", forms: [] }],
	});
	const catalog = appCaseRelationCatalog(doc);
	expect(appCaseRelationCatalog(doc)).toBe(catalog);
	expect(Object.isFrozen(catalog)).toBe(true);
	expect(catalog.edges("visit", "site").map((edge) => edge.targetType)).toEqual(
		["clinic", "outreach"],
	);
});
