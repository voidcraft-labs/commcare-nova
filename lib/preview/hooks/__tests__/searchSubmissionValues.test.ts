// @vitest-environment happy-dom
// A search's device values are worked out once per submission and sent as
// they were kept: Results waits while they are pending, and a value kept for
// one submission is never sent for another.

import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { simpleSearchInputDef } from "@/lib/domain";
import {
	eq,
	ifExpr,
	input,
	literal,
	matchAll,
	prop,
	sessionContext,
	whenInput,
} from "@/lib/domain/expression";
import { androidDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { previewAsMe } from "@/lib/preview/engine/identity";
import { searchCsqlRejected } from "@/lib/preview/engine/searchCsqlRuntime";
import {
	searchWorld,
	submittedSearchDeviceValues,
	useSubmittedSearchDeviceValues,
} from "../useSearchCsqlRuntime";

const device = androidDevice();
const worker = previewAsMe({ id: "worker", name: "Worker" });
vi.mock("@/lib/session/hooks", () => ({
	usePreviewDevice: () => device,
}));
vi.mock("@/lib/preview/hooks/useSelectedPreviewIdentity", () => ({
	useSelectedPreviewIdentity: () => worker,
}));
vi.mock("@/lib/preview/engine/provider", () => ({
	useBuilderFormEngine: () => ({}),
}));
vi.mock("@/lib/preview/engine/useNavigationDeviceCases", () => ({
	useNavigationDeviceCases: () => ({ snapshot: null }),
	useDeviceCaseDatabaseLoad: () => ({ status: "idle" }),
}));
vi.mock("@/lib/preview/engine/useLookupPreviewData", () => ({
	usePreviewLookupStatus: () => ({ kind: "idle" }),
}));

it("rebuilds a Search action in both directions when a live edit changes the request behind the same answers", async () => {
	const moduleUuid = testUuid("edited-action");
	const id = testUuid("phone");
	const document = (target: "direct" | "alias" | "worker", label = "Phone") =>
		buildDoc({
			caseTypes: [
				{
					name: "person",
					properties: [{ name: "phone", label: "Phone", data_type: "text" }],
				},
			],
			modules: [
				{
					uuid: moduleUuid,
					name: "People",
					caseType: "person",
					caseSearchConfig: { workflow: "listFirst" },
					caseListConfig: {
						...caseListConfig([]),
						searchInputs: [
							simpleSearchInputDef(
								id,
								"phone",
								label,
								"text",
								target === "alias" ? "case_name" : "phone",
							),
							simpleSearchInputDef(
								testUuid("other"),
								"other",
								"Other",
								"text",
								"case_name",
							),
						],
						...(target === "worker" && {
							searchCondition: ifExpr(
								eq(sessionContext("username"), literal("Worker")),
								whenInput(
									input(id),
									eq(prop("person", "case_name"), input(id)),
								),
								matchAll(),
							),
						}),
					},
				},
			],
		});
	const submitted = {
		key: "same-press",
		answers: new Map([["phone", `O'Brien said "hello"`]]),
	};
	const { result, rerender, unmount } = renderHook(
		(doc) =>
			useSubmittedSearchDeviceValues({
				doc,
				moduleUuid,
				submission: submitted,
				liveAction: true,
				sessionData: {},
			}),
		{ initialProps: document("direct") },
	);
	const ready = () => {
		if (result.current.kind !== "ready")
			throw new Error("Search has no request yet.");
		return result.current.value;
	};
	try {
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const first = ready();
		rerender(document("direct", "Telephone"));
		expect(ready()).toBe(first);
		for (const target of ["alias", "direct", "worker", "direct"] as const) {
			rerender(document(target));
			expect(result.current.kind).toBe("pending");
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			const wire = ready();
			expect(wire !== undefined && searchCsqlRejected(wire)).toBe(
				target !== "direct",
			);
		}
	} finally {
		unmount();
	}
});

const submission = { key: "search-b", answers: new Map([["name", "Ada"]]) };
const value = { segments: { '0:["right"]': "Ada" }, choices: {} };

describe("submittedSearchDeviceValues", () => {
	it("sends nothing without a submission", () => {
		expect(submittedSearchDeviceValues(undefined, [], "ready")).toEqual({
			kind: "none",
		});
	});

	it("waits for a submission none were kept for", () => {
		expect(
			submittedSearchDeviceValues(
				submission,
				[undefined, { key: "search-a", values: { value, source: "rows" } }],
				"ready",
			),
		).toEqual({ kind: "pending" });
	});

	it("sends the values kept for the submission, the module's search first", () => {
		const kept = {
			value: { ...value, choices: { "0": true } },
			source: "rows",
		};
		expect(
			submittedSearchDeviceValues(
				submission,
				[
					{ key: "search-b", values: kept },
					{ key: "search-b", values: { value, source: "rows" } },
				],
				"ready",
			),
		).toEqual({ kind: "ready", value: kept.value });
		expect(
			submittedSearchDeviceValues(
				submission,
				[
					undefined,
					{ key: "search-b", values: { value: undefined, source: "rows" } },
				],
				"failed",
			),
		).toEqual({ kind: "ready", value: undefined });
	});

	it("fails a submission whose world failed to load, rather than waiting", () => {
		expect(submittedSearchDeviceValues(submission, [], "failed")).toEqual({
			kind: "unavailable",
		});
		expect(submittedSearchDeviceValues(submission, [], "waiting")).toEqual({
			kind: "pending",
		});
	});
});

describe("searchWorld", () => {
	const cases = { rows: [], indices: [] };
	const world = (
		readsCaseDatabase: boolean,
		deviceCases: typeof cases | null,
		deviceCasesLoad: "idle" | "loading" | "ready" | "error",
		lookup = "data",
		session: { readonly identityPending?: true } = {},
	) =>
		searchWorld({
			session,
			readsCaseDatabase,
			deviceCases,
			deviceCasesLoad,
			lookup: { kind: lookup },
		});

	it("waits for the device's cases only for a search that reads them", () => {
		expect(world(true, null, "loading")).toBe("waiting");
		expect(world(true, cases, "ready")).toBe("ready");
		// An app whose forms read no cases never loads them: a search that
		// reads none sends at once.
		expect(world(false, null, "idle")).toBe("ready");
		expect(world(false, null, "loading")).toBe("ready");
	});

	it("fails a search that reads the device's cases when their load failed", () => {
		expect(world(true, null, "error")).toBe("failed");
		// A search that reads none is not held by their failure.
		expect(world(false, null, "error")).toBe("ready");
	});

	it("waits for the worker while the session has none, whatever else is ready", () => {
		const pending = { identityPending: true } as const;
		expect(world(false, null, "idle", "data", pending)).toBe("waiting");
		expect(world(true, cases, "ready", "data", pending)).toBe("waiting");
		// A session still waiting is not a failed world: the worker arrives.
		expect(world(true, null, "error", "data", pending)).toBe("waiting");
		expect(world(true, cases, "ready", "data")).toBe("ready");
	});

	it("waits for lookups still loading", () => {
		expect(world(false, null, "idle", "loading")).toBe("waiting");
		expect(world(true, cases, "ready", "idle")).toBe("ready");
		expect(world(true, cases, "ready", "error")).toBe("ready");
	});
});
