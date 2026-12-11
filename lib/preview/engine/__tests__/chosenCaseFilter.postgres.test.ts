/**
 * A case chosen on a list, checked against the list's filter as each platform
 * checks it when the form opens (`formOpeningAction.ts`, the menu's own
 * selection; `platform.ts::PreviewPlatformRules.chosenCaseFilter`).
 *
 * Contract: Web Apps tests the chosen case against the list's filter again
 * (`EntityDatum.getEntityFromID` over the nodeset expanded anew), so a filter
 * that draws `random()` draws again and a case the filter alone now refuses
 * answers `record-not-selectable`, Web Apps' "Could not select case"; Android
 * keeps the case its list showed (`EntitySelectActivity.onEntitySelected`),
 * so a filter that draws `random()` or `uuid()` is left out of its check,
 * and Web Apps' refusal says whether the filter draws. A filter that
 * draws nothing keeps its live check on Android, and a case the worker's
 * device does not hold is unavailable on both.
 *
 * `random() < 0` keeps no case on any draw and `random() < 2` keeps every
 * case, as `uuid() = ''` and `string-length(uuid()) > 0` do, so the two
 * platforms are told apart with no chance in the test. The
 * plausible failures: Android refusing a case its list showed because a
 * second draw left it out, Web Apps opening a case its own check refuses, or
 * Web Apps naming that refusal as a record that moved out of reach.
 */
import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import type { Expression } from "@/lib/domain/expression";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import { readFormOpeningAction } from "../formOpeningAction";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const member = vi.hoisted(() => ({
	id: "chosen-case-filter-member",
	session: "chosen-case-filter-auth-session",
	email: "worker@example.invalid",
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: member.id, name: "Practice worker", email: member.email },
		session: { id: member.session },
	}),
}));
const h = setupAppStateTestDb("chosen_case_filter_", {
	authSchema: "migrated",
	poolMax: 4,
});
const project = "chosen-case-filter-project";
afterEach(() => {
	vi.unstubAllEnvs();
});

const draw = (bound: number): Expression => ({
	kind: "lt",
	left: { kind: "call", fn: "random", args: [] },
	right: { kind: "term", term: { kind: "literal", value: bound } },
});
const named = (name: string, caseType = "person"): Expression => ({
	kind: "eq",
	left: {
		kind: "term",
		term: { kind: "prop", property: "case_name", caseType },
	},
	right: { kind: "term", term: { kind: "literal", value: name } },
});

let seeded = 0;

/** An app whose Visits list holds `filter`, with one person case on the
 *  worker's device, opened on `bound` as `device` chose it. */
async function openChosen(
	filter: Expression,
	device: ReturnType<typeof webAppsDevice>,
	bound: "person" | "visitor" = "person",
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic chosen case filter secret");
	seeded += 1;
	const app = `chosen-case-filter-${seeded}`;
	const doc = buildDoc({
		appId: app,
		caseTypes: [
			{ name: "person", properties: [] },
			{ name: "visitor", properties: [] },
		],
		modules: [
			{
				name: "Visits",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					filter,
				},
				forms: [
					{
						name: "Follow up",
						type: "followup",
						fields: [{ kind: "text", id: "note", label: "Note" }],
					},
				],
			},
			{
				name: "Visitors",
				caseType: "visitor",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit visitor",
						type: "followup",
						fields: [{ kind: "text", id: "seen", label: "Seen" }],
					},
				],
			},
		],
	});
	await h.seedProjectMember(member.id, project, "editor");
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')
		ON CONFLICT (id) DO NOTHING`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,$4,'person','First record','open',$3,'{}'),
		       ($1,$2,$5,'visitor','Visitor','open',$3,'{}')`,
		[app, project, member.id, `first-${seeded}`, `visiting-${seeded}`],
	);
	const module = doc.moduleOrder[0];
	const opening = await readFormOpeningAction(
		{
			app,
			module,
			form: doc.formOrder[module][0],
			entry: testUuid(`chosen-case-filter-entry-${seeded}`),
			run: testUuid(`chosen-case-filter-run-${seeded}`),
			blueprintDigest: await blueprintRevisionDigest(doc),
			bound: [bound === "person" ? `first-${seeded}` : `visiting-${seeded}`],
		},
		device,
	);
	return { opening, list: module };
}

const neverIdentified: Expression = {
	kind: "eq",
	left: { kind: "call", fn: "uuid", args: [] },
	right: { kind: "term", term: { kind: "literal", value: "" } },
};
const alwaysIdentified: Expression = {
	kind: "gt",
	left: {
		kind: "call",
		fn: "string-length",
		args: [{ kind: "call", fn: "uuid", args: [] }],
	},
	right: { kind: "term", term: { kind: "literal", value: 0 } },
};

/** The refusal Web Apps' check answers, saying whether the filter draws;
 *  the opening adds which choice it refused and on which list. */
const notSelectable = (filterDraws: boolean) =>
	({ kind: "record-not-selectable", filterDraws }) as const;
const opens = { kind: "opening" } as const;
const unavailable = { kind: "record-unavailable" } as const;

it.each([
	["draws random() and keeps no case", draw(0), notSelectable(true), opens],
	["draws random() and keeps every case", draw(2), opens, opens],
	// `uuid()` names a new identifier on every check and never a blank one.
	[
		"draws uuid() and keeps no case",
		neverIdentified,
		notSelectable(true),
		opens,
	],
	["draws uuid() and keeps every case", alwaysIdentified, opens, opens],
	[
		"draws nothing and keeps another case",
		named("Other"),
		notSelectable(false),
		unavailable,
	],
	[
		"draws nothing and keeps the chosen case",
		named("First record"),
		opens,
		opens,
	],
] as const)(
	"opens a chosen case whose list filter %s as each platform checks it",
	async (_filter, filter, webApps, android) => {
		const webAppsOpening = await openChosen(filter, webAppsDevice());
		const androidOpening = await openChosen(filter, androidDevice());
		/* The case the form opens on is refused on the form's own list. */
		const onList = (expected: typeof webApps | typeof android, list: string) =>
			expected.kind === "record-not-selectable"
				? { ...expected, refused: "own", menu: list, laterLists: [] }
				: expected;
		if (webApps.kind === "opening")
			expect(webAppsOpening.opening.kind).toBe("opening");
		else
			expect(webAppsOpening.opening).toEqual(
				onList(webApps, webAppsOpening.list),
			);
		if (android.kind === "opening")
			expect(androidOpening.opening.kind).toBe("opening");
		else
			expect(androidOpening.opening).toEqual(
				onList(android, androidOpening.list),
			);
	},
	120_000,
);

it("answers a chosen case the worker's device does not hold as unavailable on both platforms", async () => {
	for (const device of [webAppsDevice(), androidDevice()])
		expect((await openChosen(draw(2), device, "visitor")).opening).toEqual({
			kind: "record-unavailable",
		});
}, 120_000);

/** A parent chosen on the Households list before its member: the opening
 *  checks it as the menu's own choice is checked, so Android keeps the
 *  household its list showed and Web Apps, which walks every choice of the
 *  entry again, refuses it with "Could not select case". */
async function openUnderChosenParent(
	filter: Expression,
	device: ReturnType<typeof webAppsDevice>,
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic chosen case filter secret");
	seeded += 1;
	const app = `chosen-parent-filter-${seeded}`;
	const households = testUuid(`chosen-parent-households-${seeded}`);
	const doc = buildDoc({
		appId: app,
		caseTypes: [
			{ name: "household", properties: [] },
			{ name: "member", parent_type: "household", properties: [] },
		],
		modules: [
			{
				uuid: households,
				name: "Households",
				caseType: "household",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					filter,
				},
				forms: [
					{
						name: "Visit household",
						type: "followup",
						fields: [{ kind: "text", id: "note", label: "Note" }],
					},
				],
			},
			{
				name: "Members",
				caseType: "member",
				parentCaseModuleUuid: households,
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit member",
						type: "followup",
						fields: [{ kind: "text", id: "seen", label: "Seen" }],
					},
				],
			},
		],
	});
	await h.seedProjectMember(member.id, project, "editor");
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')
		ON CONFLICT (id) DO NOTHING`,
		[member.session, member.id],
	);
	const household = `household-${seeded}`;
	const person = `member-${seeded}`;
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,$4,'household','Household','open',$3,'{}'),
		       ($1,$2,$5,'member','Member','open',$3,'{}')`,
		[app, project, member.id, household, person],
	);
	await pool.query(
		`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		VALUES ($1,$2,'household','parent','child',1)`,
		[person, household],
	);
	const module = doc.moduleOrder[1];
	const opening = await readFormOpeningAction(
		{
			app,
			module,
			form: doc.formOrder[module][0],
			entry: testUuid(`chosen-parent-filter-entry-${seeded}`),
			run: testUuid(`chosen-parent-filter-run-${seeded}`),
			blueprintDigest: await blueprintRevisionDigest(doc),
			bound: [person],
			parentChoices: { [households]: [household] },
		},
		device,
	);
	return { opening, list: households, laterLists: [module] };
}

it.each([
	["draws random() and keeps no case", draw(0), notSelectable(true), opens],
	[
		"draws uuid() and keeps no case",
		neverIdentified,
		notSelectable(true),
		opens,
	],
	["draws random() and keeps every case", draw(2), opens, opens],
	[
		"draws nothing and keeps another case",
		named("Other", "household"),
		notSelectable(false),
		{ kind: "reopen" },
	],
] as const)(
	"opens under a parent whose list filter %s as each platform checks it",
	async (_filter, filter, webApps, android) => {
		const webAppsOpening = await openUnderChosenParent(filter, webAppsDevice());
		const androidOpening = await openUnderChosenParent(filter, androidDevice());
		/* The household is refused on the Households list, the earlier list
		 * the worker goes back to. */
		if (webApps.kind === "opening")
			expect(webAppsOpening.opening.kind).toBe("opening");
		else
			expect(webAppsOpening.opening).toEqual({
				...webApps,
				refused: "parent",
				menu: webAppsOpening.list,
				laterLists: webAppsOpening.laterLists,
			});
		if (android.kind === "opening")
			expect(androidOpening.opening.kind).toBe("opening");
		else expect(androidOpening.opening).toMatchObject(android);
	},
	120_000,
);
