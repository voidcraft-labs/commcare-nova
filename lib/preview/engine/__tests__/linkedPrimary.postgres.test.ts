import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildJobNoteBlueprint } from "@/e2e/lib/previousTaskSeed";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { proseText } from "@/lib/domain/prose";
import { submitFormAction } from "../caseDataBinding";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import { readFormOpeningAction } from "../formOpeningAction";
import { sharedMenuChoice } from "../previousTask";
import { readSharedMenuCase } from "../sharedMenuCase";
import { webAppsDevice } from "./fixtures/previewDevices";

const member = vi.hoisted(() => ({
	id: "job-worker",
	email: "worker@example.invalid",
	session: "job-session",
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: member.id, name: "Worker", email: member.email },
		session: { id: member.session },
	}),
}));
const h = setupAppStateTestDb("linked_job_", { authSchema: "migrated" });
afterEach(() => vi.unstubAllEnvs());

it("reopens only the linked Basic picker for the job the worker just closed", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic job note opening");
	const app = "linked-job";
	const project = "job-project";
	const device = webAppsDevice();
	const built = buildJobNoteBlueprint(app);
	const [jobs, notes] = built.moduleOrder;
	const [check, inspect] = built.formOrder[jobs];
	const [note] = built.formOrder[notes];
	const doc = editDoc(built, (doc) => {
		const list = doc.modules[notes].caseListConfig;
		if (!list) throw new Error("Expected a Notes list");
		doc.caseTypes?.push({
			name: "repair",
			properties: [{ name: "note", label: proseText("Note") }],
		});
		list.additionalCaseTypes = ["repair"];
	});
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.seedProjectMember(member.id, project, "editor");
	await h.pool().query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'valve','job','Valve','open',$3,'{}'),
		        ($1,$2,'pump','job','Pump','closed',$3,'{}'),
		        ($1,$2,'pipe','repair','Pipe','open',$3,'{}')`,
		[app, project, member.id],
	);
	const blueprintDigest = await blueprintRevisionDigest(doc);
	const run = testUuid("job-run");
	const generation = testUuid("job-generation");
	const last = testUuid("close-job");
	const bound = ["valve"];
	const request = { app, blueprintDigest, run };
	const opened = await readFormOpeningAction(
		{ ...request, module: jobs, form: check, entry: last, bound },
		device,
	);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	const closed = await submitFormAction(
		{
			kind: "close",
			entryKey: last,
			formUuid: check,
			caseIds: bound,
			formOpening: { module: jobs, run, evidence: opened.evidence },
			attachmentRefs: [],
			operationAnswers: {
				root: [{ fieldUuid: doc.fieldOrder[check][0], value: "yes" }],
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
	expect(closed).toMatchObject({
		kind: "close",
		caseDatabasePatch: { rows: [{ case_id: "valve", status: "closed" }] },
	});
	const receiptRange = { generation, last };
	const linked = {
		...request,
		module: notes,
		form: note,
		entry: testUuid("add-note"),
		receiptRange,
		bound,
		carried: [],
	};
	for (const change of [
		{ bound: ["pump"] },
		{ module: jobs, form: inspect },
		{ receiptRange: undefined },
		{ entry: last },
	])
		expect(
			await readFormOpeningAction({ ...linked, ...change }, device),
		).toMatchObject({ kind: "record-unavailable" });
	const retry = await readFormOpeningAction(linked, device);
	if (retry.kind !== "opening" || !retry.next)
		throw new Error(JSON.stringify(retry));
	const { selectionUuid: selection, chosenCaseIds } = retry.next;
	expect(retry.next).toMatchObject({
		moduleUuid: notes,
		autoSelectSingle: false,
	});
	expect(sharedMenuChoice(doc, note)).toMatchObject({
		menu: notes,
		selection,
		implicit: true,
	});
	expect(retry.projection).toMatchObject({
		primaryCaseIds: [],
		choices: [],
		complete: false,
	});
	// A signed restart cannot supply the rejected ID as a fresh choice.
	expect(
		await readFormOpeningAction(
			{
				...request,
				module: notes,
				form: note,
				entry: linked.entry,
				previous: retry.evidence,
				choice: { selection, caseId: "valve" },
			},
			device,
		),
	).toMatchObject({ kind: "reopen" });
	// The replacement comes from the Basic list's additional type.
	const checked = await readSharedMenuCase({
		appId: app,
		doc,
		moduleUuid: notes,
		implicit: true,
		caseId: "pipe",
		chosenCaseIds,
		device,
		journal: { run, ...receiptRange },
	});
	if (checked.kind !== "selected") throw new Error(JSON.stringify(checked));
	expect(
		await readFormOpeningAction(
			{
				...linked,
				entry: testUuid("note-on-replacement"),
				bound: checked.selection.cases.map((row) => row.caseId),
			},
			device,
		),
	).toMatchObject({
		kind: "opening",
		projection: { primaryCaseIds: ["pipe"], complete: true },
	});
});
