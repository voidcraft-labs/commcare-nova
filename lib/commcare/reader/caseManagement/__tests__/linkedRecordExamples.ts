import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";

export const linkedExamples = [
	[
		"hq-case-management/write-through-an-unfixed-parent",
		0,
		1,
		"parent",
		"members",
		"/data/members",
		7,
	],
	[
		"hq-case-management/whole-number-through-the-user-link",
		0,
		1,
		"user",
		"members",
		"/data/members",
		7,
	],
	[
		"hq-case-management/write-through-a-user-index",
		1,
		0,
		"user",
		"status_note",
		"/data/status_note",
		"One visit",
	],
	[
		"hq-advanced/first-load-writes-through-an-unbound-parent",
		1,
		0,
		"parent",
		"last_member_visit",
		"/data/visited_on",
		"2026-01-30",
	],
	[
		"hq-advanced/first-load-writes-through-worker-index",
		1,
		0,
		"user",
		"last_member_visit",
		"/data/visited_on",
		"2026-01-30",
	],
	[
		"hq-case-management/write-through-an-unfixed-host",
		0,
		1,
		"host",
		"members",
		"/data/members",
		7,
	],
	[
		"hq-case-management/write-through-parent-user-host-user",
		0,
		1,
		"parent/user/host/user",
		"members",
		"/data/members",
		7,
	],
	[
		"hq-case-management/write-through-user-then-parent",
		1,
		0,
		"user/parent",
		"status_note",
		"/data/status_note",
		"One visit",
	],
	[
		"hq-advanced/first-load-write-through-an-unfixed-host",
		1,
		0,
		"host",
		"last_member_visit",
		"/data/visited_on",
		"2026-01-30",
	],
	[
		"hq-advanced/first-load-write-through-host-user-parent-host",
		1,
		0,
		"host/user/parent/host",
		"last_member_visit",
		"/data/visited_on",
		"2026-01-30",
	],
	[
		"hq-advanced/first-load-write-through-user-then-parent",
		1,
		0,
		"user/parent",
		"last_member_visit",
		"/data/visited_on",
		"2026-01-30",
	],
] as const;

/** Apply the retained matrix variant's own edit to the exact retained HQ response. */
export async function readLinkedExample(
	id: string,
	appId: string,
	linkedKey?: string,
) {
	const variants: {
		id: string;
		base: string;
		change: { op: string; pointer: string; value: unknown };
	}[] = JSON.parse(readFileSync("proof/matrix/variants.json", "utf8"));
	const variant = variants.find((row) => row.id === id);
	if (variant?.change.op !== "set-json") throw new Error(id);
	const source = JSON.parse(
		readFileSync(`proof/hq-apps/${variant.base}/app-source.json`, "utf8"),
	);
	const body = JSON.parse(source.body);
	const parts = variant.change.pointer
		.slice(1)
		.split("/")
		.map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
	const key = parts.pop();
	if (!key) throw new Error(id);
	parts.reduce((parent, part) => parent[part], body)[linkedKey ?? key] =
		variant.change.value;
	const outcome = readHqApp(
		await inputFor(body, {
			appId,
			saveOnlyEditedApplied: true,
			caseListActionsApplied: true,
		}),
	);
	if (outcome.kind !== "read")
		throw new Error(
			`${id} (${linkedKey ?? key}): ${JSON.stringify(outcome.findings)}`,
		);
	const declaration = outcome.draft.declaration;
	if (declaration.kind !== "choices") throw new Error("No platform offered");
	const verdict = mutationCommitVerdict(
		outcome.draft.doc,
		declaration.choices[declaration.proposed]?.mutations ?? [],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	if (!verdict.ok) throw new Error("Case write failed admission");
	return verdict.nextDoc;
}
