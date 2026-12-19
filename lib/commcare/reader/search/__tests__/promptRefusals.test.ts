/**
 * Contract: a Search field CommCare HQ holds that Nova cannot hold is one finding, its own, at the
 * search, for each cause it holds, and nothing else the search holds is a finding for it: the
 * prompt's other keys are read, or stand under that finding, and the field stays in the
 * provisional document, so the other fields' tests that read it bind (`prompts.ts::readPrompt`).
 *
 * The failure it catches: a refusal that drops the whole prompt, so the close names each of its
 * other keys `unrecognized` beside the true finding, and a sibling's required test that reads the
 * field is refused under `case-search/required-or-validation-test-outside-what-nova-types` for a
 * field the reading left out. Each case reads Nova's own export of three Search fields, the second
 * of which is required where the first is blank, with one prompt edited as CommCare HQ stores it,
 * and holds the reading's whole account.
 */
import { DOMParser } from "@xmldom/xmldom";
import AdmZip from "adm-zip";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { localizationWireFixture } from "@/lib/commcare/__tests__/localizationWireFixture";
import {
	promptLookupContext,
	promptLookupNaming,
	searchPromptFixture,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import {
	projectSpaceCompatibilityProbePlan,
	requiredProjectSpaceCapabilities,
} from "@/lib/commcare/projectSpaceCompatibility";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import { searchInputUpdateMutation } from "@/lib/doc/searchInputMutations";
import type { BlueprintDoc } from "@/lib/domain";
import { eq, input, literal, matchAll } from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import {
	isSelectSearchInput,
	isVisibleSearchInput,
	plainColumn,
	searchAddressReceiverSchema,
} from "@/lib/domain/modules";
import { unavailableUses } from "@/lib/domain/platformUses";
import { readPreviewScreen } from "@/lib/preview/engine/dataRefusal";
import { resolveSearchInputChoices } from "@/lib/preview/engine/searchExpressionEvaluation";
import { lookupWireNaming } from "../../../lookup/naming";
import { searchAddressReceiverCompatibility } from "../../../validator/rules/case-list/searchAddressReceiverCompatibility";
import { runValidation } from "../../../validator/runner";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { patients, uuid } from "../../caseList/__tests__/fixtures";
import { nameGrammarEntry } from "../../expressions/findings";
import { clauses } from "../../expressions/folds";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "../../index";
import { readFormSyntax } from "../../syntaxRead";
import type { ReaderInput } from "../../types";
import { withoutGrouping } from "../settings";

type ReaderInputOf = ReaderInput;

const PROMPTS = localizationWireFixture("prompts");
const S = "case-search/";

type JsonObject = Record<string, unknown>;

/** The prompts of the export's one search, as HQ stores them. */
function promptsOf(body: JsonObject): JsonObject[] {
	const modules = body.modules as JsonObject[];
	const config = modules[0]?.search_config as JsonObject;
	return config.properties as JsonObject[];
}

/** The first prompt, `case_name`, which the second prompt's required test reads, renamed in both. */
function renameFirst(body: JsonObject, name: string): void {
	const [first, second] = promptsOf(body);
	if (first === undefined || second === undefined)
		throw new Error("The prompts fixture holds three Search fields.");
	first.name = name;
	const required = second.required as JsonObject;
	const test = required.test as string;
	const read = "[@name = 'case_name']";
	expect(test).toContain(read);
	required.test = test.split(read).join(`[@name = '${name}']`);
}

const itemset = (instance: string, nodeset: string, label = "name") => ({
	instance_id: instance,
	nodeset,
	label,
	value: "code",
	sort: "code",
});

const TABLE = itemset("item-list:t", "instance('item-list:t')/t_list/t");

interface Case {
	readonly title: string;
	readonly edit: (body: JsonObject) => void;
	/** Each finding as `[code, place kind, detail.name]`, in the account's order. */
	readonly findings: readonly (readonly [string, string, string])[];
}

const first = (body: JsonObject) => promptsOf(body)[0] as JsonObject;
const third = (body: JsonObject) => promptsOf(body)[2] as JsonObject;

function sharedAddress(body: JsonObject) {
	const prompts = promptsOf(body);
	prompts[0].receiver_expression = "home-region";
	prompts[1].receiver_expression = "home-region";
	prompts.unshift({
		name: "home",
		doc_type: "CaseSearchProperty",
		label: { en: "Find an address" },
		appearance: "address",
		exclude: true,
	});
}

it.each([
	{
		webAppsOn: true,
		receive: "home",
		entry: "address-receiver-matching-a-picker-without-a-component",
		standing: "fix-in-hq",
	},
	{
		webAppsOn: false,
		receive: "home",
		entry: "address-receiver-matching-a-picker-without-a-component",
		standing: "fix-in-hq",
	},
	{
		webAppsOn: true,
		receive: "home-constructor-extra",
		entry: "address-receiver-uses-a-reserved-component-name",
		standing: "fix-in-hq",
	},
])(
	"accounts for $receive at its source with Web Apps enabled = $webAppsOn",
	async ({ webAppsOn, receive, entry, standing }) => {
		const body = exportedBody(PROMPTS);
		body.cloudcare_enabled = webAppsOn;
		sharedAddress(body);
		promptsOf(body)[1].receiver_expression = receive;
		const outcome = readHqApp(await inputFor(body), { claims: "full" });
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "account")
			throw new Error("Expected a receiver finding.");
		const code = `${S}${entry}`;
		expect(outcome.findings).toMatchObject([
			{ code, standing, detail: { name: "case_name" } },
		]);
		expect(
			[...outcome.claims.records()].filter(
				(record) =>
					record.entry === code &&
					record.key === "schema:CaseSearchProperty.receiver_expression",
			),
		).toEqual([
			{
				artifact: "app.json",
				where: "/modules/0/search_config/properties/1/receiver_expression",
				key: "schema:CaseSearchProperty.receiver_expression",
				entry: code,
				standing,
			},
		]);
	},
);

it("retains pure nested text calls in saved Search defaults and prompt checks", async () => {
	const value =
		"substring-before(substring-after('Walk North-Clinic', 'Walk '), '-')";
	const outcome = readHqApp(
		await inputFor(
			exportedBody(PROMPTS, {
				modules(modules) {
					const search = modules[0] as JsonObject;
					const config = search.search_config as JsonObject;
					const [prompt] = config.properties as JsonObject[];
					prompt.default_value = value;
					prompt.required = { test: `${value} = 'North'` };
					return modules;
				},
			}),
			{ recordDialect: recordDialectRoundTrip },
		),
	);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	const module = outcome.draft.doc.modules[outcome.draft.doc.moduleOrder[0]];
	expect(module.caseListConfig?.searchInputs[0]).toMatchObject({
		default: { kind: "call", fn: "substring-before" },
		required: { when: { kind: "eq" } },
	});
});

it("preserves unreachable address fallback tokens after guaranteed coordinates", async () => {
	const selector = "home-geopoint||constructor";
	const { doc } = await documentOf((body) => {
		sharedAddress(body);
		promptsOf(body)[1].receiver_expression = selector;
	});
	expect(
		doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[1],
	).toMatchObject({
		addressReceiver: { kind: "address", parts: ["geopoint", "constructor"] },
	});
	expect(promptsOf(exportedBody(doc))[1].receiver_expression).toBe(selector);
});

it("keeps a raw publisher collision outside unmatched-topic admission", async () => {
	const body = exportedBody(PROMPTS);
	sharedAddress(body);
	promptsOf(body)[0].name = "home||city";
	promptsOf(body)[1].receiver_expression = "home||city";
	const outcome = readHqApp(await inputFor(body), { claims: "full" });
	if (outcome.kind !== "account")
		throw new Error(
			"Expected the saved publisher and receiver to need review.",
		);
	expect(outcome.defects).toEqual([]);
	const receiverEntry = `${S}receiver-expression`;
	expect(outcome.findings).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ code: receiverEntry, standing: "not-yet" }),
		]),
	);
	expect(
		[...outcome.claims.records()].filter(
			(record) =>
				record.where ===
				"/modules/0/search_config/properties/1/receiver_expression",
		),
	).toEqual([
		expect.objectContaining({ entry: receiverEntry, standing: "not-yet" }),
	]);
});

it.each(["home-region", "other-region"])(
	"preserves the hidden excluded text receiver %s through the HQ writer",
	async (selector) => {
		const { doc } = await documentOf((body) => {
			sharedAddress(body);
			const prompt = promptsOf(body)[1];
			delete prompt.required;
			delete prompt.validations;
			Object.assign(prompt, {
				receiver_expression: selector,
				hidden: true,
				exclude: true,
				allow_blank_value: true,
				default_value: "'Opening value'",
			});
		});
		const [picker, receiver] =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
		expect(receiver).toMatchObject({
			kind: "hidden",
			allowBlank: true,
			addressReceiver: selector.startsWith("home")
				? { kind: "address", source: picker.uuid, parts: ["region"] }
				: { kind: "unsubscribed", topic: "other", fields: "region" },
		});
		expect(promptsOf(exportedBody(doc))[1]).toMatchObject({
			receiver_expression: selector,
			hidden: true,
			exclude: true,
			allow_blank_value: true,
			default_value: "'Opening value'",
		});
	},
);

it.each([
	["home-city name", { kind: "address-clear", component: "city name" }],
	["home-", { kind: "address-clear", component: "" }],
	[
		"home-école||region-field group",
		{ kind: "address", parts: ["école", "region"], suffix: "field group" },
	],
	["home-region-", { kind: "address", parts: ["region"], suffix: "" }],
] as const)(
	"keeps the component spelling and recipient group in %s",
	async (selector, expected) => {
		const { doc } = await documentOf((body) => {
			sharedAddress(body);
			promptsOf(body)[1].receiver_expression = selector;
		});
		const [picker, receiver] =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
		expect(receiver).toMatchObject({
			addressReceiver: { ...expected, source: picker.uuid },
		});
		expect(promptsOf(exportedBody(doc))[1].receiver_expression).toBe(selector);
	},
);

it("keeps a namespaced address event list through a Nova picker rename", async () => {
	const selector = " home.area  office absent -region||city-saved-group";
	const { doc } = await documentOf((body) => {
		sharedAddress(body);
		const fields = promptsOf(body);
		fields.splice(1, 0, {
			...fields[0],
			name: "office",
			label: { en: "Office" },
		});
		fields[2].receiver_expression = selector;
	});
	const moduleUuid = doc.moduleOrder[0];
	const [home, office, village] =
		doc.modules[moduleUuid].caseListConfig?.searchInputs ?? [];
	if (office?.kind !== "address")
		throw new Error("Expected the original address picker");
	expect(village.addressReceiver).toEqual({
		kind: "address-events",
		subscriptions: [
			{
				before: " ",
				event: { kind: "picker", source: home.uuid, namespace: ".area" },
			},
			{ before: "  ", event: { kind: "picker", source: office.uuid } },
			{ before: " ", event: { kind: "inactive", name: "absent" } },
		],
		trailingSpace: " ",
		parts: ["region", "city"],
		suffix: "saved-group",
	});
	expect(promptsOf(exportedBody(doc))[2].receiver_expression).toBe(selector);
	const changed = appliedBatch(doc, [
		{
			kind: "updateSearchInput",
			moduleUuid,
			uuid: office.uuid,
			searchInput: { ...office, name: "office_address" },
		},
	]).doc;
	expect(runValidation(changed, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	expect(promptsOf(exportedBody(changed))[2].receiver_expression).toBe(
		selector.replace("office", "office_address"),
	);
});

it.each([
	"unpublished nobody",
	"unpublished.department",
	"   ",
	"unpublished.department nobody-constructor",
	'unpublished nobody-region"x',
	"records:lookup-region",
	"instance('casedb')/casedb/case/@case_id",
])(
	"keeps an exact dormant subscription %j through the HQ writer",
	async (selector) => {
		const { doc } = await documentOf((body) => {
			sharedAddress(body);
			promptsOf(body)[1].receiver_expression = selector;
		});
		const [picker, receiver] =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
		expect(receiver).toMatchObject({
			addressReceiver: { kind: "dormant-subscription", selector },
		});
		expect(promptsOf(exportedBody(doc))[1].receiver_expression).toBe(selector);
		if (!selector.startsWith("unpublished")) return;
		if (picker.kind !== "address")
			throw new Error("Expected an address picker.");
		const renamed = appliedBatch(doc, [
			{
				kind: "updateSearchInput",
				moduleUuid: doc.moduleOrder[0],
				uuid: picker.uuid,
				searchInput: { ...picker, name: "unpublished" },
			},
		]).doc;
		expect(runValidation(renamed, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message: expect.stringContaining("clear the link"),
				}),
			]),
		);
	},
);

it.each([
	["mouseenter", "mouseover"],
	["mouseleave", "mouseout"],
	["pointerenter", "pointerover"],
	["pointerleave", "pointerout"],
])(
	"keeps both picker identities reachable on %s and %s when one picker changes name",
	async (alias, direct) => {
		const selector = `${alias}.group-region`;
		const { doc } = await documentOf((body) => {
			sharedAddress(body);
			const fields = promptsOf(body);
			fields[0].name = direct;
			fields.splice(1, 0, {
				...fields[0],
				name: alias,
				label: { en: "Other address" },
			});
			fields[2].receiver_expression = selector;
			fields[3].receiver_expression = `${direct}-region`;
		});
		const moduleUuid = doc.moduleOrder[0];
		const [picker, other, receiver] =
			doc.modules[moduleUuid].caseListConfig?.searchInputs ?? [];
		if (picker.kind !== "address")
			throw new Error("Expected an alias publisher.");
		expect(receiver).toMatchObject({
			addressReceiver: {
				kind: "address-events",
				subscriptions: [
					{
						event: {
							kind: "picker",
							source: picker.uuid,
							otherSources: [other.uuid],
							eventName: alias,
						},
					},
				],
			},
		});
		expect(promptsOf(exportedBody(doc))[2].receiver_expression).toBe(selector);
		const renamed = appliedBatch(doc, [
			{
				kind: "updateSearchInput",
				moduleUuid,
				uuid: picker.uuid,
				searchInput: { ...picker, name: "clinic_address" },
			},
		]).doc;
		expect(runValidation(renamed, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(promptsOf(exportedBody(renamed))[2].receiver_expression).toBe(
			`clinic_address.group ${alias}.group-region`,
		);
	},
);
it.each(["home||city", "home||city||region", "absent", "a||b||c||d||e"])(
	"keeps the unmatched topic %s beside a live address subscription",
	async (topic) => {
		const { doc } = await documentOf((body) => {
			sharedAddress(body);
			promptsOf(body)[1].receiver_expression = topic;
		});
		const [picker, unmatched, live] =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
		expect(unmatched).toMatchObject({
			addressReceiver: { kind: "unsubscribed-topic", topic },
		});
		expect(live).toMatchObject({
			addressReceiver: {
				kind: "address",
				source: picker.uuid,
				parts: ["region"],
			},
		});
		expect(
			promptsOf(exportedBody(doc))
				.slice(1, 3)
				.map((field) => field.receiver_expression),
		).toEqual([topic, "home-region"]);

		const runtimeTarget = {
			server: "production",
			domain: "clinic",
			appId: "app",
		} as const;
		const expanded = expandDoc(doc, { runtimeTarget });
		const archive = new AdmZip(
			compileCcz(expanded, doc.appName, doc, { runtimeTarget }),
		);
		expect(archive.readAsText("suite.xml")).toContain(`receive="${topic}"`);
		expect(archive.readAsText("suite.xml")).toContain('receive="home-region"');
	},
);

it.each([
	"home-city",
	"home||city ",
	"home.foo||city",
	"instance('casedb')/casedb/case",
])("does not allow %s as a saved unmatched topic", (topic) => {
	expect(
		searchAddressReceiverSchema.safeParse({ kind: "unsubscribed-topic", topic })
			.success,
	).toBe(false);
});

function addStoredAddressDefault(
	body: JsonObject,
	defaultValue = "'Old address'",
) {
	const config = (body.modules as JsonObject[])[0].search_config as JsonObject;
	config.auto_launch = true;
	promptsOf(body).push({
		doc_type: "CaseSearchProperty",
		name: "village",
		label: { en: "Village" },
		appearance: "address",
		default_value: defaultValue,
	});
	return config;
}

it.each([
	{ wire: "'Old address'", saved: "Old address" },
	{ wire: "concat('Old ', 'address')", saved: ["Old ", "address"] },
	{
		wire: "concat('Old ', instance('commcaresession')/session/context/username)",
		saved: { prefix: "Old ", worker: "username" },
	},
	{
		wire: "concat('Old ', instance('commcaresession')/session/context/userid)",
		saved: { prefix: "Old ", worker: "userid" },
	},
	{
		wire: "concat('Old ', instance('commcaresession')/session/context/deviceid)",
		saved: { prefix: "Old ", worker: "deviceid" },
	},
	{
		wire: "concat('Old ', instance('commcaresession')/session/context/appversion)",
		saved: { prefix: "Old ", worker: "appversion" },
	},
	{
		wire: "concat('Old ', instance('commcaresession')/session/context/drift)",
		saved: { prefix: "Old ", worker: "drift" },
	},
])(
	"keeps the saved address $wire through a label edit, both exports and normal HQ readback",
	async ({ wire, saved }) => {
		const { doc } = await documentOf((body) =>
			addStoredAddressDefault(body, wire),
		);
		const moduleUuid = doc.moduleOrder[0];
		const picker = doc.modules[moduleUuid].caseListConfig?.searchInputs.at(-1);
		if (picker?.kind !== "address")
			throw new Error("Expected a stored address picker.");
		expect(picker.savedDefault).toEqual(saved);
		const { savedDefault, ...visible } = picker;
		const edited = appliedBatch(doc, [
			searchInputUpdateMutation(moduleUuid, picker, {
				...visible,
				label: "Town",
			}),
		]).doc;
		const body = exportedBody(edited);
		expect(promptsOf(body).at(-1)).toMatchObject({
			appearance: "address",
			label: { en: "Town" },
			default_value: wire,
		});
		const runtimeTarget = {
			server: "production",
			domain: "clinic",
			appId: "app",
		} as const;
		const archive = new AdmZip(
			compileCcz(expandDoc(edited, { runtimeTarget }), edited.appName, edited, {
				runtimeTarget,
			}),
		);
		const suite = new DOMParser().parseFromString(
			archive.readAsText("suite.xml"),
			"application/xml",
		);
		const village = Array.from(suite.getElementsByTagName("prompt")).find(
			(prompt) => prompt.getAttribute("key") === "village",
		);
		expect(village?.getAttribute("input")).toBe("address");
		expect(village?.getAttribute("default")).toBe(wire);
		const readback = readHqApp(await inputFor(body));
		expect(readback.kind).toBe("read");
		if (readback.kind !== "read")
			throw new Error("Expected readback of the stored address.");
		expect(
			readback.draft.doc.modules[
				readback.draft.doc.moduleOrder[0]
			].caseListConfig?.searchInputs.at(-1),
		).toMatchObject({ kind: "address", label: "Town", savedDefault });
		const cleared = produce(edited, (draft) => {
			const current =
				draft.modules[moduleUuid].caseListConfig?.searchInputs.at(-1);
			if (current?.kind === "address") delete current.savedDefault;
		});
		expect(
			appliedBatch(edited, diffDocsToMutations(edited, cleared)).doc,
		).toEqual(cleared);
	},
);

it.each([
	[
		"concat('Older ', 'street ', 'address')",
		"concat('Older ', 'street ', 'address')",
	],
	["concat('Old ','address')", "concat('Old ', 'address')"],
	[
		"concat('Old ', instance('commcaresession')/session/context/applanguage)",
		"concat('Old ', if(count(instance('commcaresession')/session/context/applanguage) > 0, instance('commcaresession')/session/context/applanguage, ''))",
	],
])(
	"reads a calculated address default through its Search expression slot (%s)",
	async (wire, published) => {
		const { doc } = await documentOf((body) =>
			addStoredAddressDefault(body, wire),
		);
		expect(promptsOf(exportedBody(doc)).at(-1)?.default_value).toBe(published);
	},
);

it("reopens the authored address calculation and detects a later edit to the same HQ field", async () => {
	const { doc } = await documentOf(addStoredAddressDefault);
	const module = doc.moduleOrder[0];
	const address = doc.modules[module].caseListConfig?.searchInputs.at(-1);
	if (address?.kind !== "address")
		throw new Error("Expected an address picker");
	const { savedDefault: _saved, ...picker } = address;
	const edited = appliedBatch(doc, [
		searchInputUpdateMutation(module, address, {
			...picker,
			default: { kind: "term", term: literal("New address") },
		}),
	]).doc;
	const hints = {
		resolver: matchingResolver(
			edited.appId,
			externalIdentityMap(edited, DERIVED_WIRE_IDENTITY),
		),
		held: heldAppOf(edited),
	};
	const exported = exportedBody(edited);
	for (const value of ["New address", "Next address"]) {
		const wire = promptsOf(exported).at(-1);
		if (!wire) throw new Error("Expected the published picker");
		wire.default_value = `'${value}'`;
		const reopened = readHqApp(await inputFor(exported, hints));
		if (reopened.kind !== "read")
			throw new Error("Expected the HQ editor save to reopen");
		const current =
			reopened.draft.doc.modules[module].caseListConfig?.searchInputs.at(-1);
		expect(current).toMatchObject(
			value === "New address"
				? {
						uuid: address.uuid,
						default: { kind: "term", term: literal(value) },
					}
				: { uuid: address.uuid, savedDefault: value },
		);
	}
});

it("preserves a Search condition that reads the picker’s manager value", async () => {
	const { doc } = await documentOf((body) => {
		addStoredAddressDefault(body);
		const condition = promptsOf(body)[1].required as JsonObject;
		const test = condition.test as string;
		expect(test).toContain("'case_name'");
		condition.test = test.replace("'case_name'", "'village'");
	});
	expect(
		(promptsOf(exportedBody(doc))[1].required as JsonObject).test,
	).toContain("'village'");
});

it.each([
	[false, "instance('casedb')/casedb/case[1]/case_name", "project"],
	[true, "instance('casedb')/casedb/case[1]/case_name", "project"],
	[
		false,
		"count(instance('casedb')/casedb/case[@case_type = 'patient'][1]/case_name)",
		"count",
	],
	[
		true,
		"count(instance('casedb')/casedb/case[@case_type = 'patient'][1]/case_name)",
		"count",
	],
	[false, "count(instance('casedb')/casedb/case) + 1", "arith"],
	[false, "instance('casedb')/casedb/case[1]/case_name[1]", "filtered-nodes"],
	[
		false,
		"instance('casedb')/casedb/case[1]/case_name[. = 'Amina']",
		"filtered-nodes",
	],
	[
		false,
		"instance('casedb')/casedb/case[1]/case_name[../@case_type = 'patient']",
		"filtered-nodes",
	],
	[
		true,
		"count(instance('casedb')/casedb/case[1]/case_name[. = 'Amina'])",
		"count",
	],
])(
	"keeps a restored case expression as a Search starting answer (hidden: %s, %s)",
	async (hidden, source, kind) => {
		const { doc } = await documentOf((body) => {
			const prompt = first(body);
			prompt.hidden = hidden;
			prompt.exclude = hidden;
			prompt.default_value = source;
			delete prompt.required;
		});
		expect(
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0],
		).toMatchObject(
			hidden ? { kind: "hidden", value: { kind } } : { default: { kind } },
		);
		expect(first(exportedBody(doc))).toHaveProperty("default_value", source);
	},
);

it.each(["case", "property"])(
	"keeps the answer count on the restored %s step through record editing",
	async (step) => {
		const countAnswer =
			"count(instance('search-input:results')/input/field[@name = 'case_name'])";
		const cases = "instance('casedb')/casedb/case[@case_type = 'patient']";
		const path =
			step === "case"
				? `${cases}[${countAnswer}]`
				: `${cases}[1]/case_name[${countAnswer}]`;
		const test = `count(${path}) > 0`;
		const body = exportedBody(PROMPTS);
		const required = promptsOf(body)[1].required as JsonObject;
		required.test = test;
		const input = await inputFor(body, {
			recordDialect: recordDialectRoundTrip,
		});
		const outcome = readHqApp(input, { claims: "full" });
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		const prompts =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs;
		const position = {
			kind: "count",
			via: { term: { searchInputUuid: prompts?.[0].uuid } },
		};
		expect(prompts?.[1]).toMatchObject({
			required: {
				when: {
					kind: "gt",
					left: {
						kind: "count",
						via:
							step === "case"
								? { kind: "cases", where: [expect.anything(), position] }
								: {
										kind: "filtered-nodes",
										of: { kind: "project" },
										where: [position],
									},
					},
				},
			},
		});
		expect(promptsOf(exportedBody(doc))[1].required).toMatchObject({
			test,
			text: required.text,
		});
	},
);

it("keeps a dotted restored property in a Search check and refuses it in a requirement", async () => {
	const comparison = (name: string) =>
		`instance('casedb')/casedb/case[1]/${name} = 'Pat'`;
	const configure = (name: string) => (body: JsonObject) => {
		first(body).required = {
			test: comparison(name),
			text: { en: "Give a name." },
		};
		first(body).validations = [{ test: comparison("first.name"), text: {} }];
	};
	const { doc } = await documentOf(configure("part.1"));
	const field = doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0];
	if (!field || !isVisibleSearchInput(field) || !field.validation)
		throw new Error("The Search check is missing.");
	const { rule } = field.validation;
	expect(rule).toMatchObject({
		kind: "eq",
		left: {
			kind: "project",
			value: { kind: "restored-property", name: "first.name" },
		},
	});
	expect(first(exportedBody(doc))).toHaveProperty(
		"required.test",
		comparison("part.1"),
	);
	// A bound tree can be checked in either slot. In raw HQ text, the
	// requirement's period is already a case reference before binding.
	expect(nameGrammarEntry(rule, "search_input_required_when")).toMatchObject({
		entryId:
			"expressions-and-data/case-property-read-by-a-name-outside-nova-s-property-names",
		reason: "name:case-property",
	});
	expect(await account(configure("first.name"))).toEqual([
		[`${S}required-or-validation-test-reading-the-case`, "search", "case_name"],
	]);
});

it("requires Web Apps when an untyped Search requirement filters restored cases by Აprobe", async () => {
	const body = exportedBody(PROMPTS);
	first(body).required = {
		test: "count(instance('casedb')/casedb/case[Აprobe = 'North']) > 0",
		text: { en: "Give a name." },
	};
	const outcome = readHqApp(await inputFor(body));
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.defects).toEqual([]);
	expect(
		outcome.claims.counts["expressions-and-data/web-apps-case-property-read"],
	).toBe(1);
	const { declaration } = outcome.draft;
	expect(declaration).toMatchObject({
		kind: "choices",
		choices: [{ runsOnlyOn: "web-apps" }],
	});
});

it("reads a Search requirement that counts restored cases of a declared type", async () => {
	const source =
		"count(instance('casedb')/casedb/case[@case_type = 'patient']) > 0";
	const { doc } = await documentOf((body) => {
		first(body).required = {
			test: source,
			text: { en: "Give a name." },
			doc_type: "Assertion",
		};
	});
	expect(
		doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0],
	).toMatchObject({
		required: {
			when: {
				kind: "gt",
				left: { kind: "count", via: { kind: "cases", source: "casedb" } },
			},
		},
	});
	expect(first(exportedBody(doc))).toHaveProperty("required.test", source);
});

it.each([
	"count(instance('casedb')/casedb/case) > 0",
	"count(instance('casedb')/casedb/case[@case_type = 'patient'][case_name = 'Amina']) > 0",
])(
	"keeps a Search requirement that counts exactly its restored cases (%s)",
	async (test) => {
		const { doc } = await documentOf((body) => {
			first(body).required = {
				test,
				text: { en: "Give a name." },
				doc_type: "Assertion",
			};
		});
		expect(
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0],
		).toMatchObject({
			required: {
				when: {
					kind: "gt",
					left: { kind: "count", via: { kind: "cases", source: "casedb" } },
				},
			},
		});
		expect(first(exportedBody(doc))).toHaveProperty("required.test", test);
	},
);

it("keeps a scalar cast of restored cases in a Search requirement", async () => {
	const test =
		"boolean(instance('casedb')/casedb/case[@case_type = 'patient'])";
	const { doc } = await documentOf((body) => {
		first(body).required = {
			test,
			text: { en: "Give a name." },
			doc_type: "Assertion",
		};
	});
	expect(
		doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0],
	).toMatchObject({
		required: {
			when: {
				kind: "call",
				fn: "boolean",
				args: [{ kind: "cases", source: "casedb" }],
			},
		},
	});
	expect(first(exportedBody(doc))).toHaveProperty("required.test", test);
});

it.each([
	"instance('casedb')/casedb/case[1]/case_name = 'Amina'",
	"instance('casedb')/casedb/case[case_name != 'Skip me'][2]/case_name = 'Amina'",
	"count(instance('casedb')/casedb/case[@case_type = 'patient'][1]/case_name) = 1",
	"count(instance('casedb')/casedb/case[0]) = 0",
	"count(instance('casedb')/casedb/case[1.9][1]/case_name) = 1",
	"count(instance('casedb')/casedb/case[position() mod 2][1]/case_name) = 1",
])(
	"preserves a positional case query in a Search assertion (%s)",
	async (test) => {
		const { doc } = await documentOf((body) => {
			first(body).required = {
				test,
				text: { en: "Give a name." },
				doc_type: "Assertion",
			};
		});
		expect(first(exportedBody(doc))).toHaveProperty("required.test", test);
	},
);

it("keeps an address default when enabling automatic Search or connecting a receiver", async () => {
	const { doc } = await documentOf(addStoredAddressDefault);
	const module = doc.modules[doc.moduleOrder[0]];
	const rejected = (candidate: typeof module) =>
		searchAddressReceiverCompatibility(candidate, module.uuid).map(
			(finding) => finding.details?.reason,
		);
	expect(rejected(module)).toEqual([]);
	expect(
		rejected({ ...module, caseSearchConfig: { workflow: "skipToResults" } }),
	).toEqual([]);
	expect(
		rejected(
			produce(module, (draft) => {
				const inputs = draft.caseListConfig?.searchInputs;
				const source = inputs?.at(-1);
				const receiver = inputs?.[0];
				if (
					source?.kind !== "address" ||
					!receiver ||
					!isVisibleSearchInput(receiver)
				)
					throw new Error("Expected a visible Search receiver.");
				receiver.addressReceiver = {
					kind: "address",
					source: source.uuid,
					parts: ["city"],
				};
			}),
		),
	).toEqual([]);
	expect(
		requiredProjectSpaceCapabilities(
			produce(doc, (draft) => {
				draft.appSettings.runsOnlyOn = "android";
			}),
		),
	).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: "case-search",
				reasons: expect.arrayContaining([
					"An address field has a starting value for Search calculations.",
				]),
			}),
		]),
	);
});

it.each(["exclude", "linked", "computed", "blank", "skip", "inline", "clear"])(
	"keeps the address starting value alongside %s",
	async (different) => {
		const { doc } = await documentOf((body) => {
			const config = addStoredAddressDefault(body);
			const picker = promptsOf(body).at(-1);
			if (!picker) throw new Error("Expected an address picker.");
			if (different === "exclude") picker.exclude = true;
			if (different === "linked")
				first(body).receiver_expression = "village-city";
			if (different === "computed")
				picker.default_value =
					"concat('Old ', number(instance('commcaresession')/session/context/drift))";
			if (different === "blank") picker.default_value = "''";
			if (different === "skip") config.default_search = true;
			if (different === "inline") {
				config.inline_search = true;
				// The query and sibling conditions must reference this inline search's instance.
				Object.assign(
					config,
					JSON.parse(
						JSON.stringify(config).replaceAll(
							"search-input:results'",
							"search-input:results:inline'",
						),
					),
				);
			}
			if (different === "clear") config.search_on_clear = true;
		});
		const address = promptsOf(exportedBody(doc)).find(
			(prompt) => prompt.name === "village",
		);
		expect(address?.appearance).toBe("address");
		expect(address?.default_value).toBe(
			different === "computed"
				? "concat('Old ', number(instance('commcaresession')/session/context/drift))"
				: different === "blank"
					? "''"
					: "'Old address'",
		);
	},
);

it("keeps the findings for stale Search references when switching the source to inline Search", async () => {
	const findings = await account((body) => {
		addStoredAddressDefault(body).inline_search = true;
	});
	// The required condition binds first. The status check waits for the
	// search rows to determine which guard the request generates.
	expect(findings).toEqual([
		[
			`${S}required-or-validation-test-outside-what-nova-types`,
			"search",
			"phone",
		],
		[
			`${S}xpath-query-condition-nova-s-checker-refuses`,
			"search",
			"_xpath_query",
		],
		[
			`${S}required-or-validation-test-outside-what-nova-types`,
			"search",
			"status",
		],
	]);
});

const CASES: readonly Case[] = [
	// HQ leaves these unsearched or reads them as filters of their own
	// (`case_search/models.py::UNSEARCHABLE_KEYS`, `case_search/utils.py::_apply_filter`), and a key
	// under `indices.` as a reverse-index filter, never as the property the name spells.
	...["include_closed", "commcare_project", "case_types", "indices.parent"].map(
		(name): Case => ({
			title: `the name ${name}, which HQ never searches as a property`,
			edit: (body) => renameFirst(body, name),
			findings: [
				[
					`${S}a-prompt-that-reaches-hq-as-its-own-key-named-as-a-config-keys`,
					"search",
					name,
				],
			],
		}),
	),

	{
		// HQ reads a shown owner_id prompt as the owner filter, which refuses the blank sent
		// beside an answer (`SearchCriteria._validate_multiple_terms`).
		title: "a search for blank beside the case owner",
		edit: (body) => {
			renameFirst(body, "owner_id");
			first(body).allow_blank_value = true;
		},
		findings: [
			[
				`${S}allow-blank-value-on-a-prompt-named-owner-id`,
				"search",
				"owner_id",
			],
		],
	},
	{
		title: "an address field that is required",
		edit: (body) => {
			first(body).appearance = "address";
		},
		findings: [
			[
				`${S}appearance-address-with-required-or-validations`,
				"search",
				"case_name",
			],
		],
	},
	{
		title: "a hidden field that is required",
		edit: (body) => {
			first(body).hidden = true;
		},
		findings: [
			[
				`${S}hidden-together-with-required-or-validations`,
				"search",
				"case_name",
			],
		],
	},
	{
		title: "a second validation",
		edit: (body) => {
			const validations = third(body).validations as JsonObject[];
			validations.push({ test: "true()", text: { es: "Otra", en: "Another" } });
		},
		findings: [[`${S}validations-1`, "search", "status"]],
	},
	{
		title: "a field whose choices come from a mobile report",
		edit: (body) => {
			const prompt = first(body);
			prompt.input_ = "select1";
			prompt.itemset = itemset(
				"commcare-reports:abc",
				"instance('commcare-reports:abc')/rows/row",
			);
		},
		findings: [
			[
				`${S}input-select1-select-commcare-reports-itemset-mobile-ucr`,
				"search",
				"case_name",
			],
		],
	},
	{
		title: "a field whose choices come from another source",
		edit: (body) => {
			const prompt = first(body);
			prompt.input_ = "select1";
			prompt.itemset = itemset(
				"locations",
				"instance('locations')/locations/location",
			);
		},
		findings: [
			[
				`${S}itemset-scheme-other-than-item-list-commcare-reports`,
				"search",
				"case_name",
			],
		],
	},
	{
		title: "a field whose choice label is not a row selector",
		edit: (body) => {
			const prompt = first(body);
			prompt.input_ = "select1";
			prompt.itemset = itemset(
				"item-list:t",
				"instance('item-list:t')/t_list/t",
				"name + @name",
			);
		},
		findings: [
			[
				"expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant",
				"search",
				"case_name",
			],
		],
	},
	{
		title: "case choices whose editor source is blank",
		edit: (body) => {
			const prompt = first(body);
			prompt.input_ = "select1";
			prompt.itemset = itemset(
				"",
				"instance('casedb')/casedb/case[@case_type = 't']",
			);
		},
		findings: [
			[
				`${S}itemset-nodeset-other-than-a-table-s-item-list`,
				"search",
				"case_name",
			],
		],
	},
	{
		title: "a field whose choice binding has no sort for the editor",
		edit: (body) => {
			const prompt = first(body);
			prompt.input_ = "select1";
			prompt.itemset = {
				...itemset("item-list:t", "instance('item-list:t')/t_list/t/code"),
				sort: "",
			};
		},
		findings: [
			[
				`${S}itemset-nodeset-other-than-a-table-s-item-list`,
				"search",
				"case_name",
			],
		],
	},
	{
		title: "an input type no runtime names",
		edit: (body) => {
			first(body).input_ = "slider";
		},
		findings: [[`${S}input-no-runtime-names`, "search", "case_name"]],
	},
	{
		title: "an input type no runtime names, beside choices",
		edit: (body) => {
			const prompt = first(body);
			prompt.input_ = "slider";
			prompt.itemset = TABLE;
		},
		findings: [[`${S}input-no-runtime-names`, "search", "case_name"]],
	},
	{
		title: "an address input type with a different saved appearance",
		edit: (body) => {
			first(body).input_ = "address";
			first(body).appearance = "barcode_scan";
		},
		findings: [
			[
				`${S}legacy-address-input-without-address-appearance`,
				"search",
				"case_name",
			],
		],
	},
	{
		// HQ's Case List page blanks every check of an address field on a save, so the second
		// validation is the address field's finding, not one of its own beside it.
		title: "an address field with a second validation",
		edit: (body) => {
			const prompt = third(body);
			prompt.appearance = "address";
			const validations = prompt.validations as JsonObject[];
			validations.push({ test: "true()", text: { es: "Otra", en: "Another" } });
		},
		findings: [
			[
				`${S}appearance-address-with-required-or-validations`,
				"search",
				"status",
			],
		],
	},
	// Web Apps finds the picker's place by `#<name>_mapbox`, unescaped, which names no field unless
	// `<name>_mapbox` is a plain CSS identifier; a leading digit is its own entry.
	...["home.address", "home address", "-1home", "a:b"].map(
		(name): Case => ({
			title: `an address field named ${JSON.stringify(name)}, which Web Apps cannot select`,
			edit: (body) => {
				promptsOf(body).push({
					name,
					label: { en: "Home" },
					appearance: "address",
					exclude: true,
				});
			},
			findings: [
				[`${S}address-picker-name-web-apps-cannot-select`, "search", name],
			],
		}),
	),
	{
		title: "an address field with a leading digit, which is its own entry",
		edit: (body) => {
			promptsOf(body).push({
				name: "1home.address",
				label: { en: "Home" },
				appearance: "address",
				exclude: true,
			});
		},
		findings: [
			[
				`${S}address-picker-name-begins-with-a-digit`,
				"search",
				"1home.address",
			],
		],
	},
	// A name Nova refuses is no field Nova holds: its address appearance stands under that refusal.
	{
		title: "an address field whose name no translation key carries",
		edit: (body) => {
			promptsOf(body).push({
				name: "home ",
				label: { en: "Home" },
				appearance: "address",
				exclude: true,
			});
		},
		findings: [
			[`${S}prompt-key-outside-nova-s-name-grammar`, "search", "home "],
		],
	},
	{
		title:
			"an address field holding a choice list, which only an app's source holds",
		edit: (body) => {
			promptsOf(body).push({
				name: "home",
				label: { en: "Home" },
				appearance: "address",
				exclude: true,
				itemset: TABLE,
			});
		},
		findings: [
			[
				`${S}appearance-address-geocoder-broadcast-emitted-input-address`,
				"search",
				"home",
			],
		],
	},
	// HQ's build writes the label under `search_property.m<n>.<name>` into each language's
	// strings, stripped and on one line (`commcare_translations.py::dumps`), and Core reads a
	// line's key only up to its first `=` and before an unescaped `#`, so the screen's lookup of
	// the field's label finds nothing, or the build stops, on an excluded field too.
	...[
		"zone=code",
		"zone ",
		"zone ",
		"zone#code",
		"zone\ncode",
		"zone\rcode",
	].map(
		(name): Case => ({
			title: `the name ${JSON.stringify(name)}, which no translation key carries`,
			edit: (body) => {
				promptsOf(body).push({ name, label: { en: "Zone" }, exclude: true });
			},
			findings: [
				[`${S}prompt-key-outside-nova-s-name-grammar`, "search", name],
			],
		}),
	),
	// HQ compiles `<key> = "<answer>"` for a key holding `/`, and a key it cannot read as one
	// related property stops the search for any answer.
	...[
		"parent//village",
		"parent/villageÀ",
		"/village",
		"parent/village + 1",
		"(parent/village or x)",
	].map(
		(name): Case => ({
			title: `the related key ${name}, which HQ's search cannot read`,
			edit: (body) => {
				promptsOf(body).push({ name, label: { en: "Village" } });
			},
			findings: [
				[`${S}related-prompt-key-hq-s-search-cannot-read`, "search", name],
			],
		}),
	),
	{
		title: "a related key joining two conditions, which HQ compiles as both",
		edit: (body) => {
			promptsOf(body).push({
				name: "parent/visits > 5 or village",
				label: { en: "Village" },
			});
		},
		findings: [
			[
				`${S}related-prompt-key-hq-reads-as-several-conditions`,
				"search",
				"parent/visits > 5 or village",
			],
		],
	},
	// A key that is one `subcase-count` call is the count HQ compares the answer with; a key whose
	// left side is another call, or a count already compared, stops the search for any answer.
	...[
		'subcase-count("parent", parent/age > 1)',
		'(subcase-count("host", parent/age > 1))',
	].map(
		(name): Case => ({
			title: `the related key ${name}, which HQ compiles as a count of related records`,
			edit: (body) => {
				promptsOf(body).push({ name, label: { en: "Visits" } });
			},
			findings: [
				[
					`${S}related-prompt-key-hq-reads-as-a-count-of-related-records`,
					"search",
					name,
				],
			],
		}),
	),
	...[
		'subcase-exists("parent", parent/age > 1)',
		'subcase-count("parent", parent/age > 1) > 2',
	].map(
		(name): Case => ({
			title: `the related key ${name}, which HQ's search cannot read`,
			edit: (body) => {
				promptsOf(body).push({ name, label: { en: "Visits" } });
			},
			findings: [
				[`${S}related-prompt-key-hq-s-search-cannot-read`, "search", name],
			],
		}),
	),
];

/** The document a reading of the edited export gives, with no finding and no defect, and the
 *  paths the reading records as respelled. */
it("keeps disabled starting values in HQ while omitting them from the local worker build", async () => {
	const source = exportedBody(
		patients([plainColumn(uuid(1), "case_name", "Name")], {
			search: {},
			searchInputs: [
				{
					uuid: uuid(9),
					name: "case_name",
					label: "Name",
					kind: "simple",
					type: "text",
					property: "case_name",
				},
			],
		}),
	);
	first(source).default_value = "'Saved name'";
	promptsOf(source).push({
		doc_type: "CaseSearchProperty",
		name: "native_saved_hint",
		label: { en: "Saved hint", es: "Texto guardado" },
		default_value: "'Saved hint'",
		hidden: true,
		exclude: true,
	});
	const outcome = readHqApp({
		...(await inputFor(source)),
		advancedCaseSearchApplied: false,
	});
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	const { doc } = outcome.draft;
	const moduleUuid = doc.moduleOrder[0];
	const inputs = doc.modules[moduleUuid].caseListConfig?.searchInputs ?? [];
	expect(inputs.filter((input) => input.startingValueInactive)).toHaveLength(2);

	const saved = promptsOf(exportedBody(doc));
	expect(saved[0].default_value).toBe("'Saved name'");
	expect(
		saved.find((row) => row.name === "native_saved_hint")?.default_value,
	).toBe("'Saved hint'");

	const runtimeTarget = {
		server: "production",
		domain: "clinic",
		appId: "app",
	} as const;
	const archive = new AdmZip(
		compileCcz(expandDoc(doc, { runtimeTarget }), doc.appName, doc, {
			runtimeTarget,
		}),
	);
	const suite = new DOMParser().parseFromString(
		archive.readAsText("suite.xml"),
		"application/xml",
	);
	const promptByName = new Map(
		Array.from(suite.getElementsByTagName("prompt")).map((prompt) => [
			prompt.getAttribute("key"),
			prompt,
		]),
	);
	for (const name of [saved[0].name, "native_saved_hint"]) {
		const prompt = promptByName.get(String(name));
		expect(prompt).toBeDefined();
		expect(prompt?.hasAttribute("default")).toBe(false);
	}
	const search = projectSpaceCompatibilityProbePlan(doc).capabilities.find(
		({ capability }) => capability.id === "case-search",
	);
	expect(search?.featureFlagsOff.map(({ id }) => id)).toContain(
		"advanced-case-search",
	);
	expect(search?.featureFlags.map(({ id }) => id)).not.toContain(
		"advanced-case-search",
	);
});

async function documentOf(edit: (body: JsonObject) => void) {
	const body = exportedBody(PROMPTS);
	edit(body);
	const outcome = readHqApp(await inputFor(body));
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(
			`The edited app read to an account: ${JSON.stringify(outcome.findings)}`,
		);
	return {
		doc: outcome.draft.doc,
		rewrites: outcome.draft.facts.rewrites,
		respelled: outcome.draft.facts.sameStateRewrites.map(
			(one) => [one.entry, one.path, one.register] as const,
		),
	};
}

it("uses the exact saved Search keys for excluded worker fields", async () => {
	const keys = [
		"1st_zone",
		"region.name",
		"region:name",
		"region name",
		"region/name",
		"région",
	];
	const { doc } = await documentOf((body) => {
		for (const [index, key] of keys.entries())
			promptsOf(body).push({
				doc_type: "CaseSearchProperty",
				name: key,
				label: { en: `Field ${index + 1}` },
				exclude: true,
			});
	});
	const inputs = doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs;
	expect(inputs?.slice(-keys.length).map(({ name }) => name)).toEqual(keys);
	expect(promptsOf(exportedBody(doc)).slice(-keys.length)).toEqual(
		keys.map((name, index) =>
			expect.objectContaining({
				name,
				exclude: true,
				label: expect.objectContaining({ en: `Field ${index + 1}` }),
			}),
		),
	);
});

// A bare name outside Nova's catalog (`1st`, `_x`, the hyphenated `date-opened`) is the literal
// key HQ matches. HQ's search index also keeps the record's own details beside its properties
// under `@` keys (`case_search/const.py::INDEXED_METADATA_BY_KEY`) and matches a prompt of that
// name as a property.
it.each([
	"1st",
	"_x",
	"date-opened",
	"@case_id",
	"@case_type",
	"@owner_id",
	"@status",
])(
	"keeps the exact literal Search request key %s and a sibling that reads it",
	async (name) => {
		const { doc } = await documentOf((body) => renameFirst(body, name));
		const inputs = doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs;
		expect(inputs?.[0]).toMatchObject({
			kind: "parameter",
			name,
			sendAnswer: true,
		});
		const published = promptsOf(exportedBody(doc));
		expect(published[0]).toMatchObject({ name });
		expect(published[0].exclude).not.toBe(true);
		expect(published[1].required).toMatchObject({
			test: expect.stringContaining(`[@name = '${name}']`),
		});
	},
);

it("keeps a worker case type field when a sibling condition reads its answer", async () => {
	const { doc } = await documentOf((body) => renameFirst(body, "case_type"));
	const inputs = doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs;
	expect(inputs?.[0]).toMatchObject({
		kind: "parameter",
		name: "case_type",
		sendAnswer: true,
	});
	const published = exportedBody(doc);
	expect(promptsOf(published)[1].required).toMatchObject({
		test: expect.stringContaining("[@name = 'case_type']"),
	});
});

it.each([
	"commcare_sort",
	"case_type",
	"x_commcare_custom_related_case_property",
	"x_commcare_include_all_related_cases",
])("imports and reopens the worker's %s request setting", async (name) => {
	const { doc } = await documentOf((body) => {
		const fields = promptsOf(body);
		const prompt = {
			...fields[0],
			name,
			exclude: false,
			default_value: null,
			required: null,
			label: { en: "Search setting" },
			validations: [],
		};
		fields.splice(0, fields.length, prompt);
		const config = (body.modules as JsonObject[])[0]
			.search_config as JsonObject;
		config.default_properties = [];
	});
	const input = doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0];
	expect(input).toMatchObject({ kind: "parameter", name, sendAnswer: true });
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const published = exportedBody(doc);
	expect(promptsOf(published)).toMatchObject([{ name }]);
	expect(first(published).exclude ?? false).toBe(false);
	const opened = readHqApp(
		await inputFor(published, {
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
		}),
	);
	expect(opened.kind).toBe("read");
	if (opened.kind === "read")
		expect(
			opened.draft.doc.modules[doc.moduleOrder[0]].caseListConfig
				?.searchInputs[0],
		).toEqual(input);
});

async function account(edit: (body: JsonObject) => void) {
	const body = exportedBody(PROMPTS);
	edit(body);
	const outcome = readHqApp(await inputFor(body));
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "account")
		throw new Error("The edited app read to a document, with no finding.");
	return outcome.findings.map(
		(finding) =>
			[finding.code, finding.place.kind, finding.detail.name ?? ""] as const,
	);
}

describe("a Search field CommCare HQ matches by its own rule", () => {
	// Each was a refusal until a field could take the project space's matching
	// (`matching: "project-space"`); now each reads with no finding.
	for (const [title, edit] of [
		[
			"named for a case attribute",
			(body: JsonObject) => renameFirst(body, "case_id"),
		],
		[
			"of a date",
			(body: JsonObject) => {
				first(body).input_ = "date";
			},
		],
		[
			"of a date over an address appearance",
			(body: JsonObject) => {
				const prompt = first(body);
				prompt.appearance = "address";
				prompt.input_ = "date";
			},
		],
	] as const)
		it(`reads one ${title} as a field the project space matches`, async () => {
			const { doc } = await documentOf(edit);
			const fields = Object.values(doc.modules).flatMap(
				(module) => module.caseListConfig?.searchInputs ?? [],
			);
			expect(
				fields.some(
					(field) =>
						field.kind === "simple" && field.matching === "project-space",
				),
			).toBe(true);
		});
});

it.each([true, false])(
	"keeps the hidden blank-search setting when exclude is %s",
	async (exclude) => {
		const { doc } = await documentOf((body) => {
			Object.assign(first(body), {
				hidden: true,
				exclude,
				default_value: "'north'",
				allow_blank_value: true,
				required: { doc_type: "Assertion", test: null, text: {} },
				validations: [],
			});
		});
		const input =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0];
		expect(input).toMatchObject({
			kind: exclude ? "hidden" : "simple",
			name: "case_name",
			allowBlank: true,
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	},
);

// HQ matches a prompt named for the case's name or id by the bare key, the blank sent
// beside the answer included (`case_search/utils.py::_get_case_property_query`), so the field the
// project space matches carries its search for blank, and the gate admits the reading.
describe("a search for blank on a field CommCare HQ matches by its own rule", () => {
	it.each(["name", "case_id"])(
		"reads %s with its search for blank, and the gate admits it",
		async (name) => {
			const { doc } = await documentOf((body) => {
				renameFirst(body, name);
				first(body).allow_blank_value = true;
			});
			const field = Object.values(doc.modules)
				.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
				.find((one) => one.name === name);
			expect(field).toMatchObject({
				kind: "simple",
				matching: "project-space",
				allowBlank: true,
			});
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		},
	);
});

// HQ's Case List page hides a field and leaves it out of the request with no starting value; Web
// Apps holds it blank, and Android shows it empty (`RemoteQuerySessionManager.initUserAnswers`
// seeds an answer only from a starting value), so Nova holds it as a hidden field with none.
describe("a hidden field CommCare HQ holds with no value", () => {
	it("reads as a hidden field with no value, and the gate admits it", async () => {
		const { doc } = await documentOf((body) => {
			const prompt = first(body);
			delete prompt.required;
			prompt.hidden = true;
			prompt.exclude = true;
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "case_name");
		expect(field).toMatchObject({ kind: "hidden", name: "case_name" });
		expect(field && "value" in field).toBe(false);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});
});

it.each([
	["parent/name", false],
	["parent/case_name", false],
	["parent/external_id", false],
	["parent/@case_id", false],
	["parent/@case_type", false],
	["parent/_district_code", false],
	["parent/date-opened", false],
	["parent/date_opened", false],
	["parent/closed_on", false],
	["parent/last_modified", false],
	["parent/village", true],
] as const)(
	"retains the indexed Search key %s before and after publish (hidden %s)",
	async (name, hidden) => {
		const { doc } = await documentOf((body) => {
			renameFirst(body, name);
			if (hidden) {
				delete first(body).required;
				first(body).hidden = true;
				first(body).default_value = "'north'";
			}
		});
		const input = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === name);
		expect(input).toMatchObject({
			kind: hidden ? "hidden" : "parameter",
			name,
			sendAnswer: true,
		});
		const emitted = await exportedBody(doc);
		const [prompt] = promptsOf(emitted);
		expect(prompt.name).toBe(name);
		expect(prompt.exclude ?? false).toBe(false);
		const reopened = readHqApp(await inputFor(emitted));
		expect(reopened.kind).toBe("read");
	},
);

// A hidden prompt that HQ matches by its name, or that carries a widget, is a Search field Web Apps
// does not draw: Core reads no `hidden` (`QueryPromptParser` keeps it for Formplayer to hand Web
// Apps, `query.js` hides the row with `d-none`), so it searches with its starting value as any
// field does, and Android draws it.
describe("a hidden Search field CommCare HQ holds", () => {
	it("reads a hidden field matched by its own name as a simple field Web Apps hides", async () => {
		const { doc } = await documentOf((body) => {
			const prompt = first(body);
			delete prompt.required;
			prompt.name = "region";
			prompt.hidden = true;
			prompt.default_value = "'north'";
			// The second prompt's required test read the first by its old name.
			delete (promptsOf(body)[1] as JsonObject).required;
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "region");
		expect(field).toMatchObject({
			kind: "simple",
			type: "text",
			property: "region",
			hidden: true,
			default: { kind: "term", term: { kind: "literal", value: "north" } },
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("reads a hidden date range left out of the request as a field Web Apps hides", async () => {
		const { doc } = await documentOf((body) => {
			const prompt = first(body);
			delete prompt.required;
			prompt.hidden = true;
			prompt.exclude = true;
			prompt.input_ = "daterange";
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "case_name");
		expect(field).toMatchObject({ type: "date-range", hidden: true });
		expect(field?.kind).not.toBe("hidden");
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	// An appearance other than a barcode scan or an address gives no widget (HQ's build writes it,
	// and neither runtime draws anything of it), so a hidden prompt left out of the request with
	// one is still a hidden value, its appearance dropped as on a shown field.
	it("reads a hidden prompt left out of the request with an appearance that gives no widget as a hidden value", async () => {
		const { doc } = await documentOf((body) => {
			const prompt = first(body);
			delete prompt.required;
			prompt.hidden = true;
			prompt.exclude = true;
			prompt.appearance = "minimal";
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "case_name");
		expect(field).toMatchObject({ kind: "hidden", name: "case_name" });
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});
});

// HQ's build writes a requirement's text blank where it is blank in every language, and no text
// for such a check, whose worker then reads Core's own sentence (`remote_requests.py`,
// `validation.has_text`; `QueryPrompt.getValidationMessage`). Nova holds each as it is.
describe("a check CommCare HQ holds with no message in any language", () => {
	it("reads a requirement with no message, and the gate admits it", async () => {
		const { doc } = await documentOf((body) => {
			(first(body).required as JsonObject).text = { es: "", en: "" };
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "case_name");
		expect(field && "required" in field ? field.required : undefined).toEqual({
			noMessage: true,
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("reads a check with no message of its own, and the gate admits it", async () => {
		const { doc } = await documentOf((body) => {
			first(body).validations = [
				{
					test: "regex(if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = 'case_name'], ''), '^[a-z]+$')",
					text: {},
				},
			];
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "case_name");
		const validation =
			field && "validation" in field ? field.validation : undefined;
		expect(validation).toBeDefined();
		expect(validation && "message" in validation).toBe(false);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	// HQ builds a check's text wherever any value of its map is a nonempty string
	// (`models/base.py::has_text`), so a check blank in every language the app has, beside
	// text under a language it no longer has, shows the worker a blank message; Nova's
	// publish shows Core's own sentence, which the reading records as another message.
	it("records that the worker reads another message where HQ shows a check's blank text", async () => {
		const check = (text: JsonObject) => (body: JsonObject) => {
			first(body).validations = [
				{
					test: "regex(if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = 'case_name'], ''), '^[a-z]+$')",
					text,
				},
			];
		};
		const seen = (respelled: readonly (readonly [string, string, string])[]) =>
			respelled.filter(
				([, path, register]) =>
					path.endsWith("/validations/0/text") &&
					register === "text-spaces-dropped",
			);
		const removed = await documentOf(check({ es: "", en: "", fr: "Invalide" }));
		expect(seen(removed.respelled)).toHaveLength(1);
		const blank = await documentOf(check({ es: "", en: "" }));
		expect(seen(blank.respelled)).toEqual([]);
	});

	it("holds the authored rule and native message when its check already includes the guard", async () => {
		let nativeCheck: unknown;
		const { doc } = await documentOf((body) => {
			const [validation] = third(body).validations as JsonObject[];
			if (validation === undefined) throw new Error("Status has a check.");
			validation.text = {};
			nativeCheck = validation.test;
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "status");
		expect(field).toMatchObject({
			name: "status",
			validation: { rule: expect.any(Object) },
		});
		expect(
			field && "validation" in field && field.validation,
		).not.toHaveProperty("message");
		expect(third(exportedBody(doc)).validations).toEqual([
			expect.objectContaining({ test: nativeCheck, text: {} }),
		]);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	const answer = (field: string) =>
		`instance('search-input:results')/input/field[@name = '${field}']`;
	const typedRule = (field: string, pattern: string) =>
		`regex(if(count(instance('search-input:results')/input/field) > 0, ${answer(field)}, ''), '${pattern}')`;

	it("keeps a blank required message beside a native check with an added transport guard", async () => {
		const test = typedRule("status", "^[a-z].*$");
		const { doc, rewrites } = await documentOf((body) => {
			third(body).required = { test: "true()", text: { en: "", es: "" } };
			third(body).validations = [{ test, text: { en: "", es: "" } }];
		});
		const fields = doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs;
		expect(fields?.find(({ name }) => name === "status")).toMatchObject({
			required: { noMessage: true },
			validation: { rule: { kind: "matches-pattern", pattern: "^[a-z].*$" } },
		});
		const projected = third(exportedBody(doc));
		expect(projected.required).toMatchObject({ test: "true()" });
		const [check] = projected.validations as JsonObject[];
		expect(check).toMatchObject({
			test: expect.stringContaining(test),
			text: {},
		});
		expect(rewrites.filter(({ id }) => id === "search-value-guards")).toEqual([
			expect.objectContaining({
				pointer: "/modules/0/search_config/properties/2/validations",
			}),
		]);
		const reopened = await documentOf((body) => {
			third(body).required = projected.required;
			third(body).validations = projected.validations;
		});
		expect(third(exportedBody(reopened.doc))).toEqual(projected);
	});

	it("keeps a lowercase check and reports its redundant first-publish guard", async () => {
		const source = typedRule("status", "^[a-z]+$");
		const { doc, rewrites } = await documentOf((body) => {
			third(body).validations = [{ test: source, text: {} }];
		});
		const field = Object.values(doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((one) => one.name === "status");
		expect(field).toMatchObject({
			validation: {
				rule: {
					kind: "matches-pattern",
					left: { term: { searchInputUuid: field?.uuid } },
					pattern: "^[a-z]+$",
				},
			},
		});
		expect(
			field && "validation" in field && field.validation,
		).not.toHaveProperty("message");
		expect(rewrites.filter((one) => one.id === "search-value-guards")).toEqual([
			expect.objectContaining({
				pointer: "/modules/0/search_config/properties/2/validations",
			}),
		]);
		const [published] = third(exportedBody(doc)).validations as JsonObject[];
		expect(published).toEqual({
			test: expect.stringContaining(source),
			text: {},
		});
		expect(published.test).toContain(`contains(${answer("status")}`);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("keeps the generated protection when a saved check uses the native message", async () => {
		const source = `not(count(${answer("status")}) and contains(${answer("status")}, "'") and contains(${answer("status")}, '"'))`;
		const { doc } = await documentOf((body) => {
			third(body).validations = [{ test: source, text: {} }];
		});
		const [printed] = third(exportedBody(doc)).validations as JsonObject[];
		expect(printed).toEqual({ test: source, text: {} });
	});

	it("keeps the builder's message before and after an added transport guard", async () => {
		const text = {
			en: "Use an uppercase initial",
			es: "Escriba una inicial mayúscula",
		};
		const test = typedRule("status", "^[A-Z].*$");
		const { doc, rewrites } = await documentOf((body) => {
			third(body).validations = [{ test, text }];
		});
		const [published] = third(exportedBody(doc)).validations as JsonObject[];
		expect(published).toEqual({
			test: expect.stringContaining(`contains(${answer("status")}`),
			text,
		});
		expect(rewrites).toContainEqual(
			expect.objectContaining({ id: "search-value-guards" }),
		);

		const returned = await documentOf((body) => {
			third(body).validations = [published];
		});
		expect(third(exportedBody(returned.doc)).validations).toEqual([published]);
		expect(
			returned.rewrites.filter((row) => row.id === "search-value-guards"),
		).toEqual([]);
		const input = Object.values(returned.doc.modules)
			.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
			.find((field) => field.name === "status");
		expect(input).toMatchObject({
			validation: { keepMessage: true, message: text.en },
		});
	});

	it("keeps the native message when an always-true check gains a guard", async () => {
		const { doc, rewrites } = await documentOf((body) => {
			third(body).validations = [{ test: "true()", text: {} }];
		});
		const [published] = third(exportedBody(doc)).validations as JsonObject[];
		expect(published).toEqual({
			test: expect.stringContaining(`contains(${answer("status")}`),
			text: {},
		});
		expect(rewrites).toContainEqual(
			expect.objectContaining({ id: "search-value-guards" }),
		);
	});

	// Core evaluates `true() and G` as `G` (`XPathBoolExpr.evalRaw`), so a check with no message
	// whose only rule ahead of Nova's guard is `true()` holds as the rule `true()`; Nova's publish
	// prints the guard alone, a respelling the lane's `search-check-true-before-guard` erases, and
	// no change the review lists.
	it.each([["true() and {guard}"], ["(true()) and {guard}"]])(
		"holds %s with no message as the rule true()",
		async (template) => {
			const baseline = await documentOf((body) => {
				delete third(body).validations;
			});
			const [guard] = third(exportedBody(baseline.doc)).validations as {
				test: string;
			}[];
			const stored = template.replace("{guard}", guard.test);
			const { doc, rewrites } = await documentOf((body) => {
				third(body).validations = [{ test: stored, text: {} }];
			});
			const input = doc.modules[
				doc.moduleOrder[0]
			].caseListConfig?.searchInputs.find(({ name }) => name === "status");
			const validation =
				input && "validation" in input ? input.validation : undefined;
			expect(validation?.rule).toEqual(matchAll());
			expect(validation && "message" in validation).toBe(false);
			const published = third(exportedBody(doc)).validations;
			expect(published).toEqual([{ test: guard.test, text: {} }]);
			expect(rewrites.filter(({ id }) => id === "search-value-guards")).toEqual(
				[],
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const returned = await documentOf((body) => {
				third(body).validations = published;
			});
			expect(third(exportedBody(returned.doc)).validations).toEqual(published);
		},
	);

	// `settleUntoldChecks` keeps every guarded check blank in every language with Core's own
	// message (`usesNativeMessage`: each guard ending is the whole guard or has a rule ahead of it),
	// whether its text is empty or blank under each language: Nova's guard alone, a rule ahead of
	// it, the guard grouped and `true()` ahead of it each read with no message, and none of them
	// is left unrecognized as a check whose message Nova cannot place.
	it.each([
		["{guard}", {}],
		["{guard}", { en: "", es: "" }],
		["{rule} and {guard}", {}],
		["{rule} and {guard}", { en: "", es: "" }],
		["({guard})", { en: "", es: "" }],
		["true() and {guard}", { en: "", es: "" }],
	])(
		"reads %s with text %j with Core's own message",
		async (template, text) => {
			const baseline = await documentOf((body) => {
				delete third(body).validations;
			});
			const [guard] = third(exportedBody(baseline.doc)).validations as {
				test: string;
			}[];
			const stored = template
				.replace("{guard}", () => guard.test)
				.replace("{rule}", () => typedRule("status", "^[a-z]+$"));
			const { doc } = await documentOf((body) => {
				third(body).validations = [{ test: stored, text }];
			});
			const input = doc.modules[
				doc.moduleOrder[0]
			].caseListConfig?.searchInputs.find(({ name }) => name === "status");
			const validation =
				input && "validation" in input ? input.validation : undefined;
			expect(validation).toBeDefined();
			expect(validation && "message" in validation).toBe(false);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		},
	);

	// `false() and G` is a rule of its own: it refuses every answer, where the guard alone
	// refuses only some, so it is never read as the guard.
	it("keeps false() ahead of the guard as its own rule", async () => {
		const baseline = await documentOf((body) => {
			delete third(body).validations;
		});
		const [guard] = third(exportedBody(baseline.doc)).validations as {
			test: string;
		}[];
		const stored = `false() and ${guard.test}`;
		const { doc } = await documentOf((body) => {
			third(body).validations = [{ test: stored, text: {} }];
		});
		expect(third(exportedBody(doc)).validations).toEqual([
			{ test: stored, text: {} },
		]);
	});

	// A `true()` after the guard is no respelling the lane erases: it publishes as stored.
	it("publishes a true() after the guard as stored", async () => {
		const baseline = await documentOf((body) => {
			delete third(body).validations;
		});
		const [guard] = third(exportedBody(baseline.doc)).validations as {
			test: string;
		}[];
		const stored = `${guard.test} and true()`;
		const { doc, rewrites } = await documentOf((body) => {
			third(body).validations = [{ test: stored, text: {} }];
		});
		expect(third(exportedBody(doc)).validations).toEqual([
			{ test: stored, text: {} },
		]);
		expect(rewrites.filter(({ id }) => id === "search-value-guards")).toEqual(
			[],
		);
	});

	// Core builds a parenthesized expression as the expression it holds (`Parser.parseParens`), so
	// Nova's guard held in parentheses is the guard, alone or after `true()`, and Nova's publish
	// prints it without them: the respelling the lane's `search-check-grouping` erases, ahead of
	// `search-check-true-before-guard`.
	it.each([
		["({guard})", matchAll()],
		["(({guard}))", matchAll()],
		["true() and ({guard})", matchAll()],
		["(true() and {guard})", matchAll()],
		["(true()) and (({guard}))", matchAll()],
		["(true() and ({guard}))", matchAll()],
	])(
		"holds %s with no message and publishes the guard without its grouping",
		async (template, rule) => {
			const baseline = await documentOf((body) => {
				delete third(body).validations;
			});
			const [guard] = third(exportedBody(baseline.doc)).validations as {
				test: string;
			}[];
			const stored = template.replace("{guard}", guard.test);
			const { doc, rewrites } = await documentOf((body) => {
				third(body).validations = [{ test: stored, text: {} }];
			});
			const input = doc.modules[
				doc.moduleOrder[0]
			].caseListConfig?.searchInputs.find(({ name }) => name === "status");
			const validation =
				input && "validation" in input ? input.validation : undefined;
			expect(validation).toBeDefined();
			expect(validation?.rule).toEqual(rule);
			expect(validation && "message" in validation).toBe(false);
			expect(withoutGrouping(stored)).not.toBe(stored);
			const published = third(exportedBody(doc)).validations;
			expect(published).toEqual([{ test: guard.test, text: {} }]);
			expect(rewrites.filter(({ id }) => id === "search-value-guards")).toEqual(
				[],
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		},
	);

	// The lane's `search-check-grouping` reads a check through its port of Core's lexer, which
	// reads no hashtag, so it leaves a stored check holding HQ's `#user` or `#session/` whole.
	// The reader holds no such check, grouped or not, with a message or none, so no publish of one
	// drops parentheses the lane would not erase.
	it.each([
		["(#session/context/username != 'x') and ({guard})", {}],
		["#session/context/username != 'x' and {guard}", {}],
		["(#user/district = 'x') and ({guard})", {}],
		["(#session/context/username != 'x') and ({guard})", { en: "Try again" }],
		["(#session/context/username != 'x')", { en: "Try again" }],
	])(
		"holds no check %s holding a hashtag with text %j",
		async (template, text) => {
			const baseline = await documentOf((body) => {
				delete third(body).validations;
			});
			const [guard] = third(exportedBody(baseline.doc)).validations as {
				test: string;
			}[];
			const body = exportedBody(PROMPTS);
			third(body).validations = [
				{ test: template.replace("{guard}", guard.test), text },
			];
			const outcome = readHqApp(await inputFor(body));
			expect(outcome.defects).toEqual([]);
			expect(outcome.kind).toBe("account");
			expect(outcome.kind === "account" ? outcome.findings : []).toMatchObject([
				{ detail: { name: expect.any(String) } },
			]);
		},
	);

	it("keeps the authored clauses when a saved group spans the transport guard", async () => {
		const upper = typedRule("status", "^[A-Z].*$");
		const length = `string-length(${answer("status")}) < 20`;
		const guard = `not(count(${answer("status")}) and contains(${answer("status")}, "'") and contains(${answer("status")}, '"'))`;
		const { doc, rewrites } = await documentOf((body) => {
			third(body).validations = [
				{
					test: `${upper} and (${length} and ${guard})`,
					text: {},
				},
			];
		});
		const [published] = third(exportedBody(doc)).validations as JsonObject[];
		expect(published.test).toContain(upper);
		expect(published.test).toContain(
			`string-length(if(count(instance('search-input:results')/input/field) > 0, ${answer("status")}, '')) < 20`,
		);
		expect(rewrites.map(({ id }) => id)).toContain("empty-rows-guard");
		expect(published.test).toContain(guard);
		expect(rewrites.filter((row) => row.id === "search-value-guards")).toEqual(
			[],
		);
	});

	it("preserves a transport clause already written before the authored validation", async () => {
		const baseline = await documentOf((body) => {
			delete third(body).validations;
		});
		const [guard] = third(exportedBody(baseline.doc)).validations as {
			test: string;
		}[];
		const authored = typedRule("status", "^[A-Z].*$");
		const candidate = `(${guard.test}) and (${authored})`;
		const { doc, rewrites } = await documentOf((body) => {
			third(body).validations = [{ test: candidate, text: {} }];
		});
		const [published] = third(exportedBody(doc)).validations as JsonObject[];
		expect(published).toEqual({
			test: expect.stringMatching(/^[\s\S]+contains[\s\S]+regex[\s\S]+$/),
			text: {},
		});
		expect(String(published.test).split("contains").length).toBe(3);
		const input = doc.modules[
			doc.moduleOrder[0]
		].caseListConfig?.searchInputs.find(({ name }) => name === "status");
		expect(input).toMatchObject({ validation: { guardPositions: [0] } });
		const returned = await documentOf((body) => {
			third(body).validations = [published];
		});
		expect(third(exportedBody(returned.doc)).validations).toEqual([published]);
		expect(rewrites.filter(({ id }) => id === "search-value-guards")).toEqual(
			[],
		);
	});

	it.each([
		["a different field's lowercase check", typedRule("case_name", "^[a-z]+$")],
		["a rule allowing both quote kinds", typedRule("status", "^.+$")],
		[
			"several authored conditions",
			`(${typedRule("status", "^.+$")} or ${typedRule("case_name", "^[a-z]+$")}) and ${typedRule("status", "^.{1,20}$")}`,
		],
	])("keeps %s and reports the added transport guard", async (_, test) => {
		const { doc, rewrites } = await documentOf((body) => {
			third(body).validations = [{ test, text: {} }];
		});
		const [published] = third(exportedBody(doc)).validations as JsonObject[];
		expect(published).toEqual({
			test: expect.stringContaining(`contains(${answer("status")}`),
			text: {},
		});
		expect(rewrites.filter((one) => one.id === "search-value-guards")).toEqual([
			expect.objectContaining({
				pointer: "/modules/0/search_config/properties/2/validations",
			}),
		]);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});
});

describe("a plain native parent Search field", () => {
	const village = { name: "parent/village", label: { en: "Village" } };

	it.each([
		"parent/village",
		"parent/parent/village",
		"parent/parent/parent/village",
		"parent/parent/parent/parent/village",
		`${"parent/".repeat(9)}village`,
		"host/parent/village",
		"host/caregiver/village",
	] as const)(
		"holds %s independently of a safe, unoccupied authoring name",
		async (key) => {
			const alias = key.replaceAll("/", "_");
			const { doc } = await documentOf((body) => {
				promptsOf(body).push(
					{ ...village, name: key },
					{
						name: alias,
						label: { en: "Code" },
					},
				);
			});
			const mod = doc.modules[doc.moduleOrder[0]];
			expect(mod.caseListConfig?.searchInputs.at(-2)).toMatchObject({
				name: `${alias}_2`,
				kind: "simple",
				type: "text",
				matching: "project-space",
				property: "village",
				via: {
					kind: "ancestor",
					via: key
						.split("/")
						.slice(0, -1)
						.map((identifier) => ({ identifier })),
				},
			});
			const renamed = produce(doc, (draft) => {
				const field =
					draft.modules[mod.uuid].caseListConfig?.searchInputs.at(-2);
				if (field === undefined) throw new Error("Expected the parent field");
				field.name = "related_village";
			});
			const runtimeTarget = {
				server: "production",
				domain: "clinic",
				appId: "app",
			} as const;
			const compiled = expandDoc(renamed, { runtimeTarget });
			expect(
				compiled.modules[0].search_config.properties.slice(-2),
			).toMatchObject([
				{ name: key, label: { en: "Village" } },
				{ name: alias, label: { en: "Code" } },
			]);
			const zip = new AdmZip(
				compileCcz(compiled, renamed.appName, renamed, { runtimeTarget }),
			);
			expect(zip.readAsText("suite.xml")).toContain(`<prompt key="${key}"`);
			expect(zip.readAsText("suite.xml")).toContain(
				`id="search_property.m0.${key}"`,
			);
			expect(zip.readAsText("default/app_strings.txt")).toContain(
				`search_property.m0.${key}=Village`,
			);
			expect(requiredProjectSpaceCapabilities(renamed)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: "related-case-search" }),
				]),
			);
			const reread = readHqApp(
				await inputFor(exportedBody(renamed), {
					resolver: matchingResolver(
						renamed.appId,
						externalIdentityMap(renamed, DERIVED_WIRE_IDENTITY),
					),
					held: heldAppOf(renamed),
				}),
			);
			expect(reread.kind).toBe("read");
			if (reread.kind !== "read") return;
			const parent =
				renamed.modules[mod.uuid].caseListConfig?.searchInputs.at(-2);
			expect(
				reread.draft.doc.modules[mod.uuid].caseListConfig?.searchInputs.at(-2),
			).toMatchObject({ uuid: parent?.uuid, name: "related_village" });
		},
	);

	it("keeps the starting value and blank option on a named ancestor Search", async () => {
		const saved = {
			...village,
			name: "host/caregiver/village",
			default_value: "'Starting village'",
			allow_blank_value: true,
		};
		const { doc } = await documentOf((body) => {
			promptsOf(body).push(saved);
		});
		expect(promptsOf(exportedBody(doc)).at(-1)).toMatchObject(saved);
	});

	it("refuses a dependent formula while retaining the parent match", async () => {
		const { doc } = await documentOf((body) => {
			promptsOf(body).push(village);
		});
		const candidate = produce(doc, (draft) => {
			const rows =
				draft.modules[draft.moduleOrder[0]].caseListConfig?.searchInputs;
			const first = rows?.[0];
			const parent = rows?.at(-1);
			if (
				!first ||
				first.kind === "hidden" ||
				first.kind === "address" ||
				!parent
			)
				throw new Error("Expected the two visible fields");
			first.required = { when: eq(input(parent.uuid), literal("Kibera")) };
		});
		expect(runValidation(candidate, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message: expect.stringContaining(
						"used only to match the related record",
					),
				}),
			]),
		);
	});

	it.each([1, 2, 3, 4, 5, 6, 7, 8, 12])(
		"keeps an ordinary exact date prompt over %i parent links",
		async (hops) => {
			const key = `${"parent/".repeat(hops)}village`;
			const { doc } = await documentOf((body) => {
				promptsOf(body).push({ ...village, name: key, input_: "date" });
			});
			const mod = doc.modules[doc.moduleOrder[0]];
			expect(mod.caseListConfig?.searchInputs.at(-1)).toMatchObject({
				name: key.replaceAll("/", "_"),
				kind: "simple",
				type: "date",
				matching: "project-space",
				property: "village",
				via: {
					kind: "ancestor",
					via: Array.from({ length: hops }, () => ({ identifier: "parent" })),
				},
			});
			const printed = exportedBody(
				produce(doc, (draft) => {
					draft.appSettings.runsOnlyOn = "web-apps";
				}),
			);
			expect(promptsOf(printed).at(-1)).toMatchObject({
				name: key,
				input_: "date",
			});
			expect(promptsOf(printed).at(-1)).not.toHaveProperty("exclude");
			expect(unavailableUses(doc, ["android"])).toContainEqual(
				expect.objectContaining({ feature: "search-field-single-date" }),
			);
			expect(unavailableUses(doc, ["web-apps"])).not.toContainEqual(
				expect.objectContaining({ feature: "search-field-single-date" }),
			);
		},
	);

	it.each([
		"parent/ village",
		"(parent)/village",
		"parent/child::name",
		"parent/@district",
		"parent/ns:district",
		"parent/village[1]",
		"parent//host/name",
	])(
		"preserves the exact HQ spelling of a native Search path %s",
		async (key) => {
			const { doc } = await documentOf((body) => {
				promptsOf(body).push({ ...village, name: key });
			});
			const module = doc.modules[doc.moduleOrder[0]];
			expect(module.caseListConfig?.searchInputs.at(-1)).toMatchObject({
				name: key,
				kind: "parameter",
				sendAnswer: true,
			});
			expect(promptsOf(exportedBody(doc)).at(-1)).toMatchObject({ name: key });
		},
	);

	it.each([
		"parent/village",
		"parent/name",
		"indices.host/last_visit",
		"parent//last_visit",
	])("keeps the literal HQ Date Range key %s", async (key) => {
		const { doc } = await documentOf((body) => {
			promptsOf(body).push({ ...village, name: key, input_: "daterange" });
		});
		const module = Object.values(doc.modules).find(
			(menu) => menu.caseListConfig,
		);
		expect(module?.caseListConfig?.searchInputs.at(-1)).toMatchObject({
			kind: "parameter",
			name: key,
			type: "date-range",
			sendAnswer: true,
		});
		expect(promptsOf(exportedBody(doc)).at(-1)).toMatchObject({
			name: key,
			input_: "daterange",
		});
	});
});

it("emits the original Search context in the saved Android check", async () => {
	const body = exportedBody(
		produce(PROMPTS, (draft) => {
			draft.appSettings.runsOnlyOn = "android";
		}),
	);
	const test = "string-length(current()) <= 20";
	first(body).validations = [
		{ test, text: { en: "Use up to twenty characters" } },
	];
	const reading = readHqApp(await inputFor(body), { claims: "full" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const doc = reading.draft.doc;
	expect(unavailableUses(doc, ["web-apps"])).toContainEqual(
		expect.objectContaining({ feature: "search-original-validation-context" }),
	);
	expect(unavailableUses(doc, ["android"])).not.toContainEqual(
		expect.objectContaining({ feature: "search-original-validation-context" }),
	);
	expect(first(exportedBody(doc)).validations).toMatchObject([{ test }]);
});

it.each([true, false])(
	"keeps the same widget from an old address input (appearance=%s)",
	async (appearance) => {
		const { doc, respelled } = await documentOf((body) => {
			sharedAddress(body);
			first(body).input_ = "address";
			if (!appearance) delete first(body).appearance;
		});
		expect(
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0].kind,
		).toBe("address");
		const published = first(exportedBody(doc));
		expect(published.appearance).toBe("address");
		expect(published.input_).toBeFalsy();
		expect(respelled).toContainEqual([
			appearance
				? `${S}address-picker-redundant-input`
				: `${S}legacy-address-input-kept-as-address-appearance`,
			"/modules/0/search_config/properties/0/input_",
			"list-settings-respelled",
		]);
	},
);

it("keeps active receivers hidden or sharing a name with another picker", async () => {
	const { doc } = await documentOf((body) => {
		sharedAddress(body);
		const prompts = promptsOf(body);
		prompts.splice(1, 0, {
			...prompts[0],
			name: "home-region",
			label: { en: "Other address" },
			hidden: true,
		});
		Object.assign(prompts[3], { hidden: true, exclude: false });
		delete prompts[3].required;
		delete prompts[3].validations;
	});
	const [publisher, other, , receiver] =
		doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
	expect(other).toMatchObject({ kind: "address", hidden: true });
	expect(receiver).toMatchObject({
		hidden: true,
		addressReceiver: {
			kind: "address",
			source: publisher.uuid,
			parts: ["region"],
		},
	});
	const published = promptsOf(exportedBody(doc))[3];
	expect(published).toMatchObject({
		hidden: true,
		receiver_expression: "home-region",
	});
	expect(published.exclude).toBeFalsy();
});

describe("a Search field Nova cannot hold", () => {
	it("is no finding where nothing was edited", async () => {
		const outcome = readHqApp(await inputFor(exportedBody(PROMPTS)));
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind).toBe("read");
	});

	for (const one of CASES)
		it(`for ${one.title} is its one finding, and nothing else the search holds is one`, async () => {
			expect(await account(one.edit)).toEqual(one.findings);
		});

	it("preserves a localized group and places a refusal on its missing field assignment", async () => {
		const header = {
			name: "g",
			label: { es: "Grupo", en: "Group" },
			is_group: true,
			group_key: "g",
		};
		const { doc, respelled } = await documentOf((body) => {
			const prompts = promptsOf(body);
			for (const prompt of prompts) prompt.group_key = "g";
			prompts.unshift(header);
		});
		const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
		const group = config?.searchInputGroups?.[0];
		expect(group?.label).toBe("Group");
		expect(config?.searchInputs.map((input) => input.group)).toEqual(
			config?.searchInputs.map(() => group?.uuid),
		);
		expect(respelled).toContainEqual([
			`${S}is-group-group-key`,
			"/modules/0/search_config/properties/0/name",
			"list-settings-respelled",
		]);

		const missing = await account((body) => {
			const prompts = promptsOf(body);
			for (const prompt of prompts.slice(1)) prompt.group_key = "g";
			prompts.unshift(header);
		});
		expect(missing).toEqual([
			[
				`${S}groups-present-and-an-input-without-group-key`,
				"search",
				"case_name",
			],
		]);
	});

	const layout = "search-group-layout-unreadable";
	const outside = "search-heading-name-or-key-outside-nova-s-grammar";
	const wording = "search-group-heading-unreadable";
	it.each([
		// What CommCare HQ cannot build, or its Case Search editor cannot keep.
		["a heading name with a #", { name: "ward#older" }, layout],
		["a heading name with a line break", { name: "ward\nolder" }, layout],
		["a heading with no name", { name: "" }, layout],
		["a heading with no key", { group_key: null }, layout],
		["a heading key XML cannot carry", { key: "ward\u0001" }, layout],
		// What HQ builds and keeps outside Nova's grammar.
		["a heading name with =", { name: "ward=older" }, outside],
		["a heading name with a trailing space", { name: "ward " }, outside],
		["a heading name with a # after =", { name: "ward=older#x" }, outside],
		["a heading key with a line break", { key: "ward\nolder" }, outside],
		// A heading's wording HQ writes as Python's text.
		["a heading whose wording is a number", { label: { en: 5 } }, wording],
		["a heading whose wording is a list", { label: { en: ["Ward"] } }, wording],
	] as const)(
		"refuses %s as one finding at the heading, its fields standing under it",
		async (_title, change, entry) => {
			const key = "key" in change ? change.key : "g";
			const header: Record<string, unknown> = {
				name: "g",
				label: { en: "Group" },
				is_group: true,
				group_key: key,
			};
			for (const [field, value] of Object.entries(change))
				if (field !== "key") header[field] = value;
			const findings = await account((body) => {
				const prompts = promptsOf(body);
				for (const prompt of prompts) prompt.group_key = key;
				prompts.unshift(header);
			});
			expect(findings).toEqual([
				[`${S}${entry}`, "search", String(header.group_key ?? "")],
			]);
		},
	);

	it("keeps a grouped address picker linked to its receiving field", async () => {
		const { doc } = await documentOf((body) => {
			const prompts = promptsOf(body);
			for (const prompt of prompts) prompt.group_key = "g";
			first(body).receiver_expression = "home-city";
			prompts.unshift(
				{ name: "g", label: { en: "Where" }, is_group: true, group_key: "g" },
				{
					name: "home",
					doc_type: "CaseSearchProperty",
					label: { en: "Find an address" },
					appearance: "address",
					exclude: true,
					allow_blank_value: true,
					group_key: "g",
				},
			);
		});
		const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
		const [address, receiver] = config?.searchInputs ?? [];
		expect(address).toMatchObject({
			kind: "address",
			group: config?.searchInputGroups?.[0].uuid,
			allowBlank: true,
		});
		expect(
			promptsOf(exportedBody(doc)).find((prompt) => prompt.name === "home"),
		).toMatchObject({
			appearance: "address",
			allow_blank_value: true,
		});
		expect(receiver).toMatchObject({
			group: address?.group,
			addressReceiver: {
				kind: "address",
				source: address?.uuid,
				parts: ["city"],
			},
		});
	});

	it("keeps the shared subscription when a text receiver becomes a lookup choice", async () => {
		const { doc } = await documentOf(sharedAddress);
		const module = doc.modules[doc.moduleOrder[0]];
		const config = module.caseListConfig;
		if (!config) throw new Error("Expected Search fields.");
		const [picker, first, second, ...rest] = config.searchInputs;
		if (
			!isVisibleSearchInput(first) ||
			!isVisibleSearchInput(second) ||
			first.type !== "text" ||
			second.type !== "text"
		)
			throw new Error("Expected text receivers.");
		for (const receiver of [first, second])
			expect(receiver.addressReceiver).toEqual({
				kind: "address",
				source: picker.uuid,
				parts: ["region"],
			});
		expect(searchAddressReceiverCompatibility(module, module.uuid)).toEqual([]);
		const tableId = "01890000-0000-7000-8000-000000000301" as LookupTableId;
		const columnId = "01890000-0000-7000-8000-000000000302" as LookupColumnId;
		const errors = searchAddressReceiverCompatibility(
			{
				...module,
				caseListConfig: {
					...config,
					searchInputs: [
						picker,
						first,
						{
							kind: "simple",
							uuid: second.uuid,
							name: second.name,
							label: second.label,
							property: second.name,
							type: "multi-select",
							addressReceiver: second.addressReceiver,
							options: {
								kind: "lookup",
								tableId,
								valueColumnId: columnId,
								labelColumnId: columnId,
							},
						},
						...rest,
					],
				},
			},
			module.uuid,
		);
		expect(errors).toEqual([]);
	});

	it("keeps a field's unmatched heading key and its siblings' membership on Android", async () => {
		const body = exportedBody(
			produce(PROMPTS, (draft) => {
				draft.appSettings.runsOnlyOn = "android";
			}),
		);
		const prompts = promptsOf(body);
		for (const prompt of prompts) prompt.group_key = "g";
		prompts[0].group_key = "unknown_heading";
		prompts.unshift({
			name: "g",
			label: { en: "Group" },
			is_group: true,
			group_key: "g",
		});
		const outcome = readHqApp(await inputFor(body), { claims: "full" });
		if (outcome.kind !== "read") throw new Error(JSON.stringify(outcome));
		const doc = outcome.draft.doc;
		const list = doc.modules[doc.moduleOrder[0]].caseListConfig;
		expect(list?.searchInputGroups).toHaveLength(1);
		expect(list?.searchInputs[0]).toMatchObject({
			name: "case_name",
			savedGroupKey: "unknown_heading",
		});
		expect(list?.searchInputs[0]).not.toHaveProperty("group");
		for (const input of list?.searchInputs.slice(1) ?? []) {
			expect(input.group).toBe(list?.searchInputGroups?.[0].uuid);
		}
		expect(unavailableUses(doc, ["web-apps"])).toContainEqual(
			expect.objectContaining({ feature: "search-unmatched-heading" }),
		);
		expect(unavailableUses(doc, ["android"])).not.toContainEqual(
			expect.objectContaining({ feature: "search-unmatched-heading" }),
		);
		const emitted = promptsOf(exportedBody(doc));
		expect(emitted.map(({ name, group_key }) => [name, group_key])).toEqual([
			["group_header_0", "group_header_0"],
			["case_name", "unknown_heading"],
			...prompts.slice(2).map(({ name }) => [name, "group_header_0"]),
		]);
	});

	it("keeps every member and the explicitly blank wording of an unnamed group", async () => {
		const body = exportedBody(PROMPTS);
		const prompts = promptsOf(body);
		for (const prompt of prompts) prompt.group_key = "g";
		prompts.unshift({
			name: "g",
			label: { en: "" },
			is_group: true,
			group_key: "g",
		});
		const outcome = readHqApp(await inputFor(body), { claims: "full" });
		if (outcome.kind !== "read") throw new Error(JSON.stringify(outcome));
		const emitted = promptsOf(exportedBody(outcome.draft.doc));
		expect(emitted[0]).toMatchObject({
			name: "group_header_0",
			label: { en: "" },
			is_group: true,
		});
		expect(emitted.slice(1).map((row) => [row.name, row.group_key])).toEqual(
			prompts.slice(1).map((row) => [row.name, "group_header_0"]),
		);
	});

	// The filter keyed by a plain property is a finding of its own, and its value stands under it.
	it("for a name a default filter shares is its one finding, beside the filter's own", async () => {
		expect(
			await account((body) => {
				const modules = body.modules as JsonObject[];
				const config = modules[0]?.search_config as JsonObject;
				(config.default_properties as JsonObject[]).push({
					property: "case_name",
					defaultValue: "'Ana'",
				});
			}),
		).toEqual([
			[
				`${S}a-default-filter-and-a-search-property-sharing-one-name`,
				"search",
				"case_name",
			],
		]);
	});

	// Over a table the project space holds, a column the table lacks is one finding, and a table
	// the reading was not told of is handed to project data's rules, which settle it, with no
	// finding of the reader's beside it: the field's read of the table and each filter row of its
	// search, which waits on the field, are handed off together.
	describe("over a lookup table", () => {
		const withTable = (input: ReaderInputOf): ReaderInputOf => ({
			...input,
			lookup: {
				...input.lookup,
				table: (tag) =>
					tag === "t"
						? {
								tableId:
									"01890000-0000-7000-8000-000000000301" as LookupTableId,
								column: (name) =>
									name === "code"
										? ("01890000-0000-7000-8000-000000000302" as LookupColumnId)
										: undefined,
							}
						: undefined,
			},
		});
		// The table `t` as project data defines it, for a reading that binds its reads.
		const TABLE_T = {
			id: "01890000-0000-7000-8000-000000000301" as LookupTableId,
			name: "T",
			tag: "t",
			columns: [
				{
					id: "01890000-0000-7000-8000-000000000302" as LookupColumnId,
					wireName: "code",
					label: "Code",
					dataType: "text" as const,
				},
			],
		};
		const overTable = (body: JsonObject) => {
			const prompt = first(body);
			prompt.input_ = "select1";
			prompt.itemset = TABLE;
		};

		it("keeps the positions and values of the worker's session context choices", async () => {
			const source =
				"instance('commcaresession')/session/context/*[position() = 3 or position() = 4]";
			const body = exportedBody(PROMPTS);
			overTable(body);
			first(body).itemset = {
				...TABLE,
				nodeset: source,
				label: ".",
				value: ".",
				sort: ".",
			};
			const told = withTable(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			const outcome = readHqApp({
				...told,
				lookup: {
					...told.lookup,
					definitions: new Map([[TABLE_T.id, TABLE_T]]),
				},
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const { doc } = outcome.draft;
			const moduleUuid = doc.moduleOrder[0];
			const prompt = doc.modules[moduleUuid].caseListConfig?.searchInputs[0];
			if (prompt === undefined || !isSelectSearchInput(prompt))
				throw new Error("A visible choice is required.");
			expect(prompt.options).toMatchObject({
				kind: "query",
				rows: {
					kind: "filtered-nodes",
					of: { kind: "term", term: { kind: "session-context-nodes" } },
				},
			});
			expect(
				resolveSearchInputChoices(
					prompt,
					{
						context: {
							userid: "worker-id",
							username: "builder",
							drift: "0",
							appversion: "24",
							deviceid: "device",
						},
						user: {},
						userPropertySlugs: {},
					},
					{ doc, moduleUuid },
				),
			).toMatchObject([
				{ label: "builder", value: "builder" },
				{ label: "worker-id", value: "worker-id" },
			]);
		});

		// HQ's build writes the stored `input_` over the `input="address"` an address appearance
		// gives, and no appearance, so the suite holds the selection alone; HQ's Case List page shows
		// an address field over it, which only an app's source can hold beside a selection.
		it.each(["select1", "select"])(
			"reads an address appearance beside a %s as the selection HQ's build writes",
			async (widget) => {
				const read = async (address: boolean) => {
					const body = exportedBody(PROMPTS);
					overTable(body);
					const prompt = first(body);
					prompt.input_ = widget;
					prompt.itemset = { ...TABLE, label: "code", sort: "code" };
					if (address) prompt.appearance = "address";
					const told = withTable(await inputFor(body));
					const outcome = readHqApp({
						...told,
						lookup: {
							...told.lookup,
							definitions: new Map([[TABLE_T.id, TABLE_T]]),
						},
					});
					expect(outcome.defects).toEqual([]);
					if (outcome.kind !== "read")
						throw new Error(JSON.stringify(outcome.findings));
					return outcome.draft;
				};
				const plain = await read(false);
				const under = await read(true);
				expect(under.doc).toEqual(plain.doc);
				expect(
					under.facts.sameStateRewrites.map(
						(one) => [one.entry, one.path, one.register] as const,
					),
				).toContainEqual([
					`${S}appearance-address-beside-an-input-hq-s-build-writes-over-it`,
					"/modules/0/search_config/properties/0/appearance",
					"list-settings-respelled",
				]);
			},
		);

		// HQ's build writes a barcode appearance beside the stored `input_`, and no runtime reads it
		// there: Android draws its scanner only on a prompt with no `input`
		// (`QueryRequestUiController.kt::setUpBarCodeScanButton`), and Web Apps receives no prompt
		// appearance. HQ's Case List page shows the input type over it.
		it.each(["select1", "select", "checkbox"])(
			"reads a barcode appearance beside a %s as the field its input type gives",
			async (widget) => {
				const read = async (barcode: boolean) => {
					const body = exportedBody(PROMPTS);
					overTable(body);
					const prompt = first(body);
					prompt.input_ = widget;
					prompt.itemset = { ...TABLE, label: "code", sort: "code" };
					if (barcode) prompt.appearance = "barcode_scan";
					const told = withTable(await inputFor(body));
					const outcome = readHqApp({
						...told,
						lookup: {
							...told.lookup,
							definitions: new Map([[TABLE_T.id, TABLE_T]]),
						},
					});
					expect(outcome.defects).toEqual([]);
					if (outcome.kind !== "read")
						throw new Error(JSON.stringify(outcome.findings));
					return outcome.draft;
				};
				const plain = await read(false);
				const under = await read(true);
				expect(under.doc).toEqual(plain.doc);
				expect(
					under.facts.sameStateRewrites.map(
						(one) => [one.entry, one.path, one.register] as const,
					),
				).toContainEqual([
					`${S}appearance-barcode-scan-beside-an-input-type`,
					"/modules/0/search_config/properties/0/appearance",
					"list-settings-respelled",
				]);
			},
		);

		it("binds both fields sharing an address subscription that includes a lookup choice", async () => {
			const body = exportedBody(PROMPTS);
			overTable(body);
			promptsOf(body)[0].input_ = "select";
			promptsOf(body)[0].itemset = { ...TABLE, label: "code", sort: "code" };
			sharedAddress(body);
			const told = withTable(await inputFor(body));
			const outcome = readHqApp({
				...told,
				lookup: {
					...told.lookup,
					definitions: new Map([[TABLE_T.id, TABLE_T]]),
				},
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = outcome.draft.doc;
			const fields =
				doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
			const home = fields.find((f) => f.name === "home");
			expect(home?.kind).toBe("address");
			for (const prompt of promptsOf(body).slice(1, 3)) {
				expect(fields.find((f) => f.name === prompt.name)).toMatchObject({
					addressReceiver: {
						kind: "address",
						source: home?.uuid,
						parts: ["region"],
					},
				});
			}
		});

		it.each(["", "address"])(
			"reads a lookup checkbox even with a stored %s appearance",
			async (appearance) => {
				const body = exportedBody(PROMPTS);
				const prompt = first(body);
				prompt.input_ = "checkbox";
				prompt.appearance = appearance;
				prompt.itemset = {
					...TABLE,
					label: "code",
					value: "code",
					sort: "code",
				};
				const told = withTable(await inputFor(body));
				const outcome = readHqApp({
					...told,
					lookup: {
						...told.lookup,
						definitions: new Map([[TABLE_T.id, TABLE_T]]),
					},
				});
				expect(outcome.defects).toEqual([]);
				if (outcome.kind !== "read")
					throw new Error(JSON.stringify(outcome.findings));
				const doc = outcome.draft.doc;
				expect(
					doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0],
				).toMatchObject({
					type: "checkboxes",
					name: "case_name",
					options: {
						kind: "lookup",
						tableId: TABLE_T.id,
						valueColumnId: TABLE_T.columns[0].id,
						labelColumnId: TABLE_T.columns[0].id,
					},
				});
			},
		);

		// A ref to a column the table lacks reads blank for every choice on a device: a read of what
		// is not there, the expression entry's own finding, once for the field.
		const MISSING =
			"expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant";
		for (const [title, refs] of [
			["a label column", { label: "name" }],
			["a value column", { label: "code", value: "name" }],
			["a sort column", { label: "code", sort: "rank" }],
			["a label and a value column", { label: "name", value: "kind" }],
		] as const)
			it(`${title} the table lacks is one finding`, async () => {
				const body = exportedBody(PROMPTS);
				overTable(body);
				first(body).itemset = { ...TABLE, ...refs };
				const outcome = readHqApp(withTable(await inputFor(body)));
				expect(outcome.defects).toEqual([]);
				if (outcome.kind !== "account") throw new Error("read with no finding");
				expect(
					outcome.findings.map((one) => [
						one.code,
						one.place.kind,
						one.detail.name,
						one.detail.reason,
					]),
				).toEqual([[MISSING, "search", "case_name", "parse:unknown-column"]]);
			});

		it.each([
			["same search request", "instance((('item-list:t')))"],
			["form entry", "instance((('item-list:t')))"],
			["same search request", "instance ('item-list:t')"],
			["form entry", "instance ('item-list:t')"],
		] as const)(
			"uses the declaration from the %s to resolve %s",
			async (source, read) => {
				const body = exportedBody(PROMPTS);
				const firstPrompt = first(body);
				firstPrompt.input_ = "select1";
				firstPrompt.itemset = {
					...itemset("item-list:t", `${read}/t_list/t`, "code"),
					sort: "code",
				};
				const conventional = "count(instance('item-list:t')/t_list/t) > 0";
				if (source === "same search request") {
					const second = promptsOf(body)[1] as JsonObject;
					second.input_ = "select1";
					second.itemset = {
						...itemset(
							"item-list:t",
							"instance('item-list:t')/t_list/t",
							"code",
						),
						sort: "code",
					};
				} else {
					const form = (
						(body.modules as JsonObject[])[0].forms as JsonObject[]
					)[0];
					form.form_filter = conventional;
				}
				const input = withTable(await inputFor(body));
				const outcome = readHqApp({
					...input,
					lookup: {
						...input.lookup,
						definitions: new Map([[TABLE_T.id, TABLE_T]]),
					},
				});
				expect(outcome.defects).toEqual([]);
				if (source === "same search request")
					expect(outcome.kind === "account" ? outcome.findings : []).toEqual(
						[],
					);
				else
					expect(
						outcome.kind === "account" &&
							outcome.findings.map((entry) => entry.code),
					).toContain(
						"expressions-and-data/lookup-table-instance-undiscovered-in-suite",
					);
			},
		);

		it.each([
			["instance(&apos;item-list:t&apos;)", true],
			["instan&#99;e(&#x27;item-list:t&#x27;)", true],
			["instance(&amp;apos;item-list:t&amp;apos;)", false],
		] as const)(
			"scans one HTML unescape of a sibling's literal %s while the worker executes its original text",
			async (hint, found) => {
				const body = exportedBody(PROMPTS);
				first(body).input_ = "select1";
				first(body).itemset = {
					...itemset(
						"item-list:t",
						"instance((('item-list:t')))/t_list/t",
						"code",
					),
					sort: "code",
				};
				const rule = promptsOf(body)[1].required as JsonObject;
				rule.test = `${rule.test} or "${hint}" = "plain"`;
				const read = async (source: JsonObject) => {
					const input = withTable(
						await inputFor(source, { recordDialect: recordDialectRoundTrip }),
					);
					return readHqApp({
						...input,
						lookup: {
							...input.lookup,
							definitions: new Map([[TABLE_T.id, TABLE_T]]),
						},
					});
				};
				const outcome = await read(body);
				expect(outcome.defects).toEqual([]);
				if (found) {
					if (outcome.kind !== "read")
						throw new Error(JSON.stringify(outcome.findings));
					const { doc } = outcome.draft;
					const condition =
						doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[1];
					expect(condition).toMatchObject({
						required: {
							when: {
								kind: "or",
								clauses: expect.arrayContaining([
									expect.objectContaining({
										kind: "eq",
										left: {
											kind: "term",
											term: { kind: "literal", value: hint },
										},
									}),
								]),
							},
						},
					});
					const published = exportedBody(doc, {
						expand: { lookupNaming: lookupWireNaming([TABLE_T]) },
					});
					const test = (promptsOf(published)[1].required as JsonObject).test;
					expect(test).toContain("concat(");
					expect(test).not.toContain(hint);
					const fresh = await read(published);
					expect(fresh.defects).toEqual([]);
					if (fresh.kind !== "read")
						throw new Error(JSON.stringify(fresh.findings));
				} else {
					if (outcome.kind !== "account")
						throw new Error("missing source rule refusal");
					expect(outcome.findings.map((x) => x.code)).toEqual([
						"expressions-and-data/lookup-table-instance-undiscovered-in-suite",
					]);
				}
			},
		);

		it.each(["required", "validation"])(
			"keeps a table read used only in a %s test across publish",
			async (slot) => {
				const body = exportedBody(PROMPTS);
				const search = promptsOf(body)[1];
				const test = "count(instance('item-list:t')/t_list/t) > 0";
				const assertion = { test, text: { en: "Choose a code" } };
				if (slot === "required") search.required = assertion;
				else search.validations = [assertion];
				const read = async (source: JsonObject) => {
					const told = withTable(
						await inputFor(source, { recordDialect: recordDialectRoundTrip }),
					);
					const outcome = readHqApp({
						...told,
						lookup: {
							...told.lookup,
							definitions: new Map([[TABLE_T.id, TABLE_T]]),
						},
					});
					expect(outcome.defects).toEqual([]);
					if (outcome.kind !== "read")
						throw new Error(JSON.stringify(outcome.findings));
					const { doc } = outcome.draft;
					const input =
						doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[1];
					expect(input).toMatchObject({
						[slot]: {
							message: assertion.text.en,
							[slot === "required" ? "when" : "rule"]: {
								kind: "gt",
								left: {
									kind: "count",
									via: { kind: "table-rows", tableId: TABLE_T.id },
								},
							},
						},
					});
					return doc;
				};
				const published = exportedBody(await read(body), {
					expand: { lookupNaming: lookupWireNaming([TABLE_T]) },
				});
				const prompt = promptsOf(published)[1];
				expect(
					slot === "required"
						? prompt.required
						: (prompt.validations as JsonObject[])[0],
				).toMatchObject(assertion);
				await read(published);
			},
		);

		async function readDeviceFilterValue(read: string) {
			const body = exportedBody(PROMPTS);
			const config = (body.modules as JsonObject[])[0]
				?.search_config as JsonObject;
			(config.default_properties as JsonObject[]).push({
				property: "_xpath_query",
				doc_type: "DefaultCaseSearchProperty",
				defaultValue: `concat("case_name = '", ${read}, "'")`,
			});
			const told = withTable(await inputFor(body));
			const outcome = readHqApp({
				...told,
				lookup: {
					...told.lookup,
					definitions: new Map([[TABLE_T.id, TABLE_T]]),
				},
			});
			expect(outcome.defects).toEqual([]);
			return outcome;
		}

		it("keeps the first lookup cell in a Search filter and emits its guards", async () => {
			const outcome = await readDeviceFilterValue(
				"instance('item-list:t')/t_list/t[1]/code",
			);
			if (outcome.kind !== "read")
				throw new Error(
					`Expected the filter to read: ${JSON.stringify(outcome.findings)}`,
				);
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			const filter = menu.caseListConfig?.searchCondition;
			expect(filter).toMatchObject({
				kind: "eq",
				right: {
					kind: "table-lookup",
					tableId: TABLE_T.id,
					resultColumnId: TABLE_T.columns[0].id,
				},
			});
			expect(outcome.draft.facts.rewrites).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: "search-value-guards" }),
				]),
			);
		});

		it.each(["string-length", "upper-case", "lower-case"])(
			"holds %s around a lookup value used in a Search request",
			async (fn) => {
				const outcome = await readDeviceFilterValue(
					`${fn}(instance('item-list:t')/t_list/t[1]/code)`,
				);
				if (outcome.kind !== "read")
					throw new Error(JSON.stringify(outcome.findings));
				const { doc } = outcome.draft;
				const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
				expect(config?.searchCondition).toMatchObject({
					kind: "eq",
					right: {
						kind: "call",
						fn,
						args: [{ kind: "table-lookup", tableId: TABLE_T.id }],
					},
				});
			},
		);

		it("counts all physical lookup rows selected by a wildcard before sending Search", async () => {
			const outcome = await readDeviceFilterValue(
				"count(instance('item-list:t')/t_list/*)",
			);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const { doc } = outcome.draft;
			const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
			expect(config?.searchCondition).toMatchObject({
				kind: "eq",
				right: {
					kind: "count",
					via: { kind: "table-rows", tableId: TABLE_T.id, anyChildRow: true },
				},
			});
		});

		// A lookup list holds only its rows, so `*` and the tag read the same
		// rows on a device; the reading keeps the spelling it was given.
		it.each([
			"instance('item-list:t')/t_list/*[1]/code",
			"instance('item-list:t')/t_list/*[code = 'a'][1]/code",
		])(
			"publishes the wildcard of the first-row lookup %s before sending Search",
			async (read) => {
				const outcome = await readDeviceFilterValue(read);
				if (outcome.kind !== "read")
					throw new Error(JSON.stringify(outcome.findings));
				const body = exportedBody(outcome.draft.doc, {
					expand: { lookupNaming: lookupWireNaming([TABLE_T]) },
				});
				const config = (body.modules as JsonObject[])[0]
					?.search_config as JsonObject;
				const query = (config.default_properties as JsonObject[]).find(
					(row) => row.property === "_xpath_query",
				);
				expect(query?.defaultValue).toEqual(expect.stringContaining(read));
			},
		);

		it("keeps the first restored case name across types as a Search filter value", async () => {
			const read = "instance('casedb')/casedb/case[1]/case_name";
			const outcome = await readDeviceFilterValue(read);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const { doc, facts } = outcome.draft;
			const menu = doc.modules[doc.moduleOrder[0]];
			expect(menu.caseListConfig?.searchCondition).toMatchObject({
				kind: "eq",
				right: { kind: "project", of: { kind: "cases", source: "casedb" } },
			});
			const config = (exportedBody(doc).modules as JsonObject[])[0]
				?.search_config as JsonObject;
			expect(config.default_properties).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						property: "_xpath_query",
						defaultValue: expect.stringContaining(read),
					}),
				]),
			);
			expect(facts.rewrites).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: "search-value-guards" }),
				]),
			);
		});

		// Neither runtime reads `instance_id`: HQ's build writes the nodeset alone and declares each
		// instance it reads, so the field is the table its nodeset reads, whatever the instance
		// names, and the first publish names that table.
		const INSTANCE = `${S}itemset-without-the-item-list-its-instance-id-names`;
		const readTold = async (edit: (body: JsonObject) => void) => {
			const body = exportedBody(PROMPTS);
			overTable(body);
			first(body).itemset = { ...TABLE, label: "code", sort: "code" };
			edit(body);
			const told = withTable(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			const outcome = readHqApp({
				...told,
				lookup: {
					...told.lookup,
					definitions: new Map([[TABLE_T.id, TABLE_T]]),
				},
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			return {
				doc: outcome.draft.doc,
				respelled: outcome.draft.facts.sameStateRewrites.map(
					(one) => [one.entry, one.path, one.register] as const,
				),
			};
		};
		const missingBinding = `${S}itemset-nodeset-other-than-a-table-s-item-list`;
		const groups = {
			nodeset: "instance('groups')/groups/group",
			label: "name",
			value: "@id",
			sort: "name",
		};
		it("names a missing set of choices at the Search field", async () => {
			const findings = await account((body) => {
				first(body).input_ = "select1";
				delete first(body).itemset;
			});
			expect(findings).toEqual([[missingBinding, "search", "case_name"]]);
		});
		it("hands an untold editor table to Project data even for worker groups", async () => {
			const body = exportedBody(PROMPTS);
			overTable(body);
			first(body).itemset = { ...groups, instance_id: "item-list:t" };
			const outcome = readHqApp(await inputFor(body));
			expect(outcome.defects).toEqual([]);
			expect(outcome.kind).toBe("read");
			expect(
				outcome.claims.handOffs
					.filter(({ key }) => key.startsWith("schema:Itemset."))
					.map(({ to, subject, key }) => [to, subject, key]),
			).toEqual(
				["instance_id", "nodeset", "label", "value", "sort"].map((part) => [
					"lookup-table-read",
					"t",
					`schema:Itemset.${part}`,
				]),
			);
		});
		it.each([
			["select1", "group"],
			["select", "group"],
			["checkbox", "group"],
			["select1", "*"],
		])(
			"keeps a %s over each worker's groups (%s) only with an editor table",
			async (widget, row) => {
				const edit = (body: JsonObject, known: boolean) => {
					first(body).input_ = widget;
					first(body).itemset = {
						...groups,
						nodeset: `instance('groups')/groups/${row}`,
						...(known && { instance_id: "item-list:t" }),
					};
				};
				expect(await account((body) => edit(body, false))).toEqual([
					[missingBinding, "search", "case_name"],
				]);
				const { doc, respelled } = await readTold((body) => edit(body, true));
				expect(respelled).not.toContainEqual(
					expect.arrayContaining([INSTANCE]),
				);
				const moduleUuid = doc.moduleOrder[0];
				const field = doc.modules[moduleUuid].caseListConfig?.searchInputs[0];
				if (field === undefined || !isSelectSearchInput(field))
					throw new Error("The worker's choice is missing.");
				expect(field.options).toMatchObject({
					kind: "query",
					tableId: TABLE_T.id,
					rows: {
						kind: "worker-groups",
						...(row === "*" && { anyChildRow: true }),
						where: [],
					},
				});
				const choices = (
					workerGroups: { id: string; name: string; details: [] }[],
					prompt = field,
				) =>
					resolveSearchInputChoices(
						prompt,
						{
							context: {
								userid: "worker-id",
								username: "builder",
								drift: "0",
								appversion: "24",
								deviceid: "device",
							},
							user: {},
							userPropertySlugs: {},
						},
						{
							doc,
							moduleUuid,
							caseDatabase: { rows: [], indices: [], workerGroups },
						},
					);
				expect(
					choices([
						{ id: "a", name: "West", details: [] },
						{ id: "b", name: "East", details: [] },
					]),
				).toMatchObject([
					{ label: "East", value: "b" },
					{ label: "West", value: "a" },
				]);
				// Core rejects a path with no child in the fixture. A valid
				// path whose filter narrows to zero rows is a different case.
				expect(readPreviewScreen(() => choices([]))).toMatchObject({
					kind: "refused",
					refusal: { reason: { kind: "empty-instance", instanceId: "groups" } },
				});
				if (
					field.options.kind !== "query" ||
					field.options.rows.kind !== "worker-groups"
				)
					throw new Error("Missing group query.");
				expect(
					choices([{ id: "a", name: "West", details: [] }], {
						...field,
						options: {
							...field.options,
							rows: { ...field.options.rows, where: [{ kind: "match-none" }] },
						},
					}),
				).toEqual([]);
			},
		);
		it("does not infer the editor table from a predicate or projection", async () => {
			const findings = await account((body) => {
				overTable(body);
				first(body).itemset = {
					...groups,
					nodeset: `${groups.nodeset}[count(${TABLE.nodeset}) > 0]`,
					sort: `${TABLE.nodeset}[1]/code`,
				};
			});
			expect(findings).toEqual([[missingBinding, "search", "case_name"]]);
		});
		it.each(["nodeset", "label", "value", "sort"])(
			"does not invent a missing %s on ordinary table choices",
			async (key) => {
				const findings = await account((body) => {
					overTable(body);
					const binding: JsonObject = { ...TABLE };
					delete binding[key];
					first(body).itemset = binding;
				});
				expect(findings).toEqual([[missingBinding, "search", "case_name"]]);
			},
		);
		it.each([
			["instance('item-list:t')/t_list/*", "code"],
			["instance('item-list:t')/t_list/t/code", "."],
		])(
			"recovers the editor table from %s and keeps the worker paths",
			async (nodeset, path) => {
				const read = (instance: string | undefined) =>
					readTold((body) => {
						first(body).itemset = {
							nodeset,
							label: path,
							value: path,
							sort: path,
							...(instance !== undefined && { instance_id: instance }),
						};
					});
				const named = await read("item-list:t");
				const { doc } = named;
				expect(
					doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0],
				).toMatchObject({
					options: { kind: "query", tableId: TABLE_T.id },
				});
				expect(named.respelled).not.toContainEqual(
					expect.arrayContaining([INSTANCE]),
				);
				for (const instance of [undefined, ""]) {
					const recovered = await read(instance);
					expect(recovered.doc).toEqual(named.doc);
					expect(recovered.respelled).toContainEqual([
						INSTANCE,
						"/modules/0/search_config/properties/0/itemset/instance_id",
						"list-settings-respelled",
					]);
				}
			},
		);
		it.each([
			[
				"names no instance",
				(itemset: JsonObject) => delete itemset.instance_id,
			],
			[
				"names a blank instance",
				(itemset: JsonObject) => {
					itemset.instance_id = "";
				},
			],
			[
				"names another table's instance",
				(itemset: JsonObject) => {
					itemset.instance_id = "item-list:u";
				},
			],
		])(
			"choices whose itemset %s read as the table the nodeset reads",
			async (_title, edit) => {
				const named = await readTold(() => {});
				const other = await readTold((body) =>
					edit(first(body).itemset as JsonObject),
				);
				expect(other.doc).toEqual(named.doc);
				expect(named.respelled).not.toContainEqual(
					expect.arrayContaining([INSTANCE]),
				);
				expect(other.respelled).toContainEqual([
					INSTANCE,
					"/modules/0/search_config/properties/0/itemset/instance_id",
					"list-settings-respelled",
				]);
			},
		);

		// A hidden `owner_id` prompt an address picker fills, searching for blank. Web Apps ticks the
		// model of every prompt whose receive topic is the picker's name when the worker ticks the
		// picker's own box (`query.js::toggleBlankSearch`), and sends what each prompt's drawn box shows
		// (`getEncodedValue`); a prompt with choices draws again after each answer Formplayer checks
		// (`notifyFieldChange`), a hidden text prompt never does. So the text owner sends its value
		// alone, and the choice owner sends a blank beside it, which HQ refuses beside an owner
		// (`SearchCriteria._validate_multiple_terms`); the Web Apps walk
		// `test_address_blank_reaches_a_hidden_owner_only_when_its_choices_redraw` shows both. The
		// reader and the gate give one verdict (`hiddenSearchFieldSendsBlank`).
		describe("a hidden owner an address picker fills, searching for blank", () => {
			const OWNER = `${S}allow-blank-value-on-a-prompt-named-owner-id`;
			const ownerFilled = (
				body: JsonObject,
				receive: string,
				choices: boolean,
				pickerBox = true,
			) => {
				renameFirst(body, "owner_id");
				Object.assign(first(body), {
					hidden: true,
					allow_blank_value: true,
					receiver_expression: receive,
					required: { doc_type: "Assertion", test: null, text: {} },
					validations: [],
					...(choices && {
						input_: "select1",
						itemset: { ...TABLE, label: "code", sort: "code" },
					}),
				});
				promptsOf(body).push({
					name: "home",
					doc_type: "CaseSearchProperty",
					label: { en: "Find an address" },
					appearance: "address",
					exclude: true,
					...(pickerBox && { allow_blank_value: true }),
				});
				return body;
			};
			const readTold = async (body: JsonObject) => {
				const told = withTable(await inputFor(body));
				const outcome = readHqApp({
					...told,
					lookup: {
						...told.lookup,
						definitions: new Map([[TABLE_T.id, TABLE_T]]),
					},
				});
				expect(outcome.defects).toEqual([]);
				return outcome;
			};
			const fieldsOf = (doc: BlueprintDoc) =>
				doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
			const blankRefusals = (doc: BlueprintDoc) =>
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
					(error) =>
						error.code === "CASE_LIST_SEARCH_FOR_BLANK_NEEDS_OWN_PROPERTY",
				);
			/** The document with the picker's own box turned on, as an author would. */
			const withPickerBox = (doc: BlueprintDoc) => {
				const moduleUuid = doc.moduleOrder[0];
				const picker = fieldsOf(doc).find((one) => one.kind === "address");
				if (picker?.kind !== "address") throw new Error("Expected the picker");
				return appliedBatch(doc, [
					{
						kind: "updateSearchInput",
						moduleUuid,
						uuid: picker.uuid,
						searchInput: { ...picker, allowBlank: true },
					},
				]).doc;
			};

			it.each([
				["home-region", "address"],
				["home-landmark", "address-clear"],
				["home.area-region", "address-events"],
			] as const)(
				"holds a text owner receiving %s, which never sends the blank, and the gate admits it",
				async (receive, kind) => {
					const body = ownerFilled(exportedBody(PROMPTS), receive, false);
					const outcome = readHqApp(await inputFor(body));
					expect(outcome.defects).toEqual([]);
					if (outcome.kind !== "read")
						throw new Error(JSON.stringify(outcome.findings));
					const doc = outcome.draft.doc;
					expect(
						fieldsOf(doc).find((one) => one.name === "owner_id"),
					).toMatchObject({
						kind: "simple",
						type: "text",
						hidden: true,
						allowBlank: true,
						addressReceiver: { kind },
					});
					expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
					// What Nova writes back, Nova reads the same way.
					const published = exportedBody(doc);
					expect(
						promptsOf(published).find((one) => one.name === "owner_id"),
					).toMatchObject({
						hidden: true,
						allow_blank_value: true,
						receiver_expression: receive,
					});
					const again = readHqApp(await inputFor(published));
					expect(again.defects).toEqual([]);
					if (again.kind !== "read")
						throw new Error(JSON.stringify(again.findings));
					expect(
						fieldsOf(again.draft.doc).find((one) => one.name === "owner_id"),
					).toMatchObject({ hidden: true, allowBlank: true });
				},
			);

			it("refuses a choice owner a shown picker's box ticks, as the gate refuses that document", async () => {
				const outcome = await readTold(
					ownerFilled(exportedBody(PROMPTS), "home-region", true),
				);
				if (outcome.kind !== "account")
					throw new Error("The owner read to a document, with no finding.");
				expect(
					outcome.findings.map((one) => [
						one.code,
						one.place.kind,
						one.detail.name,
					]),
				).toEqual([[OWNER, "search", "owner_id"]]);
				// The same document, reached by reading it with the picker's box off and turning the
				// box on, is the gate's to refuse.
				const boxless = await readTold(
					ownerFilled(exportedBody(PROMPTS), "home-region", true, false),
				);
				if (boxless.kind !== "read")
					throw new Error(JSON.stringify(boxless.findings));
				expect(blankRefusals(withPickerBox(boxless.draft.doc))).toEqual([
					expect.objectContaining({
						details: expect.objectContaining({
							inputName: "owner_id",
							blankPicker: "Find an address",
						}),
					}),
				]);
			});

			// A project search receives each answer under the field's name, and CommCare HQ checks
			// every value of the request before the project search runs
			// (`case_search/models.py::extract_search_request_config`), so the owner of a project search
			// refuses a blank beside it exactly as the menu's own search does. The reader and the gate
			// give one verdict there too (`projectParameterBlankRefusal`).
			describe("on a project search", () => {
				// The fixture's own case filter counts cases, which a project search's request can't
				// carry, so the project search has none. Its other fields keep their conditions, the
				// status check as Nova publishes it on a project search: Nova's guard on that field
				// stands only where the menu's own query quotes its answer
				// (`toldGuardChecks.test.ts`).
				const onProject = (body: JsonObject) => {
					const modules = body.modules as JsonObject[];
					Object.assign(modules[0]?.search_config as JsonObject, {
						case_search_endpoint_id: 17,
						default_properties: [],
					});
					third(body).validations = [
						{
							test: "regex(if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = 'status'], ''), '^[a-z]+$')",
							text: {
								en: "Use lowercase letters only.",
								es: "Use solo letras minúsculas.",
							},
						},
					];
					return body;
				};
				const owner = (doc: BlueprintDoc) =>
					fieldsOf(doc).find((one) => one.name === "owner_id");

				it("refuses a choice owner a shown picker's box ticks, as the gate refuses that document", async () => {
					const outcome = await readTold(
						onProject(ownerFilled(exportedBody(PROMPTS), "home-region", true)),
					);
					if (outcome.kind !== "account")
						throw new Error("The owner read to a document, with no finding.");
					expect(
						outcome.findings.map((one) => [one.code, one.detail.name]),
					).toEqual([[OWNER, "owner_id"]]);
					const boxless = await readTold(
						onProject(
							ownerFilled(exportedBody(PROMPTS), "home-region", true, false),
						),
					);
					if (boxless.kind !== "read")
						throw new Error(JSON.stringify(boxless.findings));
					expect(owner(boxless.draft.doc)).toMatchObject({
						kind: "parameter",
						type: "select",
						hidden: true,
						allowBlank: true,
						sendAnswer: true,
					});
					expect(blankRefusals(boxless.draft.doc)).toEqual([]);
					expect(blankRefusals(withPickerBox(boxless.draft.doc))).toEqual([
						expect.objectContaining({
							details: expect.objectContaining({
								inputName: "owner_id",
								blankPicker: "Find an address",
							}),
						}),
					]);
				});

				it("holds a text owner, which never sends the blank, and the gate admits it", async () => {
					const outcome = readHqApp(
						await inputFor(
							onProject(
								ownerFilled(exportedBody(PROMPTS), "home-region", false),
							),
						),
					);
					expect(outcome.defects).toEqual([]);
					if (outcome.kind !== "read")
						throw new Error(JSON.stringify(outcome.findings));
					// A hidden prompt with no widget on a project search is a value it sends.
					expect(owner(outcome.draft.doc)).toMatchObject({
						kind: "hidden",
						allowBlank: true,
					});
					expect(blankRefusals(outcome.draft.doc)).toEqual([]);
				});

				it("refuses a shown owner's own box, as the gate refuses that document", async () => {
					const shown = (blank: boolean) => {
						const body = exportedBody(PROMPTS);
						renameFirst(body, "owner_id");
						Object.assign(first(body), { allow_blank_value: blank });
						return onProject(body);
					};
					const outcome = readHqApp(await inputFor(shown(true)));
					if (outcome.kind !== "account")
						throw new Error("The owner read to a document, with no finding.");
					expect(
						outcome.findings.map((one) => [one.code, one.detail.name]),
					).toEqual([[OWNER, "owner_id"]]);
					const plain = readHqApp(await inputFor(shown(false)));
					if (plain.kind !== "read")
						throw new Error(JSON.stringify(plain.findings));
					const doc = plain.draft.doc;
					const field = owner(doc);
					if (field?.kind !== "parameter")
						throw new Error("Expected the project search's owner");
					const ticked = appliedBatch(doc, [
						{
							kind: "updateSearchInput",
							moduleUuid: doc.moduleOrder[0],
							uuid: field.uuid,
							searchInput: { ...field, allowBlank: true },
						},
					]).doc;
					expect(blankRefusals(ticked)).toEqual([
						expect.objectContaining({
							details: expect.objectContaining({
								inputName: "owner_id",
								ownerFilter: "true",
							}),
						}),
					]);
				});
			});

			it("holds a choice owner whose picker offers no box, and the gate admits it", async () => {
				const outcome = await readTold(
					ownerFilled(exportedBody(PROMPTS), "home-region", true, false),
				);
				if (outcome.kind !== "read")
					throw new Error(JSON.stringify(outcome.findings));
				const doc = outcome.draft.doc;
				expect(
					fieldsOf(doc).find((one) => one.name === "owner_id"),
				).toMatchObject({
					kind: "simple",
					type: "select",
					hidden: true,
					allowBlank: true,
					addressReceiver: { kind: "address" },
				});
				expect(blankRefusals(doc)).toEqual([]);
			});
		});

		it("a table the reading was not told of is handed off, and nothing else is a finding", async () => {
			const body = exportedBody(PROMPTS);
			overTable(body);
			const outcome = readHqApp(await inputFor(body));
			expect(outcome.defects).toEqual([]);
			expect(outcome.kind).toBe("read");
			expect(
				outcome.claims.handOffs.map((one) => [one.to, one.subject, one.key]),
			).toEqual([
				["lookup-table-read", "t", "schema:Itemset.instance_id"],
				[
					"lookup-table-read",
					"t",
					"schema:DefaultCaseSearchProperty.defaultValue",
				],
			]);
		});
	});

	// Two causes in one prompt are two findings, each its own: the reading goes on past the first.
	it("for two causes in one prompt is a finding for each", async () => {
		const found = await account((body) => {
			const prompt = first(body);
			prompt.receiver_expression = "textchange";
			prompt.validations = [
				{ doc_type: "Assertion", test: "true()", text: { en: "One" } },
				{ doc_type: "Assertion", test: "true()", text: { en: "Two" } },
			];
		});
		expect(new Set(found)).toEqual(
			new Set([
				[`${S}validations-1`, "search", "case_name"],
				[
					`${S}address-subscription-prevents-web-search-from-opening`,
					"search",
					"case_name",
				],
			]),
		);
		expect(found).toHaveLength(2);
	});

	// A widget HQ's build writes no part of is no widget: a blank `input_` or `appearance` (which
	// HQ's build reads only where it holds text, `if prop.input_`, `if prop.appearance`), and an
	// address appearance beside a date range (whose `input_` HQ's build writes over the address
	// field's `input`). Each reads to the document of the field without it, the key recorded as
	// respelled, since the first publish writes it no more.
	describe("beside a widget HQ's build writes no part of", () => {
		const BLANK = `${S}a-blank-text-in-a-search-key-hq-reads-only-where-it-holds-text`;
		const UNDER = `${S}appearance-address-beside-an-input-hq-s-build-writes-over-it`;
		const AT = "/modules/0/search_config/properties/0";

		it("a blank input type and appearance read as the plain text field", async () => {
			const plain = await documentOf(() => {});
			const blank = await documentOf((body) => {
				const prompt = first(body);
				prompt.input_ = "";
				prompt.appearance = "";
			});
			expect(blank.doc).toEqual(plain.doc);
			expect(blank.respelled).toEqual(
				expect.arrayContaining([
					[BLANK, `${AT}/input_`, "list-settings-respelled"],
					[BLANK, `${AT}/appearance`, "list-settings-respelled"],
				]),
			);
		});

		// The first prompt holds a hint, which a hidden prompt shows nowhere: Web Apps hides the
		// prompt and Android shows its label alone, so the Hidden Value holds none.
		const hide = (prompt: JsonObject) => {
			delete prompt.required;
			prompt.hidden = true;
			prompt.exclude = true;
			prompt.default_value = "'north'";
		};

		it("a hidden value's hint is shown nowhere and read as nothing", async () => {
			const unhinted = await documentOf((body) => {
				const prompt = first(body);
				hide(prompt);
				delete prompt.hint;
			});
			const hinted = await documentOf((body) => hide(first(body)));
			expect(hinted.doc).toEqual(unhinted.doc);
			expect(hinted.respelled).toContainEqual([
				`${S}hint-on-a-hidden-prompt`,
				`${AT}/hint`,
				"list-settings-respelled",
			]);
		});

		it("a hidden value's blank input type and appearance are no widget", async () => {
			const hidden = await documentOf((body) => hide(first(body)));
			const blank = await documentOf((body) => {
				const prompt = first(body);
				hide(prompt);
				prompt.input_ = "";
				prompt.appearance = "";
			});
			expect(blank.doc).toEqual(hidden.doc);
		});

		// `case_name` is text in the catalog: a date range over it rides its bare key, which the
		// project space matches by the date its index reads from the text, so it reads with the
		// project space's matching; the address appearance beside it is read as nothing.
		it("an address appearance beside a date range is the date range, its requirement no address field's", async () => {
			const range = await documentOf((body) => {
				first(body).input_ = "daterange";
			});
			const under = await documentOf((body) => {
				const prompt = first(body);
				prompt.input_ = "daterange";
				prompt.appearance = "address";
			});
			expect(under.doc).toEqual(range.doc);
			const doc = range.doc;
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			expect(
				doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0],
			).toMatchObject({
				kind: "simple",
				type: "date-range",
				property: "case_name",
				matching: "project-space",
			});
			expect(under.respelled).toContainEqual([
				UNDER,
				`${AT}/appearance`,
				"list-settings-respelled",
			]);
		});

		it("an address appearance beside an excluded date range reads as that date range", async () => {
			const exclude = (prompt: JsonObject) => {
				prompt.input_ = "daterange";
				prompt.exclude = true;
			};
			const range = await documentOf((body) => exclude(first(body)));
			const under = await documentOf((body) => {
				const prompt = first(body);
				exclude(prompt);
				prompt.appearance = "address";
			});
			expect(under.doc).toEqual(range.doc);
			expect(under.respelled).toContainEqual([
				UNDER,
				`${AT}/appearance`,
				"list-settings-respelled",
			]);
		});
	});

	// HQ's build writes `receive` only for a prompt with no appearance or with a choice list
	// (`remote_requests.py::build_query_prompts`), so beside a stored appearance and no choice list
	// no runtime subscribes the value, and the field reads as it does without it.
	const UNBUILT = `${S}receiver-expression-hq-s-build-never-writes`;
	const AT = "/modules/0/search_config/properties/0";
	it.each([
		["an address field", { appearance: "address" }],
		["a barcode field", { appearance: "barcode_scan" }],
		["a field of another appearance", { appearance: "map" }],
		[
			"a date field over a stored address appearance",
			{ appearance: "address", input_: "date" },
		],
		[
			"a date field over a stored barcode appearance",
			{ appearance: "barcode_scan", input_: "date" },
		],
	] as const)(
		"for a value received on %s with no choice list is read as nothing",
		async (_title, widget) => {
			const dress = (prompt: JsonObject) => {
				delete prompt.required;
				Object.assign(prompt, widget);
			};
			const plain = await documentOf((body) => dress(first(body)));
			const received = await documentOf((body) => {
				const prompt = first(body);
				dress(prompt);
				prompt.receiver_expression = "home-region";
			});
			expect(received.doc).toEqual(plain.doc);
			expect(received.respelled).toContainEqual([
				UNBUILT,
				`${AT}/receiver_expression`,
				"list-settings-respelled",
			]);
		},
	);

	// Beside a date or date range input no runtime reads a barcode appearance, with or without a
	// received value HQ's build leaves out, and the field reads as the date field alone.
	it.each(["date", "daterange"])(
		"reads a barcode appearance beside a %s input as the date field alone",
		async (input) => {
			const dress = (prompt: JsonObject) => {
				delete prompt.required;
				prompt.input_ = input;
			};
			const plain = await documentOf((body) => dress(first(body)));
			for (const receiver of [undefined, "home-address"]) {
				const under = await documentOf((body) => {
					const prompt = first(body);
					dress(prompt);
					prompt.appearance = "barcode_scan";
					if (receiver !== undefined) prompt.receiver_expression = receiver;
				});
				expect(under.doc).toEqual(plain.doc);
				expect(under.respelled).toContainEqual([
					`${S}appearance-barcode-scan-beside-an-input-type`,
					`${AT}/appearance`,
					"list-settings-respelled",
				]);
				if (receiver !== undefined)
					expect(under.respelled).toContainEqual([
						UNBUILT,
						`${AT}/receiver_expression`,
						"list-settings-respelled",
					]);
			}
		},
	);

	// An address field whose received value HQ's build leaves out is a picker others can receive from.
	it("for a value received on an address field, the field is still a picker others receive from", async () => {
		const { doc } = await documentOf((body) => {
			const prompts = promptsOf(body);
			prompts[0].receiver_expression = "home-region";
			prompts.unshift({
				name: "home",
				doc_type: "CaseSearchProperty",
				label: { en: "Find an address" },
				appearance: "address",
				exclude: true,
				receiver_expression: "office-city",
			});
		});
		const inputs =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs ?? [];
		const home = inputs.find((input) => input.name === "home");
		expect(home).toMatchObject({ kind: "address" });
		expect(inputs.find((input) => input.name === "case_name")).toMatchObject({
			addressReceiver: {
				kind: "address",
				source: home?.uuid,
				parts: ["region"],
			},
		});
	});

	// HQ's Case List page shows a date, date range or checkbox input over any appearance
	// (`case_claim.js::_getAppearance`), and keeps a received value only on a plain text field or a
	// selection: a value HQ's build writes on any other is that entry alone.
	const RECEIVED_ON_WIDGET = [
		`${S}receiver-expression-on-a-prompt-whose-editor-appearance-is`,
		"search",
		"case_name",
	] as const;

	it("for a value received on a date field is the editor appearance's entry", async () => {
		const found = await account((body) => {
			const prompt = first(body);
			prompt.input_ = "date";
			prompt.receiver_expression = "home-address";
		});
		expect(
			found.filter(([code]) => code.startsWith(`${S}receiver-expression`)),
		).toEqual([RECEIVED_ON_WIDGET]);
	});
});

// A field whose answer Nova's search needs both guards (`prompt-guards`' months: no two kinds of
// quote, a whole number) holds them as one check of two conjuncts. Held in the other order, the
// two place among the field's own rule `true()` (`guardPositions`), so `G2 and G1 and true()`
// holds and publishes as stored. `G2 and G1` with no message would read as that same document,
// so the publish would add the `true()`: it stays on the entry.
describe("Nova's guard of two conjuncts held in the other order with no message", () => {
	const expand = { lookupNaming: promptLookupNaming };
	const guardOf = async () => {
		const stripped = exportedBody(searchPromptFixture("prompt-guards"), {
			expand,
		});
		delete first(stripped).validations;
		const outcome = readHqApp(await inputFor(stripped));
		if (outcome.kind !== "read")
			throw new Error("The guarded fields read without their checks.");
		const [check] = first(exportedBody(outcome.draft.doc)).validations as {
			test: string;
		}[];
		const read = readFormSyntax(check.test);
		if (!read.ok || !read.node) throw new Error("The guard parses.");
		const [one, two] = clauses(read.node, "and").map(({ from, to }) =>
			check.test.slice(from, to),
		);
		if (one === undefined || two === undefined)
			throw new Error("The months guard holds two conjuncts.");
		return { one, two };
	};
	const read = async (stored: string) => {
		const body = exportedBody(searchPromptFixture("prompt-guards"), {
			expand,
		});
		first(body).validations = [{ test: stored, text: {} }];
		const outcome = readHqApp(await inputFor(body));
		expect(outcome.defects).toEqual([]);
		return outcome;
	};

	it("holds a true() after the reordered guard and publishes it as stored", async () => {
		const { one, two } = await guardOf();
		const stored = `${two} and ${one} and true()`;
		const outcome = await read(stored);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		const input =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0];
		expect(
			input && "validation" in input ? input.validation : undefined,
		).toEqual({ rule: matchAll(), guardPositions: [1, 0] });
		expect(first(exportedBody(doc, { expand })).validations).toEqual([
			{ test: stored, text: {} },
		]);
		expect(runValidation(doc, promptLookupContext)).toEqual([]);
	});

	// Grouped in the order the publish prints, the two hold as the guard, and the publish prints
	// them without the grouping, the respelling the lane's `search-check-grouping` erases.
	it.each([
		["({first}) and ({second})"],
		["({first} and {second})"],
		["(({first}) and ({second}))"],
		["true() and ({first}) and ({second})"],
		["(true() and {first}) and {second}"],
	])(
		"holds %s and publishes the guard without its grouping",
		async (template) => {
			const { one, two } = await guardOf();
			const stored = template.replace("{first}", one).replace("{second}", two);
			const outcome = await read(stored);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = outcome.draft.doc;
			const input =
				doc.modules[doc.moduleOrder[0]].caseListConfig?.searchInputs[0];
			const validation =
				input && "validation" in input ? input.validation : undefined;
			expect(validation).toBeDefined();
			expect(validation && "message" in validation).toBe(false);
			expect(first(exportedBody(doc, { expand })).validations).toEqual([
				{ test: `${one} and ${two}`, text: {} },
			]);
			expect(runValidation(doc, promptLookupContext)).toEqual([]);
		},
	);

	// `settleUntoldChecks` keeps every guarded check that is blank in every language with Core's
	// own message (`usesNativeMessage`), so none is left there as a check with no message: the
	// guard in another order is the settings' finding, once, and nothing reads `unrecognized`.
	it.each([[{}], [{ en: "" }]])(
		"reports the guard in another order with text %j once, on the settings' entry",
		async (text) => {
			const { one, two } = await guardOf();
			const body = exportedBody(searchPromptFixture("prompt-guards"), {
				expand,
			});
			first(body).validations = [{ test: `${two} and ${one}`, text }];
			const outcome = readHqApp(await inputFor(body));
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("Expected the check to stay on its entry.");
			expect(outcome.findings).toMatchObject([
				{
					code: `${S}a-check-with-no-message-on-a-field-nova-s-search-guards`,
					detail: { name: "months" },
				},
			]);
		},
	);

	it.each([["{second} and {first}"], ["({second}) and ({first})"]])(
		"reports %s as a check Nova does not hold yet",
		async (template) => {
			const { one, two } = await guardOf();
			const outcome = await read(
				template.replace("{first}", one).replace("{second}", two),
			);
			if (outcome.kind !== "account")
				throw new Error("Expected the check to stay on its entry.");
			expect(outcome.findings).toMatchObject([
				{
					code: `${S}a-check-with-no-message-on-a-field-nova-s-search-guards`,
				},
			]);
		},
	);
});
