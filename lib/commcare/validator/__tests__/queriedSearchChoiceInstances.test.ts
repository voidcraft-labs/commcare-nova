import AdmZip from "adm-zip";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { declareWorkerProperties, editDoc } from "@/lib/__tests__/docHelpers";
import { TEST_RUNTIME_TARGET } from "@/lib/commcare/__tests__/runtimeTargetFixture";
import { searchEmissionFixture } from "@/lib/commcare/__tests__/searchEmissionFixture";
import {
	promptLookupContext,
	promptLookupFixtures,
	promptLookupNaming,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import {
	readXmlEvidence,
	type XmlEvidence,
	xmlChildren,
} from "@/lib/commcare/__tests__/xmlEvidence";
import * as parts from "@/lib/commcare/compileParts";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { runValidation } from "@/lib/commcare/validator/runner";
import { proseText, simpleSearchInputDef } from "@/lib/domain";
import {
	eq,
	ifExpr,
	input,
	literal,
	sessionUser,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";

const [table] =
	promptLookupContext.kind === "available"
		? promptLookupContext.definitions
		: [];
const [code, label] = table.columns;

/** A Search menu whose choice field takes its choices from the regions
 * table, with a label filtered by the worker's region group or by the
 * Search's first answer: on every row (`session`), in a branch the Search's
 * first answer chooses (`session-branch`), or in a branch the literal
 * condition `true()` never chooses (`session-unreached`). */
function sessionLabelDoc(
	scenario: "remote" | "multiple" | "remote-multiple",
	reads:
		| "session"
		| "session-branch"
		| "session-unreached"
		| "answer" = "session",
) {
	return editDoc(searchEmissionFixture(scenario), (base) => {
		declareWorkerProperties(base, ["region_group"]);
		base.caseTypes?.[0]?.properties.push({
			name: "region",
			label: proseText("Region"),
			data_type: "text",
		});
		const config = base.modules[base.moduleOrder[0]].caseListConfig;
		if (!config) throw new Error("Fixture has a case list");
		const rowLabel: Expression = {
			kind: "filtered-nodes",
			of: term(tableColumn(table.id, label.id)),
			where: [
				reads === "answer"
					? eq(input(config.searchInputs[0].uuid), literal("A"))
					: reads === "session-branch"
						? ifExpr(
								eq(input(config.searchInputs[0].uuid), literal("A")),
								eq(sessionUser("region_group"), literal("A")),
								term(literal(true)),
							)
						: reads === "session-unreached"
							? ifExpr(
									term(literal(true)),
									term(literal(true)),
									eq(sessionUser("region_group"), literal("A")),
								)
							: eq(sessionUser("region_group"), literal("A")),
			],
		};
		config.searchInputs = [
			...config.searchInputs,
			simpleSearchInputDef(
				testUuid("session-label-region"),
				"region",
				"Region",
				"select",
				"region",
				{
					options: {
						kind: "query",
						tableId: table.id,
						rows: { kind: "table-rows", tableId: table.id, where: [] },
						rowLabel,
						rowValue: term(tableColumn(table.id, code.id)),
					},
				},
			),
		];
	});
}

function compiledSuite(doc: ReturnType<typeof sessionLabelDoc>) {
	const hq = expandDoc(doc, { lookupNaming: promptLookupNaming });
	const zip = new AdmZip(
		compileCcz(hq, doc.appName, doc, {
			runtimeTarget: TEST_RUNTIME_TARGET,
			lookup: { naming: promptLookupNaming, fixtures: promptLookupFixtures },
		}),
	);
	return readXmlEvidence(zip.readAsText("suite.xml"));
}

function promptOwner(suite: XmlEvidence) {
	return suite.children.find((owner) =>
		xmlChildren(owner, "session").some((session) =>
			xmlChildren(session, "query").some((query) =>
				xmlChildren(query, "prompt").some(
					(prompt) => prompt.attributes.key === "region",
				),
			),
		),
	);
}

// Core runs a Search's choice label, code and order in the context of the
// instances its entry declares, plus the Search's own answers
// (`RemoteQuerySessionManager.java::populateItemSetChoices`). HQ declares an
// entry's instances from the expressions it scans, and those three are not
// among them (`instances.py::_get_all_xpaths_for_entry`).
it.each(["remote", "remote-multiple"] as const)(
	"runs a Search choice label that reads the session where the entry declares it (%s)",
	(scenario) => {
		const doc = sessionLabelDoc(scenario);
		expect(runValidation(doc, promptLookupContext)).toEqual([]);
		const owner = promptOwner(compiledSuite(doc));
		if (!owner) throw new Error("The suite has no Search prompt");
		// The claim and the return to the chosen case read the session.
		expect(owner.name).toBe("remote-request");
		expect(
			xmlChildren(owner, "instance").map((instance) => instance.attributes.id),
		).toContain("commcaresession");
	},
);

it("refuses a Search choice label that reads the session where nothing else in the entry does", () => {
	// A menu whose forms read a search of several cases claims them from the
	// selected list, so its form entry reads no session.
	const doc = sessionLabelDoc("multiple");
	const findings = runValidation(doc, promptLookupContext);
	expect(findings.map((finding) => [finding.code, finding.message])).toEqual([
		[
			"CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_SCOPE",
			"Search’s choice label, code or order reads the worker’s session. CommCare needs another part of the same Search entry to load those data, such as a starting value or its choice rows.",
		],
	]);
});

// Core evaluates an `if` lazily (`XPathIfFunc::evalBody`), and an instance
// path fails only when it is evaluated (`XPathPathExpr::eval`): a branch the
// Search's answer can choose reads the session the entry never loads, so the
// gate refuses it as it refuses a read on every row.
it("refuses a Search choice label that reads the session in a branch an answer can choose", () => {
	const doc = sessionLabelDoc("multiple", "session-branch");
	expect(
		runValidation(doc, promptLookupContext).map((finding) => [
			finding.code,
			finding.message,
		]),
	).toEqual([
		[
			"CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_SCOPE",
			"Search’s choice label, code or order reads the worker’s session. CommCare needs another part of the same Search entry to load those data, such as a starting value or its choice rows.",
		],
	]);
});

// A branch the literal condition `true()` never chooses is never evaluated,
// so CommCare runs the label with the session undeclared, as HQ's build
// writes it. The gate admits it and the export, held to the suite oracle,
// carries the read with no declaration.
it("exports a Search choice label whose session read sits in a branch no worker reaches", () => {
	const doc = sessionLabelDoc("multiple", "session-unreached");
	expect(runValidation(doc, promptLookupContext)).toEqual([]);
	const owner = promptOwner(compiledSuite(doc));
	if (!owner) throw new Error("The suite has no Search prompt");
	const label = xmlChildren(owner, "session")
		.flatMap((session) => xmlChildren(session, "query"))
		.flatMap((query) => xmlChildren(query, "prompt"))
		.find((prompt) => prompt.attributes.key === "region")
		?.children.find((child) => child.name === "itemset")
		?.children.find((child) => child.name === "label");
	expect(label?.attributes.ref).toContain("instance('commcaresession')");
	expect(
		xmlChildren(owner, "instance").map((instance) => instance.attributes.id),
	).not.toContain("commcaresession");
});

// The Search's own answers are in that context without a declaration, and HQ
// declares none for them here, so the export carries the label as it is.
it.each(["remote", "multiple"] as const)(
	"exports a Search choice label that reads the Search's own answer (%s)",
	(scenario) => {
		const doc = sessionLabelDoc(scenario, "answer");
		expect(runValidation(doc, promptLookupContext)).toEqual([]);
		const owner = promptOwner(compiledSuite(doc));
		if (!owner) throw new Error("The suite has no Search prompt");
		const query = xmlChildren(owner, "session")
			.flatMap((session) => xmlChildren(session, "query"))
			.find((candidate) =>
				xmlChildren(candidate, "prompt").some(
					(prompt) => prompt.attributes.key === "region",
				),
			);
		const prompt = xmlChildren(query ?? owner, "prompt").find(
			(candidate) => candidate.attributes.key === "region",
		);
		const label = prompt?.children
			.find((child) => child.name === "itemset")
			?.children.find((child) => child.name === "label");
		expect(label?.attributes.ref).toContain(
			`instance('search-input:${query?.attributes["storage-instance"]}')`,
		);
		expect(
			xmlChildren(owner, "instance").map((instance) => instance.attributes.id),
		).not.toContain(`search-input:${query?.attributes["storage-instance"]}`);
	},
);

it("prints each profile once and never lends the remote Search's session to a second menu", () => {
	const remote = testUuid("remote-menu");
	const profile = testUuid("english-profile");
	const doc = editDoc(sessionLabelDoc("multiple"), (draft) => {
		const source = draft.modules[draft.moduleOrder[0]];
		draft.modules[remote] = {
			...source,
			uuid: remote,
			id: "remote",
			name: "Remote",
			caseSearchConfig: {},
			caseListMenuItem: {},
		};
		const config = source.caseListConfig;
		if (!config) throw new Error("The menu has Search inputs");
		draft.modules[remote].caseListConfig = {
			...config,
			searchInputs: config.searchInputs.map((input, index) => ({
				...input,
				uuid: testUuid(`remote-search-${index}`),
			})),
		};
		draft.moduleOrder.push(remote);
		draft.formOrder[remote] = [];
		draft.appSettings.installationProfiles = {
			[profile]: {
				uuid: profile,
				name: "English",
				languages: ["eng"],
				requiresPracticeWorker: false,
			},
		};
	});
	const print = vi.spyOn(parts, "compileSuiteNavigation");
	try {
		const findings = runValidation(doc, promptLookupContext).filter(
			(error) => error.code === "CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_SCOPE",
		);
		expect(findings.map((error) => error.location.moduleUuid)).toEqual([
			doc.moduleOrder[0],
		]);
		expect(
			print.mock.calls.map(([, , options]) => options?.installationProfileUuid),
		).toEqual([undefined, profile]);
	} finally {
		print.mockRestore();
	}
});
