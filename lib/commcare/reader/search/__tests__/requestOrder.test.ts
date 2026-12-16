import { produce } from "immer";
import { expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { requestOrderText } from "@/lib/commcare/suite/case-search/requestOrder";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { effectiveCaseTypes } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression/builders";
import { plainColumn } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import { effectiveSearchOrder } from "@/lib/domain/searchOrder";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { patients, uuid } from "../../caseList/__tests__/fixtures";
import {
	closedCodes,
	listOf,
	readLists,
	searchOf,
} from "../../caseList/__tests__/listReading";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";

it.each([
	["commcare_sort", "result-order"],
	["case_type", "requested-type"],
	["x_commcare_custom_related_case_property", "related-id-property"],
])(
	"carries the calculated %s setting through the same editor row",
	async (property, kind) => {
		const value = "concat('-case', '_name')";
		const result = await readLists(patients([], { search: {} }), {
			edit: (app) => {
				app.modules[0].search_config.default_properties = [
					{ property, defaultValue: value },
				];
			},
		});
		expect(closedCodes(result), JSON.stringify(result.findings)).toEqual([]);
		const filters = listOf(result).searchFilters;
		expect(filters).toMatchObject([{ target: { kind } }]);
		const again = await readLists(
			patients([], { search: {}, list: { searchFilters: filters } }),
		);
		expect(closedCodes(again)).toEqual([]);
		expect(again.app.modules[0].search_config.default_properties).toMatchObject(
			[
				{
					property,
					defaultValue: expect.stringContaining("concat("),
				},
			],
		);
	},
);

it.each([
	["result-order", "-case_name"],
	["requested-type", "patient"],
	["related-id-property", "followup"],
	["related-id-property", ""],
] as const)(
	"keeps the builder's %s expression control and identity when its value is %j",
	async (kind, value) => {
		const filter = {
			uuid: uuid(61),
			target: { kind },
			value: term(literal(value)),
		};
		const doc = patients([], { search: {}, list: { searchFilters: [filter] } });
		const reading = await readLists(doc, {
			input: (base) => ({
				...base,
				resolver: matchingResolver(
					doc.appId,
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(doc),
			}),
		});
		expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
		expect(listOf(reading).searchFilters).toEqual([filter]);
	},
);

it.each([false, true])(
	"retains a literal comparison beside a calculated reset, reversed=%s",
	async (reverse) => {
		const values = ["'+priority:unknown'", "concat('+priority', ':')"];
		if (reverse) values.reverse();
		const result = await readLists(patients([], { search: {} }), {
			edit: (app) => {
				app.modules[0].search_config.default_properties = values.map(
					(defaultValue) => ({ property: "commcare_sort", defaultValue }),
				);
			},
		});
		expect(closedCodes(result), JSON.stringify(result.findings)).toEqual([]);
		const filters = listOf(result).searchFilters;
		expect(filters).toMatchObject(
			values.map(() => ({ target: { kind: "result-order" } })),
		);
		const again = await readLists(
			patients([], { search: {}, list: { searchFilters: filters } }),
		);
		expect(closedCodes(again)).toEqual([]);
		const emitted = again.app.modules[0].search_config.default_properties;
		expect(emitted).toMatchObject(
			values.map((text) => ({
				property: "commcare_sort",
				defaultValue: text.startsWith("concat")
					? expect.stringContaining("concat(")
					: text,
			})),
		);
	},
);

it("keeps the order, comparison and editor placement of the server's sort and exclusion", async () => {
	const primary = [
		{ property: "notes", comparison: "number", direction: "descending" },
	] as const;
	const secondary = [
		{ property: "case_name", comparison: "text", direction: "ascending" },
	] as const;
	const input = patients([], {
		search: { requestOrder: [...secondary] },
		list: {
			searchFilters: [
				{ uuid: uuid(30), kind: "order", order: [...primary] },
				{
					uuid: uuid(31),
					target: { kind: "excluded-owners" },
					value: term(literal("owner-a owner-b")),
				},
			],
		},
	});
	const read = await readLists(input);
	expect(closedCodes(read), JSON.stringify(read.findings)).toEqual([]);
	expect(read.app.modules[0].search_config.default_properties).toEqual([
		{ property: "commcare_sort", defaultValue: "'-notes:numeric'" },
		{
			property: "commcare_blacklisted_owner_ids",
			defaultValue: "'owner-a owner-b'",
		},
	]);
	expect(read.app.modules[0].search_config.custom_sort_properties).toEqual([
		{
			doc_type: "CaseSearchCustomSortProperty",
			property_name: "case_name",
			sort_type: "exact",
			direction: "ascending",
		},
	]);
	expect(listOf(read).searchFilters).toMatchObject([
		{ kind: "order", order: primary },
		{ target: { kind: "excluded-owners" } },
	]);
	expect(searchOf(read)).toMatchObject({ requestOrder: secondary });
});

it("keeps separate lists of owners for assigned cases and online matches through an HQ settings edit", async () => {
	const input = patients([], {
		search: { excludedOwnerIds: term(literal("old-team")) },
		list: {
			searchFilters: [
				{
					uuid: uuid(29),
					target: { kind: "excluded-owners", placement: "search-setting" },
					value: term(literal("online-team")),
				},
			],
		},
	});
	const original = await readLists(input);
	expect(closedCodes(original), JSON.stringify(original.findings)).toEqual([]);
	expect(searchOf(original)?.excludedOwnerIds).toEqual(
		term(literal("old-team")),
	);
	expect(
		original.app.modules[0].search_config.blacklisted_owner_ids_expression,
	).toEqual("'online-team'");
	expect(listOf(original).searchFilters).toMatchObject([
		{
			target: { kind: "excluded-owners", placement: "search-setting" },
			value: term(literal("online-team")),
		},
	]);
	const edited = await readLists(input, {
		edit: (app) => {
			app.modules[0].search_config.blacklisted_owner_ids_expression =
				"'current-team'";
		},
	});
	expect(closedCodes(edited), JSON.stringify(edited.findings)).toEqual([]);
	expect(searchOf(edited)?.excludedOwnerIds).toEqual(term(literal("old-team")));
	expect(listOf(edited).searchFilters).toMatchObject([
		{
			uuid: listOf(original).searchFilters?.[0]?.uuid,
			value: term(literal("current-team")),
		},
	]);
});

it("keeps the assigned owner rule when a menu has a dormant online exclusion", async () => {
	const input = patients([], {
		search: {
			searchActionEnabled: false,
			excludedOwnerIds: term(literal("assigned")),
		},
	});
	const reading = await readLists(input, {
		edit: (app) => {
			app.modules[0].search_config.blacklisted_owner_ids_expression =
				"'dormant'";
		},
	});
	expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
	expect(searchOf(reading)).toEqual({
		searchActionEnabled: false,
		excludedOwnerIds: term(literal("assigned")),
	});
	expect(listOf(reading).searchFilters).toBeUndefined();
	expect(reading.ctx.facts.sameStateRewrites).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				entry: "case-search/owner-exclusion-in-a-dormant-search-setting",
			}),
		]),
	);
});

it("distinguishes a saved index key from the record's own state", async () => {
	const saved = await readLists(patients([], { search: {} }), {
		edit: (app) => {
			(
				app.modules[0].search_config.default_properties as {
					property: string;
					defaultValue: string;
				}[]
			).push({ property: "commcare_sort", defaultValue: "'-status:exact'" });
		},
	});
	expect(
		closedCodes(saved),
		JSON.stringify({
			findings: saved.ctx.close().findings,
			defaults: saved.app.modules[0].search_config.default_properties,
		}),
	).toEqual([]);
	expect(
		listOf(saved).searchFilters?.map((row) => "kind" in row && row.kind),
	).toEqual(["match-all", "order"]);
	expect(listOf(saved).searchFilters?.[1]).toMatchObject({
		kind: "order",
		order: [
			{
				property: "status",
				literalKey: true,
				comparison: "text",
				direction: "descending",
			},
		],
	});
	const dedicated = await readLists(patients([], { search: {} }), {
		edit: (app) => {
			app.modules[0].search_config.custom_sort_properties = [
				{
					doc_type: "CaseSearchCustomSortProperty",
					property_name: "owner_id",
					sort_type: "exact",
					direction: "ascending",
				},
			];
		},
	});
	expect(closedCodes(dedicated)).toEqual([]);
	expect(searchOf(dedicated)).toMatchObject({
		requestOrder: [
			{
				property: "owner_id",
				literalKey: true,
				comparison: "text",
				direction: "ascending",
			},
		],
	});
	const state = await readLists(
		patients([], {
			search: {
				requestOrder: [
					{ property: "status", comparison: "text", direction: "descending" },
					{
						property: "date_opened",
						comparison: "date",
						direction: "ascending",
					},
				],
			},
		}),
	);
	expect(closedCodes(state), JSON.stringify(state.findings)).toEqual([]);
	expect(
		(
			state.app.modules[0].search_config.custom_sort_properties as {
				property_name: string;
			}[]
		).map((row) => row.property_name),
	).toEqual(["@status", "date_opened"]);
	const search = searchOf(state);
	expect(
		search !== undefined && "requestOrder" in search && search.requestOrder,
	).toEqual([
		{ property: "status", comparison: "text", direction: "descending" },
		{ property: "date_opened", comparison: "date", direction: "ascending" },
	]);
});

it("retains every explicit match-all row and its identity across same-app rereads", async () => {
	const match = { kind: "match-all" as const, uuid: uuid(65) };
	const sort = {
		kind: "order" as const,
		uuid: uuid(66),
		order: [
			{
				property: "status",
				literalKey: true as const,
				comparison: "text" as const,
				direction: "descending" as const,
			},
		],
	};
	for (const filters of [
		[match],
		[match, sort, { ...match, uuid: uuid(67) }],
		[sort, match],
	]) {
		const doc = patients([], { search: {}, list: { searchFilters: filters } });
		const result = await readLists(doc, {
			input: (base) => ({
				...base,
				held: heldAppOf(doc),
				resolver: matchingResolver(
					doc.appId,
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
			}),
		});
		expect(closedCodes(result), JSON.stringify(result.findings)).toEqual([]);
		expect(listOf(result).searchFilters).toEqual(filters);
		expect(result.app.modules[0].search_config.default_properties).toEqual(
			filters.map((row) =>
				row.kind === "order"
					? { property: "commcare_sort", defaultValue: "'-status:exact'" }
					: { property: "_xpath_query", defaultValue: "'match-all()'" },
			),
		);
	}
});

it("keeps a default filter's order text as it arrived, defaults left implicit", async () => {
	const reading = await readLists(patients([], { search: {} }), {
		edit: (app) => {
			// HQ's editor saves the order as the menu's one default filter.
			app.modules[0].search_config.default_properties = [
				{ property: "commcare_sort", defaultValue: "'name,-date_opened:date'" },
			];
		},
	});
	expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
	expect(listOf(reading).searchFilters).toMatchObject([
		{
			kind: "order",
			order: [
				{
					property: "case_name",
					recordName: true,
					comparison: "text",
					direction: "ascending",
					implicitComparison: true,
					implicitDirection: true,
				},
				{
					property: "date_opened",
					comparison: "date",
					direction: "descending",
				},
			],
		},
	]);
});

it("reads repeated direction signs by their first sign and records the exact source rewrite", async () => {
	const original = "'++notes:numeric,-+-phone:exact,name'";
	const reading = await readLists(patients([], { search: {} }), {
		edit: (app) => {
			app.modules[0].search_config.default_properties = [
				{ property: "commcare_sort", defaultValue: original },
			];
		},
	});
	expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
	const filter = listOf(reading).searchFilters?.[0];
	expect(filter).toMatchObject({ kind: "order" });
	if (filter === undefined || !("order" in filter))
		throw new Error("Missing Search order");
	expect(requestOrderText(filter.order)).toBe(
		"+notes:numeric,-phone:exact,name",
	);
	expect(
		filter.order.map((term) => "direction" in term && term.direction),
	).toEqual(["ascending", "descending", "ascending"]);
	expect(reading.ctx.facts.sameStateRewrites).toContainEqual(
		expect.objectContaining({
			path: "/modules/0/search_config/default_properties/0/defaultValue",
			register: "search-order-direction-signs-respelled",
		}),
	);
	const canonical = await readLists(
		patients([], {
			search: {},
			list: { searchFilters: [filter] },
		}),
	);
	expect(closedCodes(canonical)).toEqual([]);
	expect(canonical.app.modules[0].search_config.default_properties).toEqual([
		{
			property: "commcare_sort",
			defaultValue: "'+notes:numeric,-phone:exact,name'",
		},
	]);
	expect(
		canonical.ctx.facts.sameStateRewrites.map((row) => row.register),
	).not.toContain("search-order-direction-signs-respelled");
});

it("discards an unused suffix without moving a sort term or filter", async () => {
	const reading = await readLists(patients([], { search: {} }), {
		edit: (app) => {
			app.modules[0].search_config.default_properties = [
				{
					property: "commcare_sort",
					defaultValue: "'-date_opened:date:old,+notes:exact:obsolete'",
				},
				{ property: "commcare_sort", defaultValue: "'name'" },
			];
		},
	});
	expect(closedCodes(reading)).toEqual([]);
	const searchFilters = listOf(reading).searchFilters;
	expect(
		searchFilters?.map(
			(filter) => "order" in filter && requestOrderText(filter.order),
		),
	).toEqual(["-date_opened:date,+notes:exact", "name"]);
	expect(reading.ctx.facts.sameStateRewrites).toContainEqual(
		expect.objectContaining({
			register: "search-order-unused-suffix-removed",
			path: "/modules/0/search_config/default_properties/0/defaultValue",
		}),
	);
	const canonical = await readLists(
		patients([], { search: {}, list: { searchFilters } }),
	);
	expect(closedCodes(canonical)).toEqual([]);
	expect(canonical.app.modules[0].search_config.default_properties).toEqual([
		{
			property: "commcare_sort",
			defaultValue: "'-date_opened:date,+notes:exact'",
		},
		{ property: "commcare_sort", defaultValue: "'name'" },
	]);
	expect(
		canonical.ctx.facts.sameStateRewrites.map((row) => row.register),
	).not.toContain("search-order-unused-suffix-removed");
});

it.each([
	...["date-opened", "external-id", "p".repeat(256)].map(
		(key) => "+" + key + ":exact:obsolete",
	),
	"+status:exact:obsolete",
	"+location_id:exact:obsolete",
	"--status:exact",
	"+-location_id:exact",
])("keeps the literal index key and original spelling for %s", async (text) => {
	const reading = await readLists(patients([], { search: {} }), {
		edit(app) {
			app.modules[0].search_config.default_properties = [
				{ property: "commcare_sort", defaultValue: "'" + text + "'" },
			];
		},
	});
	expect(closedCodes(reading)).toEqual([]);
	const [row] = listOf(reading).searchFilters ?? [];
	expect(row && "order" in row && requestOrderText(row.order)).toBe(text);
	expect(
		reading.ctx.facts.sameStateRewrites.map((row) => row.register),
	).not.toContain("search-order-direction-signs-respelled");
});

it.each([
	"+priority:unknown:obsolete",
	"++priority:unknown",
	"case_name:unknown",
	"location_id:phonetic",
	"priority:exact,visit:missing",
])("identifies the effective unsortable comparison in %s", async (text) => {
	const reading = await readLists(patients([], { search: {} }), {
		edit(app) {
			app.modules[0].search_config.default_properties = [
				{ property: "commcare_sort", defaultValue: "'" + text + "'" },
			];
		},
	});
	expect(closedCodes(reading)).toEqual([
		"case-search/default-order-with-an-unmapped-comparison",
	]);
});

it.each(["-date_opened:date,+priority::obsolete", "++priority:exact:obsolete"])(
	"keeps the untouched spelling of the newly admitted literal order %s",
	async (text) => {
		const read = await readLists(patients([], { search: {} }), {
			edit: (app) => {
				app.modules[0].search_config.default_properties = [
					{ property: "commcare_sort", defaultValue: `'${text}'` },
				];
			},
		});
		expect(closedCodes(read)).toEqual([]);
		const first = listOf(read).searchFilters?.[0];
		expect(first && "order" in first && requestOrderText(first.order)).toBe(
			text,
		);
		expect(
			read.ctx.facts.sameStateRewrites.filter((row) =>
				row.path.includes("default_properties"),
			),
		).toEqual([]);
	},
);

it.each([
	"later reset",
	"dedicated order",
	"external endpoint",
	"commcare_sort",
	"x_commcare_endpoint_id",
	"x_commcare_data_registry",
	"phonetic",
] as const)(
	"keeps the existing finding for an unsupported order with %s",
	async (control) => {
		const reading = await readLists(patients([], { search: {} }), {
			edit: (app) => {
				const config = app.modules[0].search_config;
				const defaults = [
					{
						property: "commcare_sort",
						defaultValue:
							control === "phonetic"
								? "'+priority:phonetic'"
								: "'++priority:unknown'",
					},
				];
				switch (control) {
					case "later reset":
						defaults.push({
							property: "commcare_sort",
							defaultValue: "'+priority::ignored'",
						});
						break;
					case "dedicated order":
						config.custom_sort_properties = [
							{
								doc_type: "CaseSearchCustomSortProperty",
								property_name: "priority",
								sort_type: "exact",
								direction: "ascending",
							},
						];
						break;
					case "commcare_sort":
					case "x_commcare_endpoint_id":
					case "x_commcare_data_registry":
						config.properties = [
							{
								doc_type: "CaseSearchProperty",
								name: control,
								label: { en: "Order" },
							},
						];
						break;
					case "external endpoint":
						config.case_search_endpoint_id = 9;
						config.properties = [
							{
								doc_type: "CaseSearchProperty",
								name: "priority",
								label: { en: "Priority" },
							},
						];
						break;
				}
				config.default_properties = defaults;
			},
		});
		const findings = closedCodes(reading);
		if (control === "later reset") {
			expect(findings).toEqual([]);
			const rows = listOf(reading).searchFilters ?? [];
			expect(
				rows.map((row) => "order" in row && requestOrderText(row.order)),
			).toEqual(["++priority:unknown", "+priority::ignored"]);
			return;
		}
		if (control === "dedicated order" || control === "phonetic") {
			expect(findings).toEqual([
				"case-search/default-order-with-an-unmapped-comparison",
			]);
			return;
		}
		expect(findings, JSON.stringify(findings)).toContain(
			control === "external endpoint"
				? "unrecognized:schema:DefaultCaseSearchProperty.property"
				: control === "commcare_sort"
					? "case-search/a-default-filter-and-a-search-property-sharing-one-name"
					: "case-search/a-prompt-that-reaches-hq-as-its-own-key-named-as-a-config-keys",
		);
		expect(findings).not.toContain(
			"case-search/default-order-with-an-unmapped-comparison",
		);
	},
);

it.each([
	"priority",
	"endpoint_id",
	"data_registry",
	"x_commcare_endpoint_id_extra",
	'"x_commcare_data_registry"',
])("still identifies the invalid lone order beside prompt %s", async (name) => {
	const reading = await readLists(patients([], { search: {} }), {
		edit: (app) => {
			const config = app.modules[0].search_config;
			config.default_properties = [
				{ property: "commcare_sort", defaultValue: "'++priority:unknown'" },
			];
			config.properties = [
				{ doc_type: "CaseSearchProperty", name, label: { en: "Priority" } },
			];
		},
	});
	expect(closedCodes(reading)).toContain(
		"case-search/default-order-with-an-unmapped-comparison",
	);
});

// HQ reads `@case_type` as the record's own type (`requestOrder.ts`'s
// attribute keys), so an order on it names no property the catalog gains.
it("adds no catalog property for an order on the record's own type", async () => {
	const reading = await readLists(patients([], { search: {} }), {
		edit: (app) => {
			app.modules[0].search_config.default_properties = [
				{ property: "commcare_sort", defaultValue: "'+@case_type:exact'" },
			];
			app.modules[0].search_config.custom_sort_properties = [
				{
					doc_type: "CaseSearchCustomSortProperty",
					property_name: "@case_type",
					sort_type: "exact",
					direction: "ascending",
				},
			];
		},
	});
	expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
	expect(
		reading.ctx.doc?.caseTypes?.flatMap((type) =>
			type.properties.map((property) => property.name),
		),
	).not.toContain("case_type");
});

// HQ builds `-` for `descending` and `+` for any other direction
// (`remote_requests.py`), so a dedicated row with no direction saved, as an
// app saved outside HQ's editor can hold, orders ascending.
it.each([null, ""])(
	"reads a dedicated sort row whose direction is %j as ascending",
	async (direction) => {
		const reading = await readLists(patients([], { search: {} }), {
			edit: (app) => {
				app.modules[0].search_config.custom_sort_properties = [
					{
						doc_type: "CaseSearchCustomSortProperty",
						property_name: "date_opened",
						sort_type: "date",
						direction,
					},
				];
			},
		});
		expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
		expect(searchOf(reading)).toMatchObject({
			requestOrder: [
				{ property: "date_opened", comparison: "date", direction: "ascending" },
			],
		});
	},
);

it("keeps an order bound to the requested record type that declares its property", async () => {
	const order = [
		{ property: "priority", comparison: "number", direction: "descending" },
	] as const;
	const listed = patients([], {
		search: { requestOrder: [...order] },
		list: {
			searchFilters: [
				{ uuid: uuid(33), kind: "request-record-type", caseType: "visit" },
			],
		},
	});
	const caseTypes = [
		...effectiveCaseTypes(listed),
		{
			name: "visit",
			properties: [
				{
					name: "priority",
					label: proseText("Priority"),
					data_type: "int" as const,
				},
			],
		},
	];
	const input = editDoc(listed, (doc) => {
		doc.caseTypes = caseTypes;
	});
	const reading = await readLists(input);
	expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
	expect(searchOf(reading)).toMatchObject({ requestOrder: order });
	const catalog = reading.ctx.doc?.caseTypes;
	expect(
		catalog
			?.find((type) => type.name === "patient")
			?.properties.map((property) => property.name),
	).not.toContain("priority");
	expect(
		catalog?.find((type) => type.name === "visit")?.properties,
	).toMatchObject([{ name: "priority", data_type: "int" }]);
});

it.each(["default filter", "dedicated setting"] as const)(
	"keeps a literal location key and an indexed worker property in the %s",
	async (carrier) => {
		const useDefault = carrier === "default filter";
		const readOrder = (property: string) =>
			readLists(patients([], { search: {} }), {
				edit: (app) => {
					const config = app.modules[0].search_config;
					if (useDefault) {
						config.default_properties = [
							{
								property: "commcare_sort",
								defaultValue: `'+${property}:exact'`,
							},
						];
					} else {
						config.custom_sort_properties = [
							{
								doc_type: "CaseSearchCustomSortProperty",
								property_name: property,
								sort_type: "exact",
								direction: "ascending",
							},
						];
					}
				},
			});
		const location = await readOrder("location_id");
		expect(closedCodes(location), JSON.stringify(location.findings)).toEqual(
			[],
		);
		const locationOrder = [
			{
				property: "location_id",
				literalKey: true,
				comparison: "text",
				direction: "ascending",
			},
		];
		if (useDefault)
			expect(listOf(location).searchFilters).toMatchObject([
				{ kind: "order", order: locationOrder },
			]);
		else
			expect(searchOf(location)).toMatchObject({ requestOrder: locationOrder });
		const worker = await readOrder("hq_user_id");
		expect(closedCodes(worker), JSON.stringify(worker.findings)).toEqual([]);
		const order = [
			{ property: "hq_user_id", comparison: "text", direction: "ascending" },
		];
		if (useDefault) {
			expect(listOf(worker).searchFilters).toMatchObject([
				{ kind: "order", order },
			]);
		} else {
			expect(searchOf(worker)).toMatchObject({ requestOrder: order });
		}

		const authoredFindings = (property: string, literalKey?: true) => {
			const term = {
				property,
				...(literalKey && { literalKey }),
				comparison: "text",
				direction: "ascending",
			} as const;
			const columns = [plainColumn(uuid(1), "hq_user_id", "Linked worker")];
			const doc = useDefault
				? patients(columns, {
						search: {},
						list: {
							searchFilters: [{ uuid: uuid(34), kind: "order", order: [term] }],
						},
					})
				: patients(columns, { search: { requestOrder: [term] } });
			const caseTypes = [
				...(doc.caseTypes ?? []).filter((type) => type.name !== "patient"),
				{
					name: "patient",
					properties: [
						{
							name: "hq_user_id",
							label: proseText("Linked worker"),
							data_type: "text" as const,
						},
						{
							name: "location_id",
							label: proseText("Location"),
							data_type: "text" as const,
						},
					],
				},
			];
			return runValidation(
				produce(doc, (draft) => {
					draft.caseTypes = caseTypes;
				}),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
		};
		expect(authoredFindings("location_id")).toEqual([
			expect.objectContaining({
				code: "CASE_SEARCH_FILTER_INVALID",
				details: { reason: "order-device-only", property: "location_id" },
			}),
		]);
		expect(authoredFindings("location_id", true)).toEqual([]);
		expect(authoredFindings("hq_user_id")).toEqual([]);
		expect(authoredFindings("hq_user_id", true)).toEqual([
			expect.objectContaining({
				code: "CASE_SEARCH_FILTER_INVALID",
				details: { reason: "order-catalog-property", property: "hq_user_id" },
			}),
		]);
	},
);

it.each([
	["-visit:date", "ascending"],
	["++priority:unknown", "ascending"],
	["-visit:date", "descending"],
] as const)(
	"keeps an index fallback after %s in its exact place (%s)",
	async (earlierText, direction) => {
		const earlier = {
			property: "visit",
			comparison: "date",
			direction: "descending",
		} as const;
		const first =
			earlierText === "-visit:date"
				? earlier
				: ({
						property: "priority",
						comparison: "discarded",
						savedComparison: "unknown",
						savedDirectionSigns: "++",
					} as const);
		const reset = {
			property: "priority",
			comparison: "indexed-fallback",
			direction,
		} as const;
		const nativeDefaults = [
			{ property: "commcare_sort", defaultValue: `'${earlierText}'` },
			{
				property: "commcare_sort",
				defaultValue: `'${direction === "ascending" ? "+" : "-"}priority::ignored'`,
			},
			{ property: "commcare_sort", defaultValue: "'-visit:date'" },
		];
		const input = patients([], { search: { workflow: "skipToResults" } });
		const read = await readLists(input, {
			edit: (app) => {
				app.modules[0].search_config.default_properties = nativeDefaults;
			},
		});
		expect(closedCodes(read), JSON.stringify(read.findings)).toEqual([]);
		expect(listOf(read).searchFilters).toMatchObject([
			{ kind: "order", order: [first] },
			{ kind: "order", order: [reset] },
			{ kind: "order", order: [earlier] },
		]);
		expect(
			read.ctx.facts.sameStateRewrites.filter((row) =>
				row.path.includes("/default_properties/"),
			),
		).toEqual([]);
		const authored = patients([], {
			search: { workflow: "skipToResults" },
			list: {
				searchFilters: [first, reset, earlier].map((term, index) => ({
					uuid: uuid(index + 70),
					kind: "order",
					order: [term],
				})),
			},
		});
		const roundTrip = await readLists(authored);
		expect(roundTrip.app.modules[0].search_config.default_properties).toEqual(
			nativeDefaults,
		);
		expect(closedCodes(roundTrip), JSON.stringify(roundTrip.findings)).toEqual(
			[],
		);
	},
);

it.each([
	"+status:exact",
	"+status",
	"+location_id:missing",
	"++@owner_id:unknown",
])(
	"preserves a discarded leading term %s beside the effective order",
	async (prefix) => {
		const stored = `${prefix},+priority:,-visit:date`;
		const input = patients([], { search: { workflow: "skipToResults" } });
		const read = await readLists(input, {
			edit: (app) => {
				app.modules[0].search_config.default_properties = [
					{ property: "commcare_sort", defaultValue: `'${stored}'` },
				];
			},
		});
		expect(closedCodes(read)).toEqual([]);
		const filters = listOf(read).searchFilters ?? [];
		const row = filters[0];
		if (!row || !("order" in row)) throw new Error("Expected the saved order.");
		expect(requestOrderText(row.order)).toBe(stored);
		expect(
			effectiveSearchOrder(filters, []).map((term) => term.property),
		).toEqual(["priority", "priority", "priority", "visit"]);
	},
);

it("preserves a mixed indexed fallback and drops its earlier date term at runtime", async () => {
	const stored = "-visit:date,+priority::obsolete";
	const input = patients([], { search: { workflow: "skipToResults" } });
	const read = await readLists(input, {
		edit: (app) => {
			app.modules[0].search_config.default_properties = [
				{ property: "commcare_sort", defaultValue: `'${stored}'` },
			];
		},
	});
	expect(closedCodes(read), JSON.stringify(read.findings)).toEqual([]);
	const filters = listOf(read).searchFilters;
	expect(filters).toMatchObject([
		{
			kind: "order",
			order: [
				{ property: "visit", comparison: "date", direction: "descending" },
				{
					property: "priority",
					comparison: "indexed-fallback",
					savedSuffix: "obsolete",
				},
			],
		},
	]);
	const row = filters?.[0];
	if (!row || !("order" in row))
		throw new Error("Expected the saved order filter.");
	expect(requestOrderText(row.order)).toBe(stored);
	expect(effectiveSearchOrder([row], [])).toEqual(
		["number", "date", "text"].map((comparison) => ({
			property: "priority",
			comparison,
			direction: "ascending",
			missing: "last",
		})),
	);
});

it("refuses a discarded order without a later reset in the same Search", () => {
	const saved = {
		uuid: uuid(71),
		kind: "order" as const,
		order: [
			{
				property: "notes",
				comparison: "discarded",
				savedComparison: "unknown",
				savedDirectionSigns: "++",
			},
		] as const,
	};
	const reset = {
		uuid: uuid(72),
		kind: "order" as const,
		order: [
			{
				property: "notes",
				comparison: "indexed-fallback",
				direction: "ascending",
			},
		] as const,
	};
	for (const searchFilters of [[saved], [reset, saved]]) {
		const doc = patients([], {
			search: { workflow: "skipToResults" },
			list: {
				searchFilters: searchFilters.map((row) => ({
					...row,
					order: [...row.order],
				})),
			},
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({
				code: "CASE_SEARCH_FILTER_INVALID",
				details: { reason: "discarded-order-needs-index-fallback" },
			}),
		);
	}
});

it.each([
	"multiple resets",
	"dynamic order",
	"dedicated order",
	"another receiver",
	"search prompt",
	"another record type",
	"opens on Search",
	"unmeasured reset spelling",
] as const)(
	"reads the built-in receiver’s fallback beside %s",
	async (control) => {
		const reading = await readLists(
			patients([], { search: { workflow: "skipToResults" } }),
			{
				edit: (app) => {
					const config = app.modules[0].search_config;
					const orders = [
						{ property: "commcare_sort", defaultValue: "'+priority::ignored'" },
					];
					switch (control) {
						case "multiple resets":
							orders.push({
								property: "commcare_sort",
								defaultValue: "'+visit::ignored'",
							});
							break;
						case "dynamic order":
							orders.push({
								property: "commcare_sort",
								defaultValue:
									"instance('commcaresession')/session/context/username",
							});
							break;
						case "dedicated order":
							config.custom_sort_properties = [
								{
									doc_type: "CaseSearchCustomSortProperty",
									property_name: "priority",
									sort_type: "numeric",
									direction: "ascending",
								},
							];
							break;
						case "another receiver":
							config.case_search_endpoint_id = 9;
							config.properties = [
								{ name: "priority", label: { en: "Priority" } },
							];
							break;
						case "search prompt":
							config.properties = [
								{ name: "priority", label: { en: "Priority" } },
							];
							break;
						case "another record type":
							config.additional_case_types = ["other"];
							break;
						case "opens on Search":
							config.default_search = false;
							break;
						case "unmeasured reset spelling":
							orders[0].defaultValue = "'+priority:'";
							break;
					}
					config.default_properties = orders;
				},
			},
		);
		const refusal =
			"case-search/default-properties-entry-keyed-commcare-sort-x-commcare-custom";
		if (control === "another receiver") {
			expect(closedCodes(reading)).toContain(
				"unrecognized:schema:DefaultCaseSearchProperty.property",
			);
		} else if (control === "dynamic order") {
			expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual(
				[],
			);
			expect(listOf(reading).searchFilters).toMatchObject([
				{
					target: { kind: "result-order" },
					value: term(literal("+priority::ignored")),
				},
				{ target: { kind: "result-order" } },
			]);
		} else {
			expect(closedCodes(reading)).not.toContain(refusal);
			const first = listOf(reading).searchFilters?.[0];
			expect(first).toMatchObject({
				kind: "order",
				order: [{ property: "priority", comparison: "indexed-fallback" }],
			});
			if (first && "order" in first)
				expect(requestOrderText(first.order)).toBe(
					control === "unmeasured reset spelling"
						? "+priority:"
						: "+priority::ignored",
				);
		}
	},
);

it("keeps all saved rows while only the last empty comparison chooses the server order", async () => {
	const texts = [
		"---visit:unknown:old:parts,+priority:",
		"--+visit::,priority:exact:old:parts",
		"+--priority::one:two,-visit:date",
	];
	const reading = await readLists(
		patients([], { search: { workflow: "skipToResults" } }),
		{
			edit: (app) => {
				app.modules[0].search_config.default_properties = texts.map((text) => ({
					property: "commcare_sort",
					defaultValue: `'${text}'`,
				}));
			},
		},
	);
	expect(closedCodes(reading), JSON.stringify(reading.findings)).toEqual([]);
	const rows = listOf(reading).searchFilters ?? [];
	expect(
		rows.map((row) => "order" in row && requestOrderText(row.order)),
	).toEqual(texts);
	expect(
		effectiveSearchOrder(rows, []).map(
			({ property, comparison, direction }) => [
				property,
				comparison,
				direction,
			],
		),
	).toEqual([
		["priority", "number", "ascending"],
		["priority", "date", "ascending"],
		["priority", "text", "ascending"],
		["visit", "date", "descending"],
	]);
});
