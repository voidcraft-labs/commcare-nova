/**
 * A form whose opening assigns a case ID is mounted from the checkpoint the
 * server's opening evaluation returns. The server is not the phone: it holds
 * no sensor fix, so its checkpoint must not tell the phone it had none. The
 * failure: the checkpoint records "no fix" and the mounted Android entry
 * writes `meta/location` blank and submits without the fix a fresh entry of
 * the same form keeps.
 */
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { literal, term } from "@/lib/domain/expression";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import type { CaseRow } from "../caseDataBindingTypes";
import { buildEngineInput } from "../engineInput";
import { entrySessionData } from "../entrySessionData";
import { evaluateAuthorizedFormOpeningSnapshot } from "../evaluateFormSnapshot";
import { FormEngine } from "../formEngine";
import { previewAsMe, previewSessionValues } from "../identity";
import { androidDevice } from "./fixtures/previewDevices";

const person: CaseRow = {
	case_id: "p-1",
	app_id: "eval",
	case_type: "person",
	owner_id: "member",
	status: "open",
	opened_on: null,
	modified_on: null,
	closed_on: null,
	case_name: "Bo",
	external_id: null,
	parent_case_id: null,
	properties: {},
};

it("keeps the phone's location fix on an Android form mounted from the server's opening", async () => {
	const located = buildDoc(
		{
			appId: "eval",
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					name: "People",
					caseType: "person",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									id: "captured_location",
									kind: "hidden",
									calculate: "string(/data/meta/location)",
								}),
							],
						},
					],
				},
			],
		},
		(built) => {
			for (const form of Object.values(built.forms))
				form.captureLocation = true;
		},
	);
	const formUuid = located.formOrder[located.moduleOrder[0]][0];
	const doc = editDoc(located, (doc) => {
		const form = doc.forms[formUuid];
		form.caseOperations = [
			...(form.caseOperations ?? []),
			{
				uuid: testUuid("located-visit-create"),
				id: "visit_record",
				action: "create",
				caseType: "person",
				target: { kind: "new", expr: term(literal("visit-1")) },
				name: term(literal("Visit record")),
			},
		];
	});
	assertAdmittedPreviewDoc(doc);
	const identity = previewAsMe({ id: "member", name: "Member" }, doc);
	if (!identity) throw new Error("Expected the worker's identity.");
	const cases = { rows: [person], indices: [] };
	const entryKey = "11111111-1111-4111-8111-111111111111";
	const device = androidDevice();
	const opened = await evaluateAuthorizedFormOpeningSnapshot(
		doc,
		{ formUuid, caseIds: ["p-1"], answers: [] },
		{
			identity,
			device,
			cases,
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		},
		{
			entryKey,
			includeActivity: false,
			session: entrySessionData(doc, formUuid, {
				appId: doc.appId,
				entryKey,
				boundCases: [{ caseId: "p-1" }],
				menuSelections: {},
				caseDatabase: cases,
				session: previewSessionValues(identity, device),
			}),
		},
	);
	const checkpoint = opened.openingCheckpoint;
	if (!checkpoint) throw new Error("The opening assigns a case ID.");

	const input = buildEngineInput(doc, formUuid, null);
	if (!input) throw new Error("Expected the form's engine input.");
	const locationFix = {
		latitude: 12.5,
		longitude: -73.25,
		altitude: 940,
		accuracy: 3,
	};
	const mount = (restored: boolean) =>
		new FormEngine(input, undefined, undefined, identity, null, cases, {
			device,
			entryKey,
			locationFix,
			...(restored && {
				restoredEntry: { checkpoint, preserveAllValues: true },
			}),
		});
	const fresh = mount(false);
	const mounted = mount(true);
	expect(fresh.getState("/data/captured_location").value).toBe(
		"12.5 -73.25 940.0 3.0",
	);
	expect(mounted.getState("/data/captured_location").value).toBe(
		fresh.getState("/data/captured_location").value,
	);
	expect(mounted.submissionLocationFix()).toEqual(locationFix);
});
