import { expect, it } from "vitest";
import { planPlacements } from "@/lib/commcare/placement";
import { retainedKeyedCaseIds } from "@/lib/commcare/reader/caseManagement/retainedKeyedCaseIds";
import { sourceFromBaseline } from "@/lib/deployment/hqChanges/baselineSource";
import { normalizeHqAppSource } from "@/lib/deployment/hqSourceBaseline";
import {
	EMITTED_KEYED_PREFIX,
	keyedCreateApp,
	servedHqApp,
} from "./servedHqApp";

it("recovers a keyed prefix from the saved form at its publication position", () => {
	const doc = keyedCreateApp();
	const [form] = Object.values(doc.forms);
	const operation = form.caseOperations?.find((one) => one.action === "create");
	const placement =
		operation &&
		planPlacements(doc, form.uuid).placements.get(operation.uuid)?.placement;
	if (!operation || placement?.kind !== "save-to-case")
		throw new Error("Missing keyed create placement.");
	operation.placement = placement;
	const { source } = servedHqApp(doc, 1);
	if (typeof source.body !== "string") throw new Error("Missing HQ source.");
	const baseline = normalizeHqAppSource(JSON.parse(source.body));
	if ("malformed" in baseline) throw new Error("Missing normalized HQ source.");
	expect(
		retainedKeyedCaseIds(doc, sourceFromBaseline(baseline.normalized)),
	).toEqual([
		{
			formUuid: form.uuid,
			operationUuid: operation.uuid,
			caseType: "sample",
			prefix: EMITTED_KEYED_PREFIX,
		},
	]);
});
