import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { searchEmissionFixture } from "@/lib/commcare/__tests__/searchEmissionFixture";
import {
	onlyXml,
	readXmlEvidence,
	xmlChildren,
} from "@/lib/commcare/__tests__/xmlEvidence";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { serializeXml } from "@/lib/commcare/serializeXml";
import { runValidation } from "@/lib/commcare/validator/runner";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	advancedSearchInputDef,
	type BlueprintDocShape,
	blueprintDocSchema,
	type CaseListConfig,
	calculatedColumn,
	contentRunsOn,
	proseText,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	ancestorPath,
	and,
	arith,
	dateAdd,
	dateCoerce,
	datetimeCoerce,
	double,
	eq,
	exists,
	gte,
	input,
	literal,
	lt,
	match,
	matchAll,
	or,
	prop,
	relationStep,
	term,
	whenInput,
} from "@/lib/domain/expression";
import {
	buildSearchQuery,
	buildSearchSession,
	type SearchQueryArgs,
} from "../searchSession";
import {
	composeXPathQueryEmission,
	composeXPathQueryPredicate,
} from "../xpathQuery";

const ID = testUuid("query-contract");
const parent = ancestorPath(relationStep("parent", "patient"));
function fixture() {
	const fixtureDoc = searchEmissionFixture("remote");
	const moduleUuid = fixtureDoc.moduleOrder[0];
	const configOf = (doc: BlueprintDocShape) => {
		const config = doc.modules[moduleUuid].caseListConfig;
		if (!config || !doc.caseTypes?.[0])
			throw new Error("Fixture has a typed case list");
		return config;
	};
	configOf(fixtureDoc);
	let doc = editDoc(fixtureDoc, (doc) => {
		doc.caseTypes?.[0]?.properties.push(
			{ name: "region", label: proseText("Region"), data_type: "text" },
			{ name: "age", label: proseText("Age"), data_type: "int" },
			{ name: "visit_date", label: proseText("Visit date"), data_type: "date" },
			{
				name: "last_seen",
				label: proseText("Last seen"),
				data_type: "datetime",
			},
		);
		configOf(doc).searchInputs = [];
	});
	const args = (): SearchQueryArgs => ({
		caseListConfig: configOf(doc),
		caseSearchConfig: {},
		caseType: "patient",
		moduleIndex: 0,
		wire: { autoLaunch: false, defaultSearch: false, inlineSearch: false },
		expressions: moduleExpressionContexts(doc, moduleUuid),
	});
	return {
		get config() {
			return configOf(doc);
		},
		get args() {
			return args();
		},
		/** The document with `edit` applied to the menu's case list. */
		edit(edit: (config: CaseListConfig) => void) {
			doc = editDoc(doc, (doc) => edit(configOf(doc)));
		},
		admitted() {
			// The document declares the platform its Search fields run on, as
			// `buildDoc` declares a fixture's.
			const [only, ...others] = contentRunsOn(doc);
			if (only !== undefined && others.length === 0)
				doc = editDoc(doc, (doc) => {
					doc.appSettings = { ...doc.appSettings, runsOnlyOn: only };
				});
			blueprintDocSchema.parse(toPersistableDoc(doc));
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			return args();
		},
	};
}
const queries = (args: SearchQueryArgs) =>
	xmlChildren(
		readXmlEvidence(serializeXml(buildSearchQuery(args).element)),
		"data",
	).map((node) => node.attributes);

// Private composition and dependency contracts. Full export/native session
// acceptance is owned by searchEmission and the native SearchRuntimeTest.
it("splits top-level conjunctions while preserving an OR as one complete clause", () => {
	const f = fixture();
	const regions = or(
		eq(prop("patient", "region"), literal("North")),
		eq(prop("patient", "region"), literal("South")),
	);
	const name = eq(prop("patient", "first_name"), literal("Ada"));
	f.edit((config) => {
		config.filter = and(matchAll(), regions);
		config.searchInputs = [
			advancedSearchInputDef(ID, "name_query", "Name", "text", name),
		];
	});
	const args = f.admitted();
	expect(
		composeXPathQueryPredicate(
			f.config,
			"patient",
			args.expressions({ slot: "case_list_filter" }),
		),
	).toEqual(and(regions, name));
	expect(queries(args)).toEqual([
		{ key: "case_type", ref: "'patient'" },
		{ key: "_xpath_query", ref: "\"region = 'North' or region = 'South'\"" },
		{ key: "_xpath_query", ref: "\"first_name = 'Ada'\"" },
	]);
});
it("removes an identity without changing the complete remaining fuzzy query and validation", () => {
	const f = fixture();
	f.edit((config) => {
		config.searchInputs = [
			simpleSearchInputDef(ID, "name_query", "Name", "text", "first_name", {
				mode: { kind: "fuzzy" },
			}),
		];
	});
	const without = buildSearchQuery(f.admitted());
	f.edit((config) => {
		config.filter = and(
			matchAll(),
			or(matchAll(), eq(prop("patient", "region"), literal("North"))),
		);
	});
	const withIdentity = buildSearchQuery(f.admitted());
	expect(serializeXml(withIdentity.element)).toBe(
		serializeXml(without.element),
	);
	expect(withIdentity.strings).toEqual(without.strings);
	expect(withIdentity.translationUnits).toEqual(without.translationUnits);
	expect(withIdentity.instances).toEqual(without.instances);
	expect(
		composeXPathQueryPredicate(
			f.config,
			"patient",
			f.args.expressions({ slot: "case_list_filter" }),
		),
	).toEqual(
		whenInput(
			input(ID),
			match(prop("patient", "first_name"), input(ID), "fuzzy"),
		),
	);
});
it.each(["exact", "fuzzy", "starts-with", "phonetic", "fuzzy-date"] as const)(
	"routes %s from the authored target and input identities",
	(mode) => {
		const f = fixture();
		const property = mode === "fuzzy-date" ? "visit_date" : "first_name";
		f.edit((config) => {
			config.searchInputs = [
				simpleSearchInputDef(
					ID,
					"query_value",
					"Value",
					mode === "fuzzy-date" ? "date" : "text",
					property,
					{ mode: { kind: mode } },
				),
			];
		});
		f.admitted();
		expect(
			composeXPathQueryPredicate(
				f.config,
				"patient",
				f.args.expressions({ slot: "case_list_filter" }),
			),
		).toEqual(
			whenInput(
				input(ID),
				mode === "exact"
					? eq(prop("patient", property), input(ID))
					: match(prop("patient", property), input(ID), mode),
			),
		);
		const query = readXmlEvidence(
			serializeXml(buildSearchQuery(f.args).element),
		);
		expect(onlyXml(xmlChildren(query, "prompt")).attributes.exclude).toBe(
			"true()",
		);
	},
);
it.each(["first_name", "visit_date"] as const)(
	"keeps the faithful bare-prompt route for %s",
	(property) => {
		const f = fixture();
		f.edit((config) => {
			config.searchInputs = [
				simpleSearchInputDef(
					ID,
					property,
					"Value",
					property === "visit_date" ? "date-range" : "text",
					property,
				),
			];
		});
		f.admitted();
		expect(
			composeXPathQueryPredicate(
				f.config,
				"patient",
				f.args.expressions({ slot: "case_list_filter" }),
			),
		).toBeUndefined();
		expect(queries(f.args)).toEqual([{ key: "case_type", ref: "'patient'" }]);
		const prompt = onlyXml(
			xmlChildren(
				readXmlEvidence(serializeXml(buildSearchQuery(f.args).element)),
				"prompt",
			),
		);
		expect(prompt.attributes).toEqual(
			property === "visit_date"
				? { key: property, input: "daterange" }
				: { key: property },
		);
	},
);
it.each(["visit_date", "last_seen"] as const)(
	"keeps both bounds of a related %s day under one quantifier",
	(property) => {
		const f = fixture();
		f.edit((config) => {
			config.searchInputs = [
				simpleSearchInputDef(ID, "parent_day", "Parent day", "date", property, {
					via: parent,
				}),
			];
		});
		f.admitted();
		const day = term(input(ID));
		const next = dateAdd(dateCoerce(day), "days", term(literal(1)));
		const bounds = and(
			gte(
				prop("patient", property),
				property === "visit_date" ? dateCoerce(day) : datetimeCoerce(day),
			),
			lt(
				prop("patient", property),
				property === "visit_date" ? next : datetimeCoerce(next),
			),
		);
		expect(
			composeXPathQueryPredicate(
				f.config,
				"patient",
				f.args.expressions({ slot: "case_list_filter" }),
			),
		).toEqual(whenInput(input(ID), exists(parent, bounds)));
		expect(queries(f.args).map((node) => node.key)).toEqual([
			"case_type",
			"_xpath_query",
		]);
	},
);
it("collects the input dependency inside a computed query value", () => {
	const f = fixture();
	f.edit((config) => {
		config.filter = whenInput(
			input(ID),
			eq(
				prop("patient", "age"),
				arith("+", double(term(input(ID))), term(literal(1))),
			),
		);
		config.searchInputs = [
			advancedSearchInputDef(ID, "trigger", "Trigger", "text", matchAll()),
		];
	});
	f.admitted();
	const query = buildSearchQuery(f.args);
	expect(query.instances.map(({ id }) => id)).toEqual(["search-input:results"]);
	expect(queries(f.args).map((node) => node.key)).toEqual([
		"case_type",
		"_xpath_query",
	]);
	expect(
		composeXPathQueryPredicate(
			f.config,
			"patient",
			f.args.expressions({ slot: "case_list_filter" }),
		),
	).toEqual(f.config.filter);
});
it.each([false, true])(
	"requests supporting cases without declaring instances only read by details, sorted=%s",
	(sorted) => {
		const f = fixture();
		const hidden = calculatedColumn(
			testUuid("hidden-parent"),
			"Parent name",
			term(prop("patient", "first_name", parent)),
			{
				visibleInList: false,
				visibleInDetail: false,
				...(sorted ? { sort: { direction: "asc" as const, priority: 0 } } : {}),
			},
		);
		f.edit((config) => {
			config.columns.push(hidden);
			config.listColumnOrder.push(hidden.uuid);
			config.detailColumnOrder.push(hidden.uuid);
		});
		f.admitted();
		// A calculation hidden from both screens is still a field of the
		// short detail, evaluated for every row, order rule or not.
		const query = buildSearchQuery(f.args);
		expect(query.instances).toEqual([]);
		// No input and no clause: the zero-input sentinel, as HQ's build sends.
		expect(queries(f.args)).toEqual([
			{ key: "case_type", ref: "'patient'" },
			{ key: "_xpath_query", ref: "'match-all()'" },
			{ key: "x_commcare_include_all_related_cases", ref: "'true'" },
		]);
	},
);
it("joins authored title/subtitle and prompt labels to their locale references", () => {
	const f = fixture();
	f.edit((config) => {
		config.searchInputs = [
			simpleSearchInputDef(
				ID,
				"first_name",
				"Patient name",
				"text",
				"first_name",
			),
		];
	});
	const args = {
		...f.admitted(),
		caseSearchConfig: {
			searchScreenTitle: "Find a patient",
			searchScreenSubtitle: "A name can help.",
		},
	};
	const result = buildSearchQuery(args);
	const query = readXmlEvidence(serializeXml(result.element));
	expect(query.children.map((node) => node.name)).toEqual([
		"title",
		"description",
		"data",
		"prompt",
	]);
	for (const [element, id] of [
		["title", "case_search.m0.inputs"],
		["description", "case_search.m0.description"],
	]) {
		expect(
			onlyXml(
				xmlChildren(
					onlyXml(xmlChildren(onlyXml(xmlChildren(query, element)), "text")),
					"locale",
				),
			).attributes,
		).toEqual({ id });
	}
	expect(result.strings).toEqual({
		"case_search.m0.inputs": "Find a patient",
		"case_search.m0.description": "A name can help.",
		"search_property.m0.first_name": "Patient name",
	});
	// With no subtitle the description is written blank, as HQ's build of
	// the saved app writes it.
	const uncustomized = buildSearchQuery(f.args);
	expect(uncustomized.strings).toEqual({
		"case_search.m0.inputs": "Search",
		"case_search.m0.description": "",
		"search_property.m0.first_name": "Patient name",
	});
	expect(
		xmlChildren(
			readXmlEvidence(serializeXml(uncustomized.element)),
			"description",
		),
	).toHaveLength(1);
});
it.each([false, true])(
	"carries a confirmation detail only when one is emitted: %s",
	(hasDetailScreen) => {
		const f = fixture();
		const result = buildSearchSession({ ...f.admitted(), hasDetailScreen });
		const session = readXmlEvidence(serializeXml(result.element));
		expect(session.children.map((node) => node.name)).toEqual([
			"query",
			"datum",
		]);
		expect(onlyXml(xmlChildren(session, "datum")).attributes).toEqual({
			id: "search_case_id",
			nodeset:
				"instance('results')/results/case[@case_type = 'patient'][not(commcare_is_related_case = true())]",
			value: "./@case_id",
			"detail-select": "m0_search_short",
			...(hasDetailScreen ? { "detail-confirm": "m0_search_long" } : {}),
		});
		expect(result.instances.map(({ id }) => id)).toEqual(["results"]);
	},
);
it("refuses bare input references and property-to-property CSQL after an explicit validator bypass", () => {
	const f = fixture();
	f.edit((config) => {
		config.searchInputs = [
			advancedSearchInputDef(ID, "query_value", "Value", "text", matchAll()),
		];
	});
	f.admitted();
	f.edit((config) => {
		config.filter = eq(prop("patient", "first_name"), input(ID));
	});
	expect(() =>
		composeXPathQueryEmission(
			f.config,
			"patient",
			f.args.expressions({ slot: "case_list_filter" }),
		),
	).toThrow(
		/search-input reference .* outside its when-input-present envelope/,
	);
	f.edit((config) => {
		config.filter = eq(
			prop("patient", "first_name"),
			prop("patient", "region"),
		);
	});
	expect(() =>
		composeXPathQueryEmission(
			f.config,
			"patient",
			f.args.expressions({ slot: "case_list_filter" }),
		),
	).toThrow(/composed _xpath_query predicate is not representable/);
});
