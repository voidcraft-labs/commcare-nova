import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { requireSession } from "@/lib/auth-utils";
import { probeHqProjectSpaceCompatibility } from "@/lib/commcare/client";
import { projectSpaceCompatibilityProbePlan } from "@/lib/commcare/projectSpaceCompatibility";
import { resolveAppAccess } from "@/lib/db/appAccess";
import { getHqCredentials } from "@/lib/db/settings";
import { projectSpaceConfirmations } from "@/lib/deployment/service";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { blueprintDocSchema } from "@/lib/domain";
import { projectSpaceCompatibilityForTarget } from "@/lib/publish/projectSpaceCompatibility";
import { POST } from "../route";

vi.mock("@/lib/auth-utils", () => ({ requireSession: vi.fn() }));
vi.mock("@/lib/db/appAccess", () => ({ resolveAppAccess: vi.fn() }));
vi.mock("@/lib/db/settings", () => ({ getHqCredentials: vi.fn() }));
/* The confirmation rows read the deployment ledger; their derivation and
 * state are `publishGates.postgres.test.ts`'s and `confirmations.ts`'s.
 * This route passes them through beside the report. */
vi.mock("@/lib/deployment/service", () => ({
	projectSpaceConfirmations: vi.fn(),
}));
vi.mock("@/lib/commcare/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/commcare/client")>()),
	probeHqProjectSpaceCompatibility: vi.fn(),
}));

function request(body: unknown) {
	return new NextRequest("http://localhost/api/test", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

function caseSearchDoc() {
	const doc = buildDoc({
		appId: "app-1",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseSearchConfig: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Patient" },
				]),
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
	const persisted = toPersistableDoc(doc);
	blueprintDocSchema.parse(persisted);
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return persisted;
}

beforeEach(() => {
	vi.mocked(requireSession).mockReset();
	vi.mocked(resolveAppAccess).mockReset();
	vi.mocked(getHqCredentials).mockReset();
	vi.mocked(probeHqProjectSpaceCompatibility).mockReset();
	vi.mocked(projectSpaceConfirmations).mockReset();
	vi.mocked(projectSpaceConfirmations).mockResolvedValue({
		plan_features: [],
		flat_location_fixture: null,
		connect_forwarder: null,
		form_entry_sync_off: null,
		commtrack_off: null,
		placement_moves: null,
	});
	vi.mocked(requireSession).mockResolvedValue({ user: { id: "u1" } } as never);
	vi.mocked(resolveAppAccess).mockResolvedValue({
		app: { blueprint: caseSearchDoc() },
		projectId: "project-1",
		role: "owner",
		actorUserId: "u1",
	} as never);
});

describe("POST /api/commcare/project-space-compatibility", () => {
	it("describes what the app needs without claiming a project space was checked", async () => {
		const response = await POST(request({ appId: "app-1" }));
		const body = (await response.json()) as {
			project_space_compatibility: {
				status: string;
				target_domain?: string;
				required_capabilities: Array<{ id: string; state: string }>;
			};
		};

		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(body.project_space_compatibility).toMatchObject({
			status: "not_checked",
			required_capabilities: [
				expect.objectContaining({ id: "case-search", state: "not_checked" }),
			],
		});
		expect(body.project_space_compatibility.target_domain).toBeUndefined();
		expect(JSON.stringify(body)).not.toMatch(/slug|namespace/);
		expect(resolveAppAccess).toHaveBeenCalledWith("app-1", "u1", "view");
		expect(getHqCredentials).not.toHaveBeenCalled();
		expect(probeHqProjectSpaceCompatibility).not.toHaveBeenCalled();
		expect(body).toMatchObject({
			plan_features: [],
			flat_location_fixture: null,
			connect_forwarder: null,
			form_entry_sync_off: null,
			commtrack_off: null,
			placement_moves: null,
		});
		expect(vi.mocked(projectSpaceConfirmations).mock.calls[0]?.[2]).toBeNull();
	});

	it("hands the dialog the move offer as the check states it", async () => {
		const offer = {
			reason: "save-to-case" as const,
			digest: "ab".repeat(32),
			moves: [
				{
					form: "Visit",
					change: "makes a new kid case",
					sentence:
						"In Visit, the change that makes a new kid case moves from a Save to Case block to Case Management.",
				},
			],
			asksChildCases: true,
		};
		vi.mocked(projectSpaceConfirmations).mockResolvedValueOnce({
			plan_features: [],
			flat_location_fixture: null,
			connect_forwarder: null,
			form_entry_sync_off: null,
			commtrack_off: null,
			placement_moves: offer,
		});
		const response = await POST(request({ appId: "app-1" }));
		expect(response.status).toBe(200);
		expect(
			((await response.json()) as { placement_moves: unknown }).placement_moves,
		).toEqual(offer);
	});

	it("blocks a selected project space when required app support is missing", async () => {
		vi.mocked(getHqCredentials).mockResolvedValueOnce({
			ok: true,
			creds: { username: "agent", apiKey: "secret", server: "india" },
			domain: { name: "clinic-space", displayName: "Clinic Space" },
		} as never);
		const plan = projectSpaceCompatibilityProbePlan(
			hydratePersistedBlueprint(caseSearchDoc()),
		);
		const capability = plan.capabilities[0]?.capability;
		const advisory = plan.advisories[0]?.advisory;
		if (!capability || !advisory) {
			throw new Error("Case Search compatibility plan is incomplete");
		}
		vi.mocked(probeHqProjectSpaceCompatibility).mockResolvedValueOnce({
			capabilities: [{ capability, state: "missing" }],
			advisories: [{ advisory, state: "available" }],
			availableAdvisories: ["large-search-performance"],
			report: projectSpaceCompatibilityForTarget(
				"clinic-space",
				[{ capability, state: "missing" }],
				[{ advisory, state: "available" }],
			),
			emptyCaseListText: null,
		});

		const response = await POST(
			request({ appId: "app-1", domain: "clinic-space" }),
		);
		const body = (await response.json()) as {
			project_space_compatibility: {
				status: string;
				target_domain?: string;
				blockers: Array<{ id: string; state: string }>;
			};
		};

		expect(body.project_space_compatibility).toMatchObject({
			status: "blocked",
			target_domain: "clinic-space",
			blockers: [
				expect.objectContaining({ id: "case-search", state: "missing" }),
			],
		});
		expect(JSON.stringify(body)).not.toMatch(/slug|namespace/);
		expect(getHqCredentials).toHaveBeenCalledWith("u1", "clinic-space");
		expect(vi.mocked(projectSpaceConfirmations).mock.calls[0]?.[2]).toEqual({
			server: "india",
			domain: "clinic-space",
		});
		expect(probeHqProjectSpaceCompatibility).toHaveBeenCalledWith(
			expect.objectContaining({ username: "agent" }),
			"clinic-space",
			expect.objectContaining({ capabilities: expect.any(Array) }),
		);
	});
});
