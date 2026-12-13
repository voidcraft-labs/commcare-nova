import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { formField, literal, matchAll, term } from "@/lib/domain/expression";
import { submitFormAction } from "../caseDataBinding";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import { readFormOpeningAction } from "../formOpeningAction";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const member = vi.hoisted(() => ({
	id: "automatic-link-member",
	session: "automatic-link-session",
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: member.id, name: "Worker", email: "worker@example.invalid" },
		session: { id: member.session },
	}),
}));
const h = setupAppStateTestDb("automatic_link_", { authSchema: "migrated" });
afterEach(() => vi.unstubAllEnvs());

const app = "automatic-case-carry";
const project = "automatic-link-project";
const visits = testUuid("visits");
const parent = testUuid("household-form");
const shared = testUuid("shared-visit-form");
const selection = testUuid("destination");
const note = testUuid("visit-note");
const start = testUuid("start-visit");
const openingNote = testUuid("opening-note");

function linkedVisits() {
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	return buildDoc(
		{
			appId: app,
			caseTypes: ["household", "visit", "clinic", "pet"].map((name) => ({
				name,
				properties: [
					{ name: "opening_note", label: "Opening note" },
					{ name: "visit_note", label: "Visit note" },
				],
			})),
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListConfig: list(),
					forms: [
						{
							uuid: parent,
							name: "Review",
							type: "followup",
							fields: [f({ uuid: note, kind: "text", id: "visit_note" })],
						},
					],
				},
				{
					uuid: visits,
					name: "Visits",
					caseType: "visit",
					caseListConfig: list(),
					forms: [{ uuid: shared, name: "Record visit", type: "followup" }],
				},
				{
					name: "Visits and clinics",
					caseType: "visit",
					caseListConfig: { ...list(), additionalCaseTypes: ["clinic"] },
					forms: [
						{
							uuid: start,
							name: "Begin visit",
							type: "followup",
							fields: [
								f({
									uuid: openingNote,
									kind: "text",
									id: "opening_note",
									caseWrite: { caseType: "visit", property: "opening_note" },
								}),
							],
							formLinks: [
								{
									condition: matchAll(),
									target: {
										type: "form",
										moduleUuid: visits,
										formUuid: shared,
									},
								},
							],
						},
					],
				},
			],
		},
		(doc) => {
			doc.forms[parent].caseSelections = [
				{
					uuid: selection,
					name: "Household",
					tag: "destination",
					caseType: "household",
					source: { kind: "choose", module: doc.moduleOrder[0] },
				},
			];
			doc.forms[parent].caseOperations = [
				{
					uuid: testUuid("save-visit"),
					id: "save",
					action: "own",
					writes: [{ property: "visit_note", value: term(formField(note)) }],
					links: [
						{
							identifier: "companion",
							relationship: "child",
							targetType: "pet",
							target: { kind: "expression", expr: term(literal("pet-1")) },
							nativeIndex: "lookup",
						},
					],
				},
			];
			doc.forms[shared].shadowOf = {
				form: parent,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: "visit",
						source: { kind: "choose", module: visits },
					},
				],
			};
		},
	);
}

it.each([
	{ device: androidDevice(), saved: "clinic-1" },
	{ device: webAppsDevice(), saved: "visit-1" },
])(
	"follows the submitted case to a shared form on $device.platform",
	async ({ device, saved }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic automatic case carry");
		const doc = linkedVisits();
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.seedProjectMember(member.id, project, "editor");
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'clinic-1','clinic','Clinic','open',$3,'{}'),
		       ($1,$2,'clinic-2','clinic','Other clinic','open',$3,'{}'),
		       ($1,$2,'visit-1','visit','Visit','open',$3,'{}'),
		       ($1,$2,'pet-1','pet','Companion','open',$3,'{}')`,
			[app, project, member.id],
		);
		const blueprintDigest = await blueprintRevisionDigest(doc);
		const run = testUuid("visit-run");
		const generation = testUuid("visit-generation");
		const last = testUuid("opening-entry");
		const begin = await submitFormAction(
			{
				kind: "followup",
				entryKey: last,
				formUuid: start,
				caseIds: ["clinic-1"],
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid: openingNote, value: "Ready" }],
					repeats: [],
				},
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
		expect(begin).toMatchObject({ kind: "followup", caseIds: ["clinic-1"] });
		const request = {
			app,
			blueprintDigest,
			run,
			form: shared,
			module: visits,
			entry: testUuid("finish-entry"),
		};
		const linked = {
			...request,
			carried: [{ selection, caseId: "clinic-1" }],
			receiptRange: { generation, last },
		};
		let opened = await readFormOpeningAction(linked, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		if (saved === "visit-1") {
			expect(opened.next?.selectionUuid).toBe(selection);
			expect(opened.projection.primaryCaseIds).toEqual([]);
			opened = await readFormOpeningAction(
				{
					...request,
					previous: opened.evidence,
					choice: { selection, caseId: saved },
				},
				device,
			);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		} else {
			for (const change of [
				{ carried: [{ selection, caseId: "clinic-2" }] },
				{ module: doc.moduleOrder[0], form: parent },
				{ receiptRange: { generation: testUuid("other-generation"), last } },
				{ receiptRange: undefined },
				{ run: testUuid("other-run") },
			]) {
				expect(
					await readFormOpeningAction({ ...linked, ...change }, device),
				).toMatchObject({ kind: "reopen" });
			}
		}
		expect(opened.projection.primaryCaseIds).toEqual([saved]);
		const result = await submitFormAction(
			{
				kind: "followup",
				entryKey: request.entry,
				formUuid: shared,
				caseIds: [saved],
				formOpening: { run, module: visits, evidence: opened.evidence },
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid: note, value: "Finished" }],
					repeats: [],
				},
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
		expect(result).toMatchObject({ kind: "followup", caseIds: [saved] });
		const rows = await pool.query(
			`SELECT c.case_id, c.case_type, c.properties, i.ancestor_id
		FROM cases c LEFT JOIN case_indices i ON i.case_id=c.case_id AND i.identifier='companion'
		WHERE c.app_id=$1 AND c.case_type IN ('visit','clinic') ORDER BY c.case_id`,
			[app],
		);
		expect(rows.rows).toEqual(
			["clinic-1", "clinic-2", "visit-1"].map((id) => ({
				case_id: id,
				case_type: id === "visit-1" ? "visit" : "clinic",
				properties: {
					...(id === "clinic-1" && { opening_note: "Ready" }),
					...(id === saved && { visit_note: "Finished" }),
				},
				ancestor_id: id === saved ? "pet-1" : null,
			})),
		);
		expect(await readFormOpeningAction(linked, device)).toMatchObject({
			kind: "reopen",
		});
	},
);
