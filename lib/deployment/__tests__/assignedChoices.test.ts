import { expect, it, vi } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { wireTable } from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { proseText } from "@/lib/domain";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import { verifyAssignedChoices } from "../assignedChoices";

/* The audience CommCare HQ answers is the only service this boundary asks;
 * an empty one keeps every worker loop out of the way, so what is left is
 * which tables the result vouches for. */
vi.mock("@/lib/commcare/hq/lookupAudience", () => ({
	readHqMobileLookupPrincipals: vi.fn(async () => []),
	readHqWebLookupPrincipals: vi.fn(async () => []),
}));

function assignedTable(tag: string): LookupTableDefinition {
	return {
		...wireTable(tag, [
			{ name: "value", type: "text" },
			{ name: "label", type: "text" },
		]),
		workerAccess: "assigned",
	};
}

function choiceFrom(id: string, table: LookupTableDefinition) {
	const [value, label] = table.columns;
	return f({
		kind: "single_select",
		id,
		label: proseText(id),
		optionsSource: {
			kind: "lookup",
			tableId: table.id,
			valueColumnId: value.id,
			labelColumnId: label.id,
		},
	});
}

it("names a choice table workers receive by assignment that no delivery binds, beside one that is bound", async () => {
	const bound = assignedTable("bound_rows");
	const unbound = assignedTable("unbound_rows");
	const doc = buildDoc({
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							choiceFrom("bound_choice", bound),
							choiceFrom("unbound_choice", unbound),
						],
					},
				],
			},
		],
	});
	const result = await verifyAssignedChoices({
		doc,
		snapshot: {
			kind: "available",
			projectId: "project-assigned-choices",
			projectRevision: parseLookupRevision("1"),
			definitions: [bound, unbound],
			rowsByTable: new Map(),
		},
		creds: {
			server: "production",
			username: "builder@example.org",
			apiKey: "key",
		} satisfies CommCareCredentials,
		domain: "clinic",
		targetAppId: undefined,
		owned: new Map([
			[
				bound.id,
				{
					byRow: new Map(),
					idsByRow: new Map(),
					remoteGroups: [],
					localDigest: "local",
					digest: "owners",
				},
			],
		]) as Parameters<typeof verifyAssignedChoices>[0]["owned"],
		workbooks: new Map(),
	});
	const codes = (id: LookupTableId) =>
		result.findings.get(id)?.map((finding) => finding.code);
	expect(codes(bound.id)).toEqual([]);
	expect(codes(unbound.id)).toEqual(["LOOKUP_WORKER_SOURCE_UNAVAILABLE"]);
	expect(result.delivery.has(bound.id)).toBe(true);
	expect(result.delivery.has(unbound.id)).toBe(false);
});
