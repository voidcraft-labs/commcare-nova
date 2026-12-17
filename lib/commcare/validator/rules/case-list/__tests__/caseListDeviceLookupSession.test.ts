/**
 * An Android case list lookup value that reads the worker's session, on a
 * list no other part of which loads the session.
 *
 * Contract: HQ's build declares no session for a lookup value, so Android
 * stops opening such a list (`proof/android/test_case_list_lookup.py::
 * test_lookup_worker_argument_uses_the_opening_command_instances`). Nova's
 * emission writes a hidden column that loads it
 * (`suite/case-list/lookupSessionColumn.ts`) wherever a list has no tile
 * layout, so the list opens and the gate admits it; on a list with a tile
 * layout the gate refuses it for an app that runs on Android, exactly where
 * the reader asked of the suite Nova's build gives refuses it too. The
 * plausible failures: an author's lookup refused where Nova can make it
 * work, a list Nova ships that Android cannot open, or an authored column
 * moved by the generated one.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseListDeviceLookup,
	type Column,
	calculatedColumn,
	NEW_APP_SETTINGS,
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
import { lookupSessionBuild } from "../../../../lookupSessionBuild";
import {
	type LookupSessionBuild,
	provideLookupSessionBuild,
	unloadedLookupLists,
} from "../../../../suite/case-list/lookupSessionColumn";
import { runValidation } from "../../../runner";
import { validateCaseListDeviceLookupSession } from "../caseListDeviceLookupSession";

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
	shape: { tile?: true; webAppsOnly?: true } = {},
): BlueprintDoc {
	return buildDoc({
		...(shape.webAppsOnly && {
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" as const },
		}),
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
					...(shape.tile && { tile: {} }),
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

/** The short detail's stored columns HQ receives, as `field` texts with
 *  their format. */
function storedColumns(doc: BlueprintDoc): unknown[] {
	const index = workerModuleOrder(emissionPlan(doc).doc).indexOf(MENU);
	const app = expandDoc(doc, {
		runtimeTarget: {
			server: "production",
			appId: doc.appId,
			domain: "nova-proof",
		},
	});
	return (
		app.modules[index] as unknown as {
			case_details: { short: { columns: Record<string, unknown>[] } };
		}
	).case_details.short.columns.map((column) => ({
		field: column.field,
		format: column.format,
		useXpathExpression: column.useXpathExpression,
		header: column.header,
	}));
}

const GENERATED = {
	field: "substr(instance('commcaresession')/session/context/userid, 0, 0)",
	format: "invisible",
	useXpathExpression: true,
	header: { en: "" },
};

describe("an Android lookup value that reads the worker's session", () => {
	// Nova's own suite check stops on the list without the column: the
	// detail reads an instance an entry that opens it does not declare.
	it("writes a hidden column that loads the session where nothing else on the list does, so the list opens", () => {
		const doc = app([{ name: "worker", expression: workerName }]);
		expect(refusals(doc)).toEqual([]);
		expect(readerRefuses(doc)).toBe(false);
		const columns = storedColumns(doc);
		expect(columns.at(-1)).toEqual(GENERATED);
		expect(columns).toHaveLength(2);
	});

	it("writes no column where a Results column reads the session, as the reader admits it", () => {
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
		expect(storedColumns(doc)).toHaveLength(2);
		expect(storedColumns(doc)).not.toContainEqual(GENERATED);
	});

	it("refuses a list with a tile layout on an app that runs on Android, as the archive build stops on it", () => {
		const doc = app([{ name: "worker", expression: workerName }], undefined, {
			tile: true,
		});
		expect(refusals(doc)).toEqual([MENU]);
		expect(storedColumns(doc)).not.toContainEqual(GENERATED);
		expect(() => readerRefuses(doc)).toThrow(
			/references instance\('commcaresession'\)/,
		);
	});

	it("admits a list with a tile layout on an app that runs on Web Apps only, which ignores the lookup", () => {
		const doc = app([{ name: "worker", expression: workerName }], undefined, {
			tile: true,
			webAppsOnly: true,
		});
		expect(refusals(doc)).toEqual([]);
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
		expect(storedColumns(doc)).toHaveLength(1);
	});

	// The gate asks for every menu of every candidate the commit gate and a
	// reading's acceptance validate, and a document that reaches it open (a
	// value the compiler could not rule out at run time) has nothing
	// remembered between asks: the cost of one ask is what every validation
	// pays.
	describe("what the gate's verdict costs", () => {
		/** `doc` as a value that reaches the gate open: no verdict on it is
		 *  remembered. */
		const open = (doc: BlueprintDoc): BlueprintDoc =>
			mistypedAsSettled(structuredClone(doc));
		/** Every build Nova makes to decide the column, nested ones included. */
		function counted<T>(ask: () => T): { result: T; builds: number } {
			let builds = 0;
			const counting: LookupSessionBuild = (doc, options) => {
				builds += 1;
				return lookupSessionBuild(doc, options);
			};
			provideLookupSessionBuild(counting);
			try {
				return { result: ask(), builds };
			} finally {
				provideLookupSessionBuild(lookupSessionBuild);
			}
		}

		it("asks no build again where every unloaded list gets the column", () => {
			const doc = open(app([{ name: "worker", expression: workerName }]));
			expect(Object.isFrozen(doc)).toBe(false);
			const { result, builds } = counted(() => unloadedLookupLists(doc, true));
			expect(result).toEqual({ kind: "built", unloaded: new Set() });
			// The build without the columns, once for the one profile.
			expect(builds).toBe(1);
		});

		it("asks the build with the columns only where a list stays without one", () => {
			const doc = open(
				app([{ name: "worker", expression: workerName }], undefined, {
					tile: true,
				}),
			);
			const { result, builds } = counted(() => unloadedLookupLists(doc, true));
			expect(result).toEqual({ kind: "built", unloaded: new Set([MENU]) });
			expect(builds).toBe(2);
		});

		it("builds once for a settled document, however often its verdict is asked", () => {
			const doc = app([{ name: "worker", expression: workerName }]);
			const { builds } = counted(() => {
				unloadedLookupLists(doc, true);
				unloadedLookupLists(doc, true);
				return unloadedLookupLists(doc, false);
			});
			expect(builds).toBe(1);
		});

		it("answers a build passed in with that build, never with the verdict kept for the document", () => {
			const doc = app([{ name: "worker", expression: workerName }]);
			expect(unloadedLookupLists(doc, false).kind).toBe("built");
			const failing: LookupSessionBuild = () => {
				throw new Error("This build cannot run.");
			};
			const verdict = unloadedLookupLists(doc, false, failing);
			expect(verdict.kind).toBe("unbuildable");
			expect(unloadedLookupLists(doc, false).kind).toBe("built");
		});

		it("asks nothing for a menu whose own lookup cannot send a session read", () => {
			const doc = app([{ name: "mode", value: "scan" }]);
			expect(
				validateCaseListDeviceLookupSession(doc, MENU, () => {
					throw new Error("The document's verdict was asked.");
				}),
			).toEqual([]);
		});
	});
});
