/**
 * An Android case list lookup value that reads the worker's session, on a
 * list no route into which loads the session.
 *
 * Contract: HQ's build declares no session for a lookup value, so Android
 * stops opening such a list (`proof/android/test_case_list_lookup.py::
 * test_lookup_worker_argument_uses_the_opening_command_instances`); the
 * commit gate refuses the list where Nova's own archive build finds the
 * session undeclared, and admits it where another feature of the list loads
 * the session, exactly where the reader asked of the suite Nova's build gives
 * admits it too. The plausible failure: an author
 * builds a list in Nova that Nova's own bring-in of it then refuses.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseListDeviceLookup,
	type Column,
	calculatedColumn,
	plainColumn,
} from "@/lib/domain";
import { term, today } from "@/lib/domain/expression";
import { workerModuleOrder } from "@/lib/domain/moduleHierarchy";
import { compileCczParts } from "../../../../compileParts";
import { emissionPlan } from "../../../../emissionPlan";
import { expandDoc } from "../../../../expander";
import {
	caseListLookupScopes,
	lookupArgumentsReadSession,
	lookupSessionUnloaded,
} from "../../../../hq/lookupArgumentSession";
import { readSuiteDetailSources } from "../../../../hq/suiteDetailSources";
import { runValidation } from "../../../runner";

const MENU = testUuid("lookup-session-menu");

const workerName = {
	kind: "term",
	term: { kind: "session-context", field: "username" },
} as const;

/** A list of patients whose Android lookup sends `extras`, with `columns`. */
function app(
	extras: CaseListDeviceLookup["extras"],
	columns: Column[] = [
		plainColumn(testUuid("lookup-session-name"), "case_name", "Name"),
	],
): BlueprintDoc {
	return buildDoc({
		modules: [
			{
				uuid: "lookup-session-menu",
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					columns,
					listColumnOrder: columns.map((column) => column.uuid),
					detailColumnOrder: columns.map((column) => column.uuid),
					deviceLookup: {
						action: "org.nova.proof.CASE_LOOKUP",
						label: "Find a patient",
						responses: ["first"],
						evaluateExtras: true,
						extras,
					},
				},
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note" })],
					},
				],
			},
		],
	});
}

function refusals(doc: BlueprintDoc): string[] {
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)
		.filter(
			(one) =>
				one.code === "CASE_LIST_DEVICE_LOOKUP_INVALID" &&
				one.details?.reason === "session-unloaded",
		)
		.map((one) => one.location.moduleUuid ?? "");
}

/** What the reader decides of the list (`details.ts::lookupSessionIsMissing`),
 *  asked of the whole suite and the app JSON Nova's build gives, as a
 *  bring-in asks it of HQ's. */
function readerRefuses(doc: BlueprintDoc): boolean {
	const options = {
		runtimeTarget: {
			server: "production",
			appId: doc.appId,
			domain: "nova-proof",
		} as const,
	};
	const index = workerModuleOrder(emissionPlan(doc).doc).indexOf(MENU);
	const app = expandDoc(doc, options);
	const extras = (
		app.modules[index] as {
			case_details: { short: { lookup_extras?: unknown } };
		}
	).case_details.short.lookup_extras;
	if (!lookupArgumentsReadSession(extras, "nova-proof")) return false;
	const suite = compileCczParts(app, doc.appName, doc, options).files[
		"suite.xml"
	];
	if (suite === undefined) throw new Error("The build wrote no suite.");
	const sources = readSuiteDetailSources(
		suite,
		new Map(
			caseListLookupScopes(index).map((scope) => [
				scope,
				new Set(["commcaresession"]),
			]),
		),
		undefined,
		true,
	);
	return lookupSessionUnloaded(sources, index);
}

describe("an Android lookup value that reads the worker's session", () => {
	// The archive build's own suite check stops on the same list, before the
	// reader could be asked of it: the detail reads an instance an entry
	// that opens it does not declare.
	it("refuses the list where nothing else on it loads the session, as the archive build does", () => {
		const doc = app([{ name: "worker", expression: workerName }]);
		expect(refusals(doc)).toEqual([MENU]);
		expect(() => readerRefuses(doc)).toThrow(
			/references instance\('commcaresession'\)/,
		);
	});

	it("admits the list where a Results column reads the session, as the reader does", () => {
		const doc = app(
			[{ name: "worker", expression: workerName }],
			[
				plainColumn(testUuid("lookup-session-name"), "case_name", "Name"),
				calculatedColumn(
					testUuid("lookup-session-worker"),
					"Worker",
					term({ kind: "session-context", field: "username" }),
				),
			],
		);
		expect(refusals(doc)).toEqual([]);
		expect(readerRefuses(doc)).toBe(false);
	});

	it.each([
		["a fixed value", { name: "mode", value: "scan" }],
		[
			"a calculation that reads no session",
			{ name: "day", uuid: testUuid("lookup-session-day"), formula: today() },
		],
	] as const)("admits a lookup sending %s", (_name, extra) => {
		const doc = app([extra as CaseListDeviceLookup["extras"][number]]);
		expect(refusals(doc)).toEqual([]);
		expect(readerRefuses(doc)).toBe(false);
	});
});
