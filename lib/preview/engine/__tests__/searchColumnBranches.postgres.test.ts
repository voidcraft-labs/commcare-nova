import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import {
	calculatedColumn,
	NEW_APP_SETTINGS,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	concat,
	count,
	eq,
	ifExpr,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { continueAppTest, startAppTest } from "../../app-tests/service";
import type { AppTestAction } from "../../app-tests/types";
import { resolvePreviewSearchFacts } from "../../searchSettings";
import { loadCaseDataAction, loadCasesAction } from "../caseDataBinding";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const appId = "search-branch-app";
const actorUserId = "search-worker";
const projectId = "search-project";
const scope = { appId, actorUserId, projectId };
const sessionId = "search-branch-session";
const target = { kind: "local" } as const;
const h = setupAppStateTestDb("search_branches_", {
	authSchema: "migrated",
	poolMax: 4,
});
vi.mock("@/lib/auth-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: actorUserId, name: "Amara", email: "amara@dimagi.com" },
		session: { id: sessionId },
	}),
}));

const status = testUuid("search-branch-status");
const hidden = testUuid("search-branch-hidden");
const extra = testUuid("search-branch-extra");
const ordinary = testUuid("search-branch-ordinary");

function people() {
	const name = prop("person", "case_name");
	// Only Ben would fail the local calculation. The worker can reach him
	// only through Search, which supplies a different formula.
	const local = ifExpr(
		eq(name, literal("Ben")),
		{ kind: "call", fn: "count-selected", args: [term(literal(5))] },
		term(literal("local")),
	);
	const hits = count({ kind: "cases", source: "search-results", where: [] });
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	const fixture = buildDoc({
		appId,
		appSettings: NEW_APP_SETTINGS,
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					columns: [
						...list.columns,
						{
							...calculatedColumn(status, "Status", local),
							searchResultCalculation: {
								expression: concat(term(name), term(literal(" / ")), hits),
							},
						},
						{
							...calculatedColumn(extra, "Matches", local, {
								notOnList: true,
								visibleInList: false,
							}),
							searchResultCalculation: {
								expression: concat(term(literal("Found ")), hits),
							},
						},
						{
							// A hidden field on the list still supplies Quick Filter.
							...calculatedColumn(hidden, "Filter", local, {
								visibleInList: false,
								visibleInDetail: false,
							}),
							searchResultCalculation: {
								expression: concat(term(literal("Index ")), hits),
							},
						},
						calculatedColumn(ordinary, "Record", term(name)),
					],
					listColumnOrder: [
						...list.listColumnOrder,
						status,
						extra,
						hidden,
						ordinary,
					],
					detailColumnOrder: [
						...list.detailColumnOrder,
						status,
						extra,
						hidden,
						ordinary,
					],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("search-branch-name"),
							"person_name",
							"Name",
							"text",
							"case_name",
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const verdict = mutationCommitVerdict(
		fixture,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}

it.each(["android", "web-apps"] as const)(
	"evaluates only the chosen formula in Search results and Details on %s",
	async (platform) => {
		const doc = people();
		const moduleUuid = doc.moduleOrder[0];
		const config = doc.modules[moduleUuid].caseListConfig;
		await h.seedProjectMember(actorUserId, projectId, "owner");
		await h.seedAppWithBlueprint(doc, {
			id: appId,
			owner: actorUserId,
			projectId,
		});
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
			VALUES (${sessionId}, ${sessionId}, ${actorUserId}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
			VALUES (${appId}, ${projectId}, 'a-zoe', 'person', 'Zoe', 'open', ${actorUserId}, '{}'),
				(${appId}, ${projectId}, 'z-ben', 'person', 'Ben', 'open', 'other-worker', '{}')`.execute(
			h.db(),
		);
		const saved = await setPreviewSearchSettings(
			{ appId, projectId },
			actorUserId,
			target,
			"0",
			{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
		);
		if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
		const request = {
			appId,
			caseType: "person",
			moduleUuid,
			blueprint: toRscSerializableDoc(doc),
			caseListConfig: config,
			page: { offset: 0, limit: 1 },
			device: {
				...(platform === "android" ? androidDevice() : webAppsDevice()),
				searchConfiguration: {
					target,
					revision: resolvePreviewSearchFacts(saved.catalog, target).revision,
				},
			},
		};
		const local = { [status]: "local", [ordinary]: "Zoe" };
		expect(await loadCasesAction(request)).toMatchObject({
			kind: "rows",
			totalCount: 1,
			rows: [{ case_id: "a-zoe", calculated: local }],
		});
		const submission = crypto.randomUUID();
		const previewRun = crypto.randomUUID();
		const results = await loadCasesAction({
			...request,
			search: true,
			searchSubmission: submission,
			previewRun,
			inputValues: { person_name: "Ben" },
		});
		const common = { [status]: "Ben / 1", [ordinary]: "Ben" };
		const found = { ...common, [hidden]: "Index 1" };
		const selected = { ...common, [extra]: "Found 1" };
		expect(results).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "z-ben", heldOnDevice: false, calculated: found }],
		});
		if (results.kind !== "rows" || !results.resultDetailReceipt)
			throw new Error("Search needs a signed Details opening.");
		const detail = (id: string, receipt?: string) =>
			loadCaseDataAction(
				appId,
				"person",
				id,
				0,
				config,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				request.blueprint,
				moduleUuid,
				true,
				undefined,
				request.device,
				undefined,
				undefined,
				undefined,
				receipt ? { receipt, submission, previewRun } : undefined,
			);
		expect(await detail("z-ben", results.resultDetailReceipt)).toMatchObject({
			kind: "row",
			row: { calculated: selected },
		});
		expect(await detail("a-zoe")).toMatchObject({
			kind: "row",
			row: { calculated: local },
		});
		if (platform === "android") {
			// A worker can pick a headed column even without an authored sort.
			// The first page by case ID would instead start with Zoe.
			const sorted = await loadCasesAction({
				...request,
				search: true,
				inputValues: {},
				sortChoice: {
					picks: [{ column: status, reversed: false }],
					thenListOrder: true,
				},
			});
			expect(sorted).toMatchObject({
				kind: "rows",
				totalCount: 2,
				rows: [{ case_id: "z-ben", calculated: { [status]: "Ben / 2" } }],
			});
		}

		let current = await startAppTest(scope, {
			requestId: "search-branch-start",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				searchTarget: target,
				purpose: "Open the Search result without evaluating its local formula",
				scenario: {
					records: [{ id: "z-ben", caseType: "person", name: "Ben" }],
				},
			},
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				expectedStep: current.step,
				requestId: `branch-step-${current.step}`,
				action,
			});
			return current.observation;
		};
		try {
			if (platform === "android") await step({ kind: "continue" });
			expect(await step({ kind: "menu", moduleUuid })).toMatchObject({
				screen: "search",
			});
			expect(
				await step({
					kind: "search",
					answers: [{ name: "person_name", value: "Ben" }],
				}),
			).toMatchObject({
				screen: "results",
				results: { rows: [{ case_id: "z-ben", calculated: found }] },
			});
			expect(await step({ kind: "select", caseIds: ["z-ben"] })).toMatchObject({
				screen: "details",
				record: { calculated: selected },
			});
		} finally {
			await step({ kind: "finish" });
		}
	},
	15_000,
);
