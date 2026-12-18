import AdmZip from "adm-zip";
import { produce } from "immer";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { searchInputUpdateMutation } from "@/lib/doc/searchInputMutations";
import {
	type BlueprintDoc,
	blueprintDocSchema,
	NO_SEARCH_SCREEN_TITLE,
	type SearchInputScreenPredicateSlot,
	searchInputGroupLabelUnitId,
	simpleSearchInputDef,
	translationUnitsById,
} from "@/lib/domain";
import {
	ancestorPath,
	count,
	type Expression,
	eq,
	gt,
	input,
	isBlank,
	literal,
	prop,
	relationStep,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { compileCcz } from "../compiler";
import { expandDoc } from "../expander";
import { generatedSearchChecks } from "../generatedSearchWording";
import { requiredProjectSpaceCapabilities } from "../projectSpaceCompatibility";
import { canonDocument } from "../reader/canon";
import {
	moduleNamed,
	readDoc,
	readMenusOf,
} from "../reader/menus/__tests__/menuReading";
import { COMMCARE_SERVER_IDS, type CommCareServer } from "../servers";
import { validateHqJson } from "../validator/hqJsonOracle";
import { runValidation } from "../validator/runner";
import { collectOracleInstanceRefs } from "../validator/suiteOracle";
import { ROUTE, twoMenus } from "./menuFormRoutesFixture";
import {
	searchEmissionFixture,
	searchEmissionScenarios,
} from "./searchEmissionFixture";
import {
	onlyXml,
	readXmlEvidence,
	type XmlEvidence,
	xmlChildren,
} from "./xmlEvidence";

const origins = {
	production: "https://www.commcarehq.org",
	india: "https://india.commcarehq.org",
	eu: "https://eu.commcarehq.org",
};
function exported(doc: BlueprintDoc, server: CommCareServer = "production") {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const runtimeTarget = { server, domain: "clinic", appId: "released-app" };
	const hq = expandDoc(doc, { runtimeTarget });
	const zip = new AdmZip(compileCcz(hq, doc.appName, doc, { runtimeTarget }));
	return { hq, zip, suite: readXmlEvidence(zip.readAsText("suite.xml")) };
}
const one = (node: XmlEvidence, name: string) =>
	onlyXml(xmlChildren(node, name));
function entry(suite: XmlEvidence, command: string) {
	return onlyXml(
		xmlChildren(suite, "entry").filter(
			(node) => one(node, "command").attributes.id === command,
		),
	);
}
const sessionRef = (id: string) =>
	`instance('commcaresession')/session/data/${id}`;
const claimed = (id: string) =>
	`count(instance('casedb')/casedb/case[@case_id = ${sessionRef(id)}])`;
const claimUrl = "https://www.commcarehq.org/a/clinic/phone/claim-case/";

const phoneField = testUuid("clinic-lookup");
const startingDates = term(literal("2025-03-01 to 2025-03-31"));

function listingSearchDoc() {
	return editDoc(twoMenus(), (doc) => {
		const patient = doc.caseTypes?.[0];
		const list = doc.modules[ROUTE].caseListConfig;
		if (!patient || !list) throw new Error("Expected a patient list.");
		patient.properties.push(
			{ name: "phone", label: proseText("Phone"), data_type: "text" },
			{ name: "due", label: proseText("Due"), data_type: "date" },
		);
		list.searchInputs = [
			simpleSearchInputDef(phoneField, "lookup", "Phone", "text", "phone"),
			simpleSearchInputDef(
				testUuid("clinic-due"),
				"due",
				"Due",
				"date-range",
				"due",
				{
					default: startingDates,
				},
			),
		];
	});
}

it.each([true, false])(
	"checks related lookups for the listing menu's own derived Search (parent %s)",
	(related) => {
		const doc = editDoc(listingSearchDoc(), (draft) => {
			const patient = draft.caseTypes?.[0];
			const list = draft.modules[ROUTE].caseListConfig;
			if (!patient || !list || !draft.caseTypes)
				throw new Error("Expected a patient list.");
			patient.parent_type = "household";
			draft.caseTypes.push({
				name: "household",
				properties: [
					{ name: "phone", label: proseText("Phone"), data_type: "text" },
				],
			});
			list.searchInputs = [
				simpleSearchInputDef(
					phoneField,
					"lookup",
					"Phone",
					"text",
					"phone",
					related
						? { via: ancestorPath(relationStep("parent", "household")) }
						: {},
				),
			];
		});
		const { hq } = exported(doc);
		const [query] = hq.modules[0].search_config.default_properties;
		expect(query.defaultValue).toContain("phone");
		expect(query.defaultValue.includes("ancestor-exists(")).toBe(related);
		expect(
			requiredProjectSpaceCapabilities(doc).some(
				({ id }) => id === "related-case-search",
			),
		).toBe(related);
	},
);

it("keeps the listing menu's own Search match and guard in both exports", () => {
	const doc = listingSearchDoc();
	const { hq, suite } = exported(doc);
	const [clinic, patients] = hq.modules;
	expect(clinic.doc_type).toBe("ShadowModule");
	expect(clinic).not.toHaveProperty("case_type");
	expect(patients.search_config.properties).toEqual([]);
	const search = clinic.search_config;
	expect(search.default_properties).toMatchObject([
		{
			property: "_xpath_query",
			defaultValue: expect.stringContaining("phone"),
		},
	]);
	// The two linked Visit entry points also request a case claim.
	const request = onlyXml(
		xmlChildren(suite, "remote-request").filter(
			(node) => one(node, "command").attributes.id === "search_command.m0",
		),
	);
	const query = one(one(request, "session"), "query");
	expect(xmlChildren(query, "data").map((node) => node.attributes)).toEqual([
		{ key: "case_type", ref: "'patient'" },
		{ key: "_xpath_query", ref: search.default_properties[0].defaultValue },
	]);
	const guard = generatedSearchChecks(doc, ROUTE).get(phoneField);
	expect(guard?.text).toContain("single and double quotation marks");
	const [lookup] = xmlChildren(query, "prompt");
	expect(lookup.attributes).toMatchObject({ key: "lookup", exclude: "true()" });
	expect(search.properties).toMatchObject([
		{
			name: "lookup",
			exclude: true,
			validations: [
				{
					test: one(lookup, "validation").attributes.test,
					text: { en: guard?.text },
				},
			],
		},
		{ name: "due", input_: "daterange" },
	]);
});

it.each(["first", "held"] as const)(
	"keeps the listing menu's phone match and starting dates on a %s read",
	async (mode) => {
		const read = await readMenusOf(listingSearchDoc(), undefined, true, mode);
		expect(read.outcome.defects).toEqual([]);
		expect(read.findings).toEqual([]);
		const doc = readDoc(read);
		const clinic = moduleNamed(doc, "Clinic");
		expect(clinic.caseType).toBeUndefined();
		expect(clinic.formsFromMenu?.menuUuid).toBe(
			moduleNamed(doc, "Patients").uuid,
		);
		expect(clinic.caseListConfig?.searchInputs).toMatchObject([
			{ name: "lookup", kind: "simple", type: "text", property: "phone" },
			{
				name: "due",
				kind: "simple",
				type: "date-range",
				property: "due",
				default: startingDates,
			},
		]);
		expect(
			doc.caseTypes?.find((type) => type.name === "patient")?.properties,
		).toContainEqual(
			expect.objectContaining({ name: "due", data_type: "date" }),
		);
		expect(
			doc.caseTypes?.find((type) => type.name === "patient")?.properties,
		).toContainEqual(expect.objectContaining({ name: "phone" }));
		expect(canonDocument(doc).caseTypes).toEqual(doc.caseTypes);
		expect(expandDoc(doc).modules[0].search_config).toEqual(
			read.app.modules[0].search_config,
		);
	},
);

it("keeps each query, its selection and its form answer under the supplying menu's name", () => {
	const { suite, hq, zip } = exported(searchEmissionFixture("named-parent"));
	const session = one(entry(suite, "m0-f0"), "session");
	expect(session.children.map((node) => node.name)).toEqual([
		"query",
		"datum",
		"query",
		"datum",
	]);
	const queries = xmlChildren(session, "query");
	const datums = xmlChildren(session, "datum");
	expect(queries.map((query) => query.attributes["storage-instance"])).toEqual([
		"results:FamilyLookup",
		"results:MemberLookup",
	]);
	expect(
		queries.map((query) =>
			xmlChildren(query, "prompt").map((prompt) => prompt.attributes.key),
		),
	).toEqual([["first_name"], ["first_name"]]);
	for (const [index, query] of queries.entries()) {
		expect(datums[index].attributes.nodeset).toContain(
			`instance('${query.attributes["storage-instance"]}')`,
		);
	}
	expect(
		hq.modules.map((module) => module.search_config.instance_name),
	).toEqual(["MemberLookup", "FamilyLookup"]);
	const form = zip.readAsText("modules-0/forms-0.xml");
	expect(form).toContain(
		'src="jr://instance/search-input/results:FamilyLookup"',
	);
	expect(form).toContain(
		'src="jr://instance/search-input/results:MemberLookup"',
	);
});

it("returns request-only records without offering them for selection or claiming", () => {
	const { suite } = exported(searchEmissionFixture("mixed-records"));
	const formEntry = entry(suite, "m0-f0");
	const session = one(formEntry, "session");
	const query = one(session, "query");
	expect(xmlChildren(query, "data").map((node) => node.attributes)).toEqual([
		{ key: "case_type", ref: "'patient'" },
		{ key: "case_type", ref: "'household'" },
		{ key: "case_type", ref: "'referral'" },
		{ key: "x_commcare_include_all_related_cases", ref: "'false'" },
		{ key: "x_commcare_custom_related_case_property", ref: "'care_record'" },
	]);
	const datum = one(session, "datum");
	expect(datum.attributes).toEqual({
		id: "case_id",
		nodeset:
			"instance('results:inline')/results/case[@case_type = 'patient' or @case_type = 'household'][@status = 'open'][not(commcare_is_related_case = true())]",
		value: "./@case_id",
		"detail-select": "m0_case_short",
		"detail-confirm": "m0_case_long",
	});
	const post = one(formEntry, "post");
	expect(one(post, "data").attributes).toEqual({
		key: "case_id",
		ref: sessionRef(datum.attributes.id),
	});
	expect(one(entry(suite, "m1-case-list"), "command").attributes.id).toBe(
		"m1-case-list",
	);
});

it("keeps a renamed and moved Search address receiver linked by identity", () => {
	const doc = searchEmissionFixture("remote-address-picker");
	const moduleUuid = doc.moduleOrder[0];
	const config = doc.modules[moduleUuid].caseListConfig;
	const [address, receiving] = config?.searchInputs ?? [];
	if (address?.kind !== "address" || !receiving)
		throw new Error("Expected an address and its receiving field.");
	const edited = mutationCommitVerdict(
		doc,
		[
			searchInputUpdateMutation(moduleUuid, address, {
				...address,
				name: "street_address",
			}),
			{
				kind: "moveSearchInput",
				moduleUuid,
				uuid: address.uuid,
				after: receiving.uuid,
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
	const { suite, hq } = exported(edited.nextDoc);
	const query = one(
		one(onlyXml(xmlChildren(suite, "remote-request")), "session"),
		"query",
	);
	const prompts = xmlChildren(query, "prompt");
	expect(prompts.map((prompt) => prompt.attributes.key)).toEqual([
		receiving.name,
		"street_address",
	]);
	expect(prompts[0].attributes.receive).toBe("street_address-city");
	expect(hq.modules[0].search_config.properties[0].receiver_expression).toBe(
		"street_address-city",
	);
	expect(
		mutationCommitVerdict(
			edited.nextDoc,
			[{ kind: "removeSearchInput", moduleUuid, uuid: address.uuid }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		),
	).toMatchObject({
		ok: false,
		findings: [{ code: "CASE_LIST_SEARCH_ADDRESS_FIELD" }],
	});
});

it("emits two localized headings and leaves headings out of the search request", () => {
	const { suite, hq, zip } = exported(searchEmissionFixture("grouped-prompts"));
	const query = one(one(entry(suite, "m0-f0"), "session"), "query");
	expect(query.children.map(({ name }) => name)).toEqual([
		"group",
		"group",
		"title",
		"description",
		"data",
		"prompt",
		"prompt",
	]);
	expect(
		hq.modules[0].search_config.properties.map(
			({ name, is_group, group_key }) => ({ name, is_group, group_key }),
		),
	).toEqual([
		{ name: "group_header_0", is_group: true, group_key: "group_header_0" },
		{ name: "first_name", is_group: undefined, group_key: "group_header_0" },
		{ name: "group_header_2", is_group: true, group_key: "group_header_2" },
		{ name: "case_name", is_group: undefined, group_key: "group_header_2" },
	]);
	expect(xmlChildren(query, "prompt").map((node) => node.attributes)).toEqual([
		{ key: "first_name", group_key: "group_header_0" },
		{ key: "case_name", group_key: "group_header_2" },
	]);
	expect(
		xmlChildren(query, "group").map((node) => [
			node.attributes.key,
			one(one(one(node, "display"), "text"), "locale").attributes.id,
		]),
	).toEqual([
		["group_header_0", "search_property.m0.group_header_0"],
		["group_header_2", "search_property.m0.group_header_2"],
	]);
	expect(xmlChildren(query, "data").map((node) => node.attributes.key)).toEqual(
		["case_type"],
	);
	const locale = zip.readAsText("en/app_strings.txt");
	expect(locale).toContain(
		"search_property.m0.group_header_0=Personal details",
	);
	expect(locale).toContain("search_property.m0.group_header_2=Case details");
});

it("writes a heading translation and the other heading's existing fallback", () => {
	const grouped = searchEmissionFixture("grouped-prompts");
	const first =
		grouped.modules[grouped.moduleOrder[0]].caseListConfig
			?.searchInputGroups?.[0];
	if (first === undefined) throw new Error("Missing first Search heading");
	const id = searchInputGroupLabelUnitId(first.uuid);
	const unit = translationUnitsById(grouped).get(id);
	if (unit === undefined) throw new Error("Missing heading translation unit");
	const doc = editDoc(grouped, (doc) => {
		doc.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			translations: {
				spa: {
					[id]: {
						value: "Datos personales",
						sourceFingerprint: unit.sourceFingerprint,
						translatedFrom: "eng",
						origin: "human",
						review: "reviewed",
					},
				},
			},
		};
	});
	const { hq, zip } = exported(doc);
	expect(hq.modules[0].search_config.properties[0]?.label).toEqual({
		en: "Personal details",
		es: "Datos personales",
	});
	const text = zip.readAsText("es/app_strings.txt");
	expect(text).toContain("search_property.m0.group_header_0=Datos personales");
	expect(text).toContain("search_property.m0.group_header_2=Case details");
});

// These single-query documents are regenerated by native HQ contributors
// and executed by Core. This always-run suite checks archive and projection joins.
it.each(
	searchEmissionScenarios.filter(
		(scenario) =>
			scenario !== "named-parent" &&
			scenario !== "mixed-records" &&
			scenario !== "grouped-prompts" &&
			scenario !== "remote-grouped-prompts" &&
			scenario !== "remote-address-picker",
	),
)("exports the complete Search session for %s", (scenario) => {
	const { suite, hq, zip } = exported(searchEmissionFixture(scenario));
	const remote = scenario.startsWith("remote");
	const multiple = scenario === "multiple" || scenario === "remote-multiple";
	const browse = scenario === "browse";
	const parent = scenario === "parent";
	const primary = entry(suite, browse ? "m0-case-list" : "m0-f0");
	const requests = xmlChildren(suite, "remote-request");
	expect(requests.length).toBe(remote ? 1 : 0);
	const search = remote ? onlyXml(requests) : primary;
	if (remote)
		expect(one(search, "command").attributes).toEqual({
			id: "search_command.m0",
		});
	const session = one(search, "session");
	expect(session.children.map((node) => node.name)).toEqual([
		...(parent ? ["datum"] : []),
		"query",
		multiple ? "instance-datum" : "datum",
	]);
	const query = one(session, "query");
	const automatic = ["automatic", "hidden", "hidden-link"].includes(scenario);
	expect(query.attributes).toEqual({
		url: "https://www.commcarehq.org/a/clinic/phone/search/released-app/",
		default_search: String(automatic),
		"storage-instance": remote ? "results" : "results:inline",
		template: "case",
	});
	expect(hq.modules[0].search_config.inline_search).toBe(!remote);
	// Every scenario searches first or skips to its results: the remote
	// ones are search first whose forms read their own case.
	expect(hq.modules[0].search_config.auto_launch).toBe(true);
	expect(hq.modules[0].search_config.default_search).toBe(automatic);
	expect(one(one(one(query, "title"), "text"), "locale").attributes).toEqual({
		id: "case_search.m0.inputs",
	});
	const prompts = xmlChildren(query, "prompt");
	const promptKeys =
		scenario === "automatic"
			? []
			: scenario === "hidden" || scenario === "hidden-link"
				? ["search_time"]
				: scenario === "advanced"
					? ["first_name", "note"]
					: scenario === "remote-defaults"
						? ["first_name", "echo"]
						: ["first_name"];
	expect(prompts.map((node) => node.attributes.key)).toEqual(promptKeys);
	expect(prompts.map((node) => node.attributes.default)).toEqual(
		promptKeys.map(() =>
			scenario === "hidden" || scenario === "hidden-link"
				? "'now'"
				: scenario === "remote-defaults"
					? "instance('commcaresession')/session/user/data/default_name"
					: undefined,
		),
	);
	const data = xmlChildren(query, "data");
	expect(data.map((node) => node.attributes.key)).toEqual([
		"case_type",
		...(scenario === "automatic" ? ["_xpath_query"] : []),
		...(multiple ? ["x_commcare_include_all_related_cases"] : []),
		...(scenario === "remote-defaults"
			? ["_xpath_query", "commcare_blacklisted_owner_ids"]
			: []),
		...(parent || scenario === "advanced" ? ["_xpath_query"] : []),
	]);
	expect(data[0].attributes).toEqual({ key: "case_type", ref: "'patient'" });
	if (multiple)
		expect(data[1].attributes).toEqual({
			key: "x_commcare_include_all_related_cases",
			ref: "'true'",
		});
	if (scenario === "advanced")
		expect(data.at(-1)?.attributes.ref).toBe(
			hq.modules[0].search_config.default_properties[0].defaultValue,
		);
	if (parent)
		expect(data.at(-1)?.attributes).toEqual({
			key: "_xpath_query",
			ref: "\"ancestor-exists(parent, @case_type='parent_case')\"",
		});
	const datum = session.children.at(-1);
	if (!datum) throw new Error("Missing Search selection");
	const datumId = remote
		? multiple
			? "search_selected_cases"
			: "search_case_id"
		: multiple
			? "selected_cases"
			: "case_id";
	const detailPrefix = remote ? "m0_search" : "m0_case";
	expect(datum.attributes).toEqual({
		id: datumId,
		nodeset: `instance('${remote ? "results" : "results:inline"}')/results/case[@case_type = 'patient']${remote ? "" : "[@status = 'open']"}[not(commcare_is_related_case = true())]${parent ? "[index/*[not(@relationship = 'extension')] = instance('commcaresession')/session/data/parent_id]" : ""}`,
		value: "./@case_id",
		"detail-select": `${detailPrefix}_short`,
		"detail-confirm": `${detailPrefix}_long`,
		...(multiple ? { "max-select-value": "100" } : {}),
	});
	const detailIds = xmlChildren(suite, "detail").map(
		(node) => node.attributes.id,
	);
	expect(detailIds).toEqual([
		"m0_case_short",
		"m0_case_long",
		...(parent ? ["m1_case_short", "m1_case_long"] : []),
		...(scenario === "registration-link" || scenario === "hidden-link"
			? ["m1_case_short", "m1_case_long"]
			: []),
		...(remote ? ["m0_search_short", "m0_search_long"] : []),
	]);
	for (const key of ["detail-select", "detail-confirm"])
		expect(detailIds).toContain(datum.attributes[key]);
	// Every form entry launches the actual packaged form, not a copied fixture namespace.
	for (const [moduleIndex, module] of hq.modules.entries())
		for (const [formIndex, form] of module.forms.entries()) {
			const formEntry = entry(suite, `m${moduleIndex}-f${formIndex}`);
			expect(one(formEntry, "form").text).toBe(form.xmlns);
			expect(
				zip.getEntry(`modules-${moduleIndex}/forms-${formIndex}.xml`),
			).not.toBeNull();
		}
	if (browse) {
		expect(xmlChildren(primary, "post")).toEqual([]);
		expect(xmlChildren(primary, "form")).toEqual([]);
	} else {
		const post = one(search, "post");
		expect(post.attributes).toEqual({
			url: claimUrl,
			relevant:
				multiple || parent ? "$case_id != ''" : `${claimed(datumId)} = 0`,
		});
		expect(post.children.map((node) => [node.name, node.attributes])).toEqual(
			multiple
				? [
						[
							"data",
							{
								key: "case_id",
								nodeset: `instance('${datumId}')/results/value`,
								exclude:
									"count(instance('casedb')/casedb/case[@case_id = current()/.]) = 1",
								ref: ".",
							},
						],
					]
				: [
						[
							"data",
							{
								key: "case_id",
								ref: sessionRef(datumId),
								...(parent ? { exclude: `${claimed(datumId)} != 0` } : {}),
							},
						],
						...(parent
							? [
									[
										"data",
										{
											key: "case_id",
											ref: sessionRef("parent_id"),
											exclude: `${claimed("parent_id")} != 0`,
										},
									],
								]
							: []),
					],
		);
	}
	if (remote) {
		const push = one(one(search, "stack"), "push");
		expect(push.children.map((node) => [node.name, node.attributes])).toEqual([
			["rewind", { value: sessionRef(datumId) }],
		]);
	} else if (!browse) {
		const create = one(one(primary, "stack"), "create");
		expect(create.children.map((node) => [node.name, node.attributes])).toEqual(
			[["command", { value: "'m0'" }]],
		);
	}
});

it.each(["registration-link", "hidden-link"] as const)(
	"joins %s to its new case through the hydration frame",
	(scenario) => {
		const { suite } = exported(searchEmissionFixture(scenario));
		const source = entry(suite, "m1-f0");
		expect(one(one(source, "session"), "datum").attributes).toEqual({
			id: "case_id_new_patient_0",
			function: "uuid()",
		});
		const create = one(one(source, "stack"), "create");
		expect(create.children.map((node) => [node.name, node.attributes])).toEqual(
			[
				["command", { value: "'m0'" }],
				[
					"query",
					{
						id: "results:inline",
						value:
							"https://www.commcarehq.org/a/clinic/phone/case_fixture/released-app/",
					},
				],
				[
					"datum",
					{ id: "case_id", value: sessionRef("case_id_new_patient_0") },
				],
				["command", { value: "'m0-f0'" }],
			],
		);
		expect(
			one(create, "query").children.map((node) => [node.name, node.attributes]),
		).toEqual([
			["data", { key: "case_type", ref: "'patient'" }],
			["data", { key: "case_id", ref: sessionRef("case_id_new_patient_0") }],
		]);
	},
);

it.each(COMMCARE_SERVER_IDS)(
	"binds %s URLs at the actual Search, claim and hydration slots",
	(server) => {
		for (const scenario of ["registration-link", "remote"] as const) {
			const { suite } = exported(searchEmissionFixture(scenario), server);
			const search =
				scenario === "remote"
					? onlyXml(xmlChildren(suite, "remote-request"))
					: entry(suite, "m0-f0");
			expect(one(one(search, "session"), "query").attributes.url).toBe(
				`${origins[server]}/a/clinic/phone/search/released-app/`,
			);
			expect(one(search, "post").attributes.url).toBe(
				`${origins[server]}/a/clinic/phone/claim-case/`,
			);
			if (scenario === "registration-link")
				expect(
					one(one(one(entry(suite, "m1-f0"), "stack"), "create"), "query")
						.attributes.value,
				).toBe(`${origins[server]}/a/clinic/phone/case_fixture/released-app/`);
		}
	},
);

// Finding 53: a search with no input and no clause sends `match-all()` on
// both paths; one with a Results filter sends the filter alone on both.
it.each([
	["a zero-input search", false],
	["a search with a Results filter", true],
] as const)(
	"sends the same _xpath_query values on both paths for %s",
	(_label, filtered) => {
		const doc = editDoc(searchEmissionFixture("automatic"), (doc) => {
			const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
			if (!config) throw new Error("Fixture has a case list");
			if (filtered)
				config.filter = eq(prop("patient", "first_name"), literal("Ada"));
		});
		const { hq, suite } = exported(doc);
		const query = one(one(entry(suite, "m0-f0"), "session"), "query");
		const local = xmlChildren(query, "data")
			.filter((node) => node.attributes.key === "_xpath_query")
			.map((node) => node.attributes.ref);
		const uploaded = hq.modules[0].search_config.default_properties.map(
			(property) => {
				expect(property.property).toBe("_xpath_query");
				return property.defaultValue;
			},
		);
		expect(local).toEqual(uploaded);
		expect(local).toHaveLength(1);
		if (filtered) expect(local[0]).not.toBe("'match-all()'");
		else expect(local).toEqual(["'match-all()'"]);
	},
);

it("rejects a Search starting value that reads another answer before answers exist", () => {
	const doc = editDoc(searchEmissionFixture("remote-defaults"), (doc) => {
		const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
		if (!config) throw new Error("Fixture has Search");
		const echo = config.searchInputs[1];
		if (echo.kind === "hidden" || echo.type === "date-range")
			throw new Error("Fixture has visible Echo");
		echo.default = term(input(config.searchInputs[0].uuid));
	});
	blueprintDocSchema.parse(toPersistableDoc(doc));
	expect(
		runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map((finding) => [
			finding.code,
			finding.details?.slot,
		]),
	).toEqual([
		[
			"CASE_LIST_BARE_SEARCH_INPUT_REF",
			"caseListConfig.searchInputs[1].default",
		],
	]);
});

function editRestoredPropertyFilter(
	doc: BlueprintDoc,
	slot: SearchInputScreenPredicateSlot,
	property: string | Extract<Expression, { kind: "project" }>,
	filter?: Expression,
) {
	const moduleUuid = doc.moduleOrder[0];
	const prompt = doc.modules[moduleUuid].caseListConfig?.searchInputs[0];
	if (prompt?.kind !== "simple") throw new Error("Missing Search prompt.");
	const position = count(term(input(prompt.uuid)));
	const first = (name: string): Expression => ({
		kind: "project",
		of: { kind: "cases", source: "casedb", first: true, where: [] },
		value: { kind: "restored-property", name },
	});
	const hasProperty = (of: Expression, where: [Expression, ...Expression[]]) =>
		gt(count({ kind: "filtered-nodes", of, where }), literal(0));
	const condition = hasProperty(
		typeof property === "string" ? first(property) : property,
		filter ? [filter, position] : [position],
	);
	return mutationCommitVerdict(
		doc,
		[
			searchInputUpdateMutation(moduleUuid, prompt, {
				...prompt,
				required: {
					when:
						slot === "required"
							? condition
							: hasProperty(first("phone"), [position]),
				},
				...(slot === "validation" && { validation: { rule: condition } }),
			}),
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
}

it.each([
	[". = '17'", eq({ kind: "choice-row-node" }, literal("17"))],
	[
		"../ward = 'N'",
		eq(
			{ kind: "restored-property", name: "ward", parentRow: true },
			literal("N"),
		),
	],
] as const)(
	"keeps %s in a Search check and refuses it in a requirement before saving",
	(path, filter) => {
		const doc = searchEmissionFixture("remote");
		expect(
			editRestoredPropertyFilter(doc, "required", "phone", filter),
		).toMatchObject({
			ok: false,
			findings: [
				{
					code: "CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_TYPE_ERROR",
					details: { checkReason: "search-required-relative-read" },
				},
			],
		});
		const edited = editRestoredPropertyFilter(
			doc,
			"validation",
			"phone",
			filter,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		const { hq } = exported(edited.nextDoc);
		const prompt = hq.modules[0].search_config.properties[0];
		const position =
			"count(instance('search-input:results')/input/field[@name = 'first_name'])";
		expect(prompt.required?.test).toContain(`/phone[${position}]`);
		expect(prompt.validations?.[0]?.test).toContain(
			`/phone[${path}][${position}]`,
		);
	},
);

it("checks periods in restored property names where HQ interpolates a Search requirement", () => {
	const doc = searchEmissionFixture("remote");
	expect(
		editRestoredPropertyFilter(doc, "required", "phone.number"),
	).toMatchObject({
		ok: false,
		findings: [
			{
				code: "CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_TYPE_ERROR",
				details: { checkReason: "search-required-property-period" },
			},
		],
	});
	const required = editRestoredPropertyFilter(doc, "required", "phone.2");
	if (!required.ok) throw new Error(JSON.stringify(required.findings));
	const check = editRestoredPropertyFilter(doc, "validation", "phone.number");
	if (!check.ok) throw new Error(JSON.stringify(check.findings));
	const safe = exported(required.nextDoc).hq.modules[0].search_config;
	const dotted = exported(check.nextDoc).hq.modules[0].search_config;
	expect(safe.properties[0].required?.test).toContain("/phone.2[count(");
	expect(dotted.properties[0].validations?.[0]?.test).toContain(
		"/phone.number[count(",
	);
});

it.each([
	["required", "Აprobe", undefined, "/Აprobe[count("],
	["validation", "Აprobe", undefined, "/Აprobe[count("],
	[
		"validation",
		"phone",
		eq(
			{ kind: "restored-property", name: "Აprobe", parentRow: true },
			literal("N"),
		),
		"/phone[../Აprobe = 'N']",
	],
] as const)(
	"checks the %s Search filter on %s against the app’s platforms",
	(slot, property, filter, path) => {
		const doc = searchEmissionFixture("remote");
		expect(
			editRestoredPropertyFilter(doc, slot, property, filter),
		).toMatchObject({
			ok: false,
			findings: [
				{
					code:
						slot === "required"
							? "CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_TYPE_ERROR"
							: "CASE_LIST_SEARCH_INPUT_VALIDATION_RULE_TYPE_ERROR",
					details: { checkCode: "operation-context-value" },
				},
			],
		});
		const web = editDoc(doc, (draft) => {
			draft.appSettings = { ...draft.appSettings, runsOnlyOn: "web-apps" };
		});
		const edited = editRestoredPropertyFilter(web, slot, property, filter);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		const { hq } = exported(edited.nextDoc);
		const prompt = hq.modules[0].search_config.properties[0];
		expect(
			slot === "required"
				? prompt.required?.test
				: prompt.validations?.[0]?.test,
		).toContain(path);
	},
);

function restoredById(
	name: string,
	parentRow?: true,
): Extract<Expression, { kind: "project" }> {
	return {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [eq({ kind: "prop", property: "case_id" }, literal("abc"))],
		},
		value: { kind: "restored-property", name, ...(parentRow && { parentRow }) },
	};
}

it.each([
	[
		"required",
		"phone.number",
		undefined,
		{ checkReason: "search-required-property-period" },
	],
	["required", "Აprobe", undefined, { checkCode: "operation-context-value" }],
	["validation", "Აprobe", undefined, { checkCode: "operation-context-value" }],
	["required", "phone", true, { checkCode: "row-scope" }],
	["validation", "phone", true, { checkCode: "row-scope" }],
] as const)(
	"refuses an invalid restored property by exact case ID in a %s Search rule (%s, parent %s)",
	(slot, name, parentRow, details) => {
		const code =
			slot === "required"
				? "CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_TYPE_ERROR"
				: "CASE_LIST_SEARCH_INPUT_VALIDATION_RULE_TYPE_ERROR";
		const doc = searchEmissionFixture("remote");
		const projection = restoredById(name, parentRow);
		expect(editRestoredPropertyFilter(doc, slot, projection)).toMatchObject({
			ok: false,
			findings: [{ code, details }],
		});
	},
);

it.each(["required", "validation"] as const)(
	"exports a restored property by exact case ID in a %s Search rule",
	(slot) => {
		const doc = searchEmissionFixture("remote");
		const name = slot === "required" ? "phone.2" : "phone.number";
		const edited = editRestoredPropertyFilter(doc, slot, restoredById(name));
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		const { hq } = exported(edited.nextDoc);
		const prompt = hq.modules[0].search_config.properties[0];
		expect(
			slot === "required"
				? prompt.required?.test
				: prompt.validations?.[0]?.test,
		).toContain(`/case[@case_id = 'abc']/${name}[count(`);
	},
);

it.each(["inline", "remote"] as const)(
	"keeps %s Search answers on their supplied instance in both exports",
	(scenario) => {
		const fixture = searchEmissionFixture(scenario);
		const prompt =
			fixture.modules[fixture.moduleOrder[0]].caseListConfig?.searchInputs[0];
		if (prompt === undefined) throw new Error("Fixture has a case list");
		if (
			prompt.kind === "hidden" ||
			prompt.kind === "address" ||
			prompt.type === "date-range"
		)
			throw new Error("Fixture has a visible text prompt");
		const answer = input(prompt.uuid);
		const doc = editDoc(fixture, (doc) => {
			const module = doc.modules[doc.moduleOrder[0]];
			const config = module.caseListConfig;
			if (config === undefined) throw new Error("Fixture has a case list");
			config.filter = whenInput(
				answer,
				eq(prop("patient", "first_name"), answer),
			);
			config.searchInputs[0] = {
				...prompt,
				required: { when: isBlank(answer) },
				validation: { rule: eq(answer, literal("Ada")), message: "Choose Ada" },
			};
			module.caseSearchConfig = {
				...module.caseSearchConfig,
				excludedOwnerIds: term(answer),
			};
		});
		const { hq, suite } = exported(doc);
		const search =
			scenario === "inline"
				? entry(suite, "m0-f0")
				: onlyXml(xmlChildren(suite, "remote-request"));
		const query = one(one(search, "session"), "query");
		const localPrompt = one(query, "prompt");
		const uploaded = hq.modules[0].search_config;
		const uploadedPrompt = uploaded.properties[0];
		const localData = (key: string) =>
			onlyXml(
				xmlChildren(query, "data").filter(
					(node) => node.attributes.key === key,
				),
			).attributes.ref;
		const inputInstance = `search-input:${scenario === "inline" ? "results:inline" : "results"}`;
		for (const [local, remote] of [
			[localData("_xpath_query"), uploaded.default_properties[0].defaultValue],
			[
				localData("commcare_blacklisted_owner_ids"),
				uploaded.blacklisted_owner_ids_expression,
			],
			[
				one(localPrompt, "required").attributes.test,
				uploadedPrompt.required?.test,
			],
			[
				one(localPrompt, "validation").attributes.test,
				uploadedPrompt.validations?.[0]?.test,
			],
		] as const) {
			expect(remote).toBe(local);
			expect(collectOracleInstanceRefs(local)).toEqual(
				new Set([inputInstance]),
			);
		}
		expect(
			xmlChildren(search, "instance")
				.filter((node) => node.attributes.id.startsWith("search-input:"))
				.map((node) => node.attributes),
		).toEqual([
			{
				id: inputInstance,
				src: `jr://instance/search-input/${query.attributes["storage-instance"]}`,
			},
		]);
	},
);

it("writes both search labels under every wire code, blank where nothing is authored", () => {
	const bilingual = (doc: BlueprintDoc): BlueprintDoc =>
		editDoc(doc, (doc) => {
			doc.localization = {
				...doc.localization,
				sourceLanguage: "eng",
				defaultLanguage: "spa",
				languageOrder: ["spa", "eng"],
				wireCodes: { spa: "es", eng: "en" },
				translations: { spa: {} },
			};
		});
	const labels = (doc: BlueprintDoc) => {
		const { title_label, description } = exported(bilingual(doc)).hq.modules[0]
			.search_config;
		return { title_label, description };
	};

	// A list that offers no Search: nothing is authored.
	const unsearched = editDoc(searchEmissionFixture("inline"), (doc) => {
		const menu = doc.modules[doc.moduleOrder[0]];
		if (menu.caseListConfig === undefined)
			throw new Error("Fixture has a case list");
		menu.caseListConfig.searchInputs = [];
		menu.caseSearchConfig = undefined;
	});
	expect(labels(unsearched)).toEqual({
		title_label: { es: "", en: "" },
		description: { es: "", en: "" },
	});

	// Search with no subtitle: the title holds its text, the description is blank.
	const plain = labels(searchEmissionFixture("remote"));
	expect(Object.keys(plain.title_label)).toEqual(["es", "en"]);
	for (const text of Object.values(plain.title_label))
		expect(text).not.toBe("");
	expect(plain.description).toEqual({ es: "", en: "" });

	// Search with a subtitle: the description holds it under each wire code.
	const subtitled = editDoc(searchEmissionFixture("remote"), (doc) => {
		doc.modules[doc.moduleOrder[0]].caseSearchConfig = {
			searchScreenSubtitle: "Look up a patient",
		};
	});
	expect(labels(subtitled).description).toEqual({
		es: "Look up a patient",
		en: "Look up a patient",
	});
});

// A search first over a list that selects several cases auto-launches on
// HQ's multi-select expression, byte for byte as
// `tests/test_suite_multi_select_case_list.py::test_multi_select_case_list_auto_launch`
// pins it: a multi-select screen reads the chosen cases as the
// `next_input` instance and sets no `$next_input` variable, so the
// single-select expression would read an unbound variable there. The
// instance is the screen's own, so the detail declares none.
it("auto-launches a multi-select search first on HQ's multi-select expression", () => {
	const { suite, hq } = exported(searchEmissionFixture("remote-multiple"));
	expect(hq.modules[0].case_details.short.multi_select).toBe(true);
	expect(hq.modules[0].search_config.auto_launch).toBe(true);
	const caseShort = onlyXml(
		xmlChildren(suite, "detail").filter(
			(node) => node.attributes.id === "m0_case_short",
		),
	);
	expect(one(caseShort, "action").attributes.auto_launch).toBe(
		"count(instance('next_input')/results/value) = 0 or count(instance('next_input')/results/value[count(instance('casedb')/casedb/case[@case_id = current()/.]) = 0]) > 0",
	);
	for (const node of xmlChildren(suite, "entry"))
		expect(
			xmlChildren(node, "instance").map((decl) => decl.attributes.id),
		).not.toContain("next_input");
});

// A search first whose forms read their own case is the remote request with
// HQ's single-select auto-launch on the case list's Search action
// (`suite_xml/sections/details.py::DetailContributor._get_auto_launch_expression`,
// `AUTO_LAUNCH_EXPRESSIONS["single-select"]`): nothing runs before Search,
// and no entry holds the inline query or its results instance.
it.each(["remote", "remote-defaults"] as const)(
	"opens %s on its Search screen without the inline shape",
	(scenario) => {
		const { suite, hq } = exported(searchEmissionFixture(scenario));
		expect(hq.modules[0].search_config).toMatchObject({
			auto_launch: true,
			default_search: false,
			inline_search: false,
		});
		const query = one(
			one(onlyXml(xmlChildren(suite, "remote-request")), "session"),
			"query",
		);
		expect(query.attributes.default_search).toBe("false");
		const caseShort = onlyXml(
			xmlChildren(suite, "detail").filter(
				(node) => node.attributes.id === "m0_case_short",
			),
		);
		expect(one(caseShort, "action").attributes.auto_launch).toBe(
			"$next_input = '' or count(instance('casedb')/casedb/case[@case_id = $next_input]) = 0",
		);
		for (const node of xmlChildren(suite, "entry")) {
			const session = xmlChildren(node, "session");
			for (const held of session)
				expect(xmlChildren(held, "query")).toEqual([]);
			expect(
				xmlChildren(node, "instance").map((decl) => decl.attributes.id),
			).not.toContain("results:inline");
		}
	},
);

it("writes a search with no title blank in every language on both paths", () => {
	const titled = searchEmissionFixture(searchEmissionScenarios[0]);
	const moduleUuid = titled.moduleOrder[0];
	if (moduleUuid === undefined) throw new Error("Expected a module.");
	const doc = produce(titled, (draft) => {
		const module = draft.modules[moduleUuid];
		if (module === undefined) throw new Error("Expected the module.");
		module.caseSearchConfig = {
			...(module.caseSearchConfig ?? {}),
			searchScreenTitle: NO_SEARCH_SCREEN_TITLE,
		};
	});
	const { hq, zip, suite } = exported(doc);
	expect(validateHqJson(hq)).toEqual([]);
	const config = hq.modules[0].search_config;
	expect(Object.values(config.title_label)).not.toHaveLength(0);
	expect(Object.values(config.title_label).every((text) => text === "")).toBe(
		true,
	);
	// A language without an override reads the default title's blank value.
	const remote = xmlChildren(suite, "remote-request");
	const queryHost =
		remote.length > 0
			? one(onlyXml(remote), "session")
			: one(entry(suite, "m0-f0"), "session");
	expect(
		one(one(one(one(queryHost, "query"), "title"), "text"), "locale")
			.attributes,
	).toEqual({ id: "case_search.m0.inputs" });
	const tables = zip
		.getEntries()
		.filter((file) => file.entryName.endsWith("app_strings.txt"));
	expect(tables).not.toHaveLength(0);
	const title = (file: string) =>
		zip
			.readAsText(file)
			.split("\n")
			.find((line) => line.startsWith("case_search.m0.inputs="));
	const defaultTitle = title("default/app_strings.txt");
	expect(defaultTitle).toBe("case_search.m0.inputs=\u00a0");
	for (const table of tables)
		expect(title(table.entryName) ?? defaultTitle, table.entryName).toBe(
			defaultTitle,
		);
});

// HQ's build sends a menu's default filters in order, then
// `blacklisted_owner_ids_expression`, then `custom_sort_properties` joined into
// one `commcare_sort` (`remote_requests.py::_remote_request_query_datums`). The
// local archive sends the same keys and values in the same order, and the
// search's own owner exclusion replaces the shared rule there while the list
// keeps the shared rule's clause.
it("sends a search's orders and its own owner exclusion where HQ's build does, in both exports", () => {
	const doc = editDoc(searchEmissionFixture("remote"), (doc) => {
		const module = doc.modules[doc.moduleOrder[0]];
		const config = module.caseListConfig;
		if (config === undefined || module.caseSearchConfig === undefined)
			throw new Error("Fixture has a searched case list");
		module.caseSearchConfig = {
			...module.caseSearchConfig,
			excludedOwnerIds: term(literal("assigned-elsewhere")),
			requestOrder: [
				{ property: "case_name", comparison: "text", direction: "ascending" },
				{ property: "status", comparison: "text", direction: "descending" },
			],
		};
		config.searchFilters = [
			{
				uuid: testUuid("order-filter"),
				kind: "order",
				order: [
					{
						property: "date_opened",
						comparison: "date",
						direction: "descending",
					},
				],
			},
			{
				uuid: testUuid("search-owners"),
				target: { kind: "excluded-owners", placement: "search-setting" },
				value: term(literal("retired-team standby-team")),
			},
		];
	});
	const { hq, suite } = exported(doc);
	const query = one(
		one(onlyXml(xmlChildren(suite, "remote-request")), "session"),
		"query",
	);
	const data = xmlChildren(query, "data").map((node) => [
		node.attributes.key,
		node.attributes.ref,
	]);
	const keys = data.map(([key]) => key);
	expect(
		keys.filter((key) => key === "commcare_blacklisted_owner_ids"),
	).toHaveLength(1);
	expect(keys.indexOf("commcare_sort")).toBeLessThan(
		keys.indexOf("commcare_blacklisted_owner_ids"),
	);
	expect(keys.lastIndexOf("commcare_sort")).toBeGreaterThan(
		keys.indexOf("commcare_blacklisted_owner_ids"),
	);
	expect(data.filter(([key]) => key === "commcare_sort")).toEqual([
		["commcare_sort", "'-date_opened:date'"],
		["commcare_sort", "'+case_name:exact,-@status:exact'"],
	]);
	expect(
		data.find(([key]) => key === "commcare_blacklisted_owner_ids")?.[1],
	).toBe("'retired-team standby-team'");
	const uploaded = hq.modules[0].search_config;
	expect(uploaded.blacklisted_owner_ids_expression).toBe(
		"'retired-team standby-team'",
	);
	expect(uploaded.custom_sort_properties).toEqual([
		{
			doc_type: "CaseSearchCustomSortProperty",
			property_name: "case_name",
			sort_type: "exact",
			direction: "ascending",
		},
		{
			doc_type: "CaseSearchCustomSortProperty",
			property_name: "@status",
			sort_type: "exact",
			direction: "descending",
		},
	]);
	expect(
		uploaded.default_properties.filter(
			(row: { property: string }) => row.property === "commcare_sort",
		),
	).toEqual([
		expect.objectContaining({
			property: "commcare_sort",
			defaultValue: "'-date_opened:date'",
		}),
	]);
	// The assigned list keeps the shared rule's own clause.
	expect(hq.modules[0].case_details.short.filter).toContain(
		"assigned-elsewhere",
	);
});
