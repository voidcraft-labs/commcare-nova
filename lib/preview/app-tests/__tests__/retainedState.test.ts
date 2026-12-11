// A checkpoint retained under an earlier session contract rehydrates into the
// current one. A session retained while claims were session state still
// carries its `claimedCaseIds`; a claim is now a claim row in the journey's
// namespace, so the stored list is read and dropped. A session retained
// before after-submit stacks existed has none pending. A session saved before
// Time readings carried their provenance is asked to start again.

import { expect, it } from "vitest";
import { proseText } from "@/lib/domain";
import { EMPTY_AFTER_SUBMIT_STACK } from "../../afterSubmitStack";
import {
	localDeviceCasePatch,
	overlayCaseDatabasePatch,
} from "../../engine/caseDatabasePatch";
import type { CaseDatabaseSnapshot } from "../../engine/xpathInstances";
import { restoreAppTestState } from "../retainedState";

const EMPTY_CASES = { rows: [], indices: [] };

it("keeps known UTC clocks on untouched cases across a bounded submission and restore", () => {
	const clock = "07:00:00.000Z";
	const untouched = {
		case_id: "clock-case",
		app_id: "app",
		case_type: "visit",
		owner_id: "worker",
		status: "open" as const,
		opened_on: new Date("2026-08-01T00:00:00.000Z"),
		modified_on: new Date("2026-08-02T00:00:00.000Z"),
		closed_on: null,
		case_name: "A visit with an arrival clock",
		external_id: null,
		parent_case_id: null,
		properties: { arrival: clock },
	};
	const closed = {
		...untouched,
		case_id: "closed-case",
		status: "closed" as const,
		closed_on: new Date("2026-08-02T00:00:00.000Z"),
		properties: {},
		deviceDiffersFromRestore: true as const,
	};
	const updated: CaseDatabaseSnapshot = {
		rows: [closed],
		indices: [],
		legacyTimeTagsKnown: true,
		propertyTypes: { visit: { arrival: "time" } },
	};
	const patch = localDeviceCasePatch(updated);
	if (!patch) throw new Error("Expected the just-closed case on the device.");
	const deviceCases = overlayCaseDatabasePatch(
		{ rows: [untouched], indices: [], legacyTimeTagsKnown: true },
		patch,
	);
	const state = restoreAppTestState(
		{
			primarySessionId: "primary",
			sessionOrder: ["primary"],
			sessions: { primary: storedSession({ deviceCases }) },
		},
		[
			{
				name: "visit",
				properties: [
					{ name: "arrival", label: proseText("Arrival"), data_type: "time" },
				],
			},
		],
	);
	const retained = state.sessions.primary.deviceCases;
	expect(retained.legacyTimeTagsKnown).toBe(true);
	expect(retained.propertyTypes).toEqual(updated.propertyTypes);
	expect(
		retained.rows.find((row) => row.case_id === "clock-case"),
	).toMatchObject({
		properties: { arrival: clock },
	});
	expect(
		retained.rows.find((row) => row.case_id === "clock-case")?.legacy_time_tags
			?.arrival,
	).toBeUndefined();
	expect(
		retained.rows.find((row) => row.case_id === "closed-case")?.status,
	).toBe("closed");
});

it("asks a session saved before Time readings carried their provenance to start again", () => {
	const visitTypes = [
		{
			name: "visit",
			properties: [
				{
					name: "arrival",
					label: proseText("Arrival"),
					data_type: "time" as const,
				},
			],
		},
	];
	const deviceCases = {
		rows: [
			{
				case_id: "clock-case",
				app_id: "app",
				case_type: "visit",
				owner_id: "worker",
				status: "open",
				opened_on: null,
				modified_on: null,
				closed_on: null,
				case_name: "A visit with an arrival clock",
				external_id: null,
				parent_case_id: null,
				properties: { arrival: "07:00:00.000Z" },
			},
		],
		indices: [],
	};
	const restore = (cases: Record<string, unknown>) =>
		restoreAppTestState(
			{
				primarySessionId: "primary",
				sessionOrder: ["primary"],
				sessions: { primary: storedSession({ deviceCases: cases }) },
			},
			visitTypes,
		);
	expect(() => restore(deviceCases)).toThrow(
		"This test's worker session was saved before Nova changed how it reads Time values. You can finish this test without a session ID and start a new test.",
	);
	expect(
		restore({ ...deviceCases, legacyTimeTagsKnown: true }).sessions.primary
			.deviceCases.rows[0]?.legacy_time_tags,
	).toBeUndefined();
});

it("continues a session saved before Time provenance that a later UTC clock joins", () => {
	const visitTypes = [
		{
			name: "visit",
			properties: [
				{
					name: "arrival",
					label: proseText("Arrival"),
					data_type: "time" as const,
				},
			],
		},
	];
	const visit = {
		case_id: "clock-case",
		app_id: "app",
		case_type: "visit",
		owner_id: "worker",
		status: "open" as const,
		opened_on: null,
		modified_on: null,
		closed_on: null,
		case_name: "A visit not yet arrived",
		external_id: null,
		parent_case_id: null,
		properties: {},
	};
	const restore = (cases: CaseDatabaseSnapshot) =>
		restoreAppTestState(
			{
				primarySessionId: "primary",
				sessionOrder: ["primary"],
				sessions: { primary: storedSession({ deviceCases: cases }) },
			},
			visitTypes,
		).sessions.primary.deviceCases;
	/* Saved before the marker existed, holding no clock: nothing in it needs
	 * provenance, so it is restored as a current snapshot. */
	const restored = restore({ rows: [visit], indices: [] });
	expect(restored.legacyTimeTagsKnown).toBe(true);
	/* A later submission saves an arrival that keeps an explicit UTC offset,
	 * as a case-to-case copy of such a value does. */
	const arrived = {
		...visit,
		properties: { arrival: "07:00:00.000Z" },
		deviceDiffersFromRestore: true as const,
	};
	const patch = localDeviceCasePatch({
		rows: [arrived],
		indices: [],
		legacyTimeTagsKnown: true,
		propertyTypes: { visit: { arrival: "time" } },
	});
	if (!patch) throw new Error("Expected the saved arrival on the device.");
	const continued = restore(overlayCaseDatabasePatch(restored, patch));
	expect(continued.legacyTimeTagsKnown).toBe(true);
	expect(continued.rows[0]?.properties).toEqual({ arrival: "07:00:00.000Z" });
});

function storedSession(extra: Record<string, unknown> = {}) {
	return {
		language: "en",
		platform: "web-apps",
		androidDeviceId: "install",
		personaUuid: null,
		screen: { kind: "home" },
		history: [],
		selections: {},
		deviceCases: EMPTY_CASES,
		...extra,
	};
}

it("rehydrates a session that stored claimed case ids without them", () => {
	const state = restoreAppTestState({
		primarySessionId: "primary",
		sessionOrder: ["primary", "second"],
		sessions: {
			primary: storedSession(),
			second: storedSession({ claimedCaseIds: ["case-1"] }),
		},
	});
	const restored = {
		...storedSession(),
		afterSubmitStack: EMPTY_AFTER_SUBMIT_STACK,
	};
	expect(state.sessions.primary).toEqual(restored);
	expect(state.sessions.second).toEqual(restored);
	expect(state.sessions.second).not.toHaveProperty("claimedCaseIds");
});

it("rehydrates the device world a pending frame back to the preceding task carries", () => {
	const row = {
		case_id: "case-1",
		app_id: "app",
		case_type: "visit",
		owner_id: "worker",
		status: "open",
		opened_on: "2026-08-01T00:00:00.000Z",
		modified_on: "2026-08-02T00:00:00.000Z",
		closed_on: null,
		case_name: "Visit",
		external_id: null,
		parent_case_id: null,
		properties: {},
	};
	const state = restoreAppTestState({
		primarySessionId: "primary",
		sessionOrder: ["primary"],
		sessions: {
			primary: storedSession({
				afterSubmitStack: {
					pending: [
						{
							route: {
								route: {
									kind: "previous-task",
									task: {
										destination: { kind: "home" },
										selections: {},
										caseDatabase: { rows: [row], indices: [] },
									},
								},
								selections: {},
							},
							landing: [],
						},
					],
					snapshot: [],
				},
			}),
		},
	});
	const frame = state.sessions.primary.afterSubmitStack.pending[0]?.route;
	if (frame?.route.kind !== "previous-task")
		throw new Error("Expected the pending previous task to survive.");
	expect(frame.route.task.caseDatabase.rows[0]?.opened_on).toEqual(
		new Date("2026-08-01T00:00:00.000Z"),
	);
	expect(state.sessions.primary.afterSubmitStack.snapshot).toEqual([]);
});
