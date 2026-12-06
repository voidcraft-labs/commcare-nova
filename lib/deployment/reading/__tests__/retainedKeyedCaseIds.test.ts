import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { planPlacements } from "@/lib/commcare/placement";
import { retainedKeyedCaseIds } from "@/lib/commcare/reader/caseManagement/retainedKeyedCaseIds";
import { sourceFromBaseline } from "@/lib/deployment/hqChanges/baselineSource";
import { normalizeHqAppSource } from "@/lib/deployment/hqSourceBaseline";
import {
	EMITTED_KEYED_PREFIX,
	keyedCreateApp,
	servedHqApp,
} from "./servedHqApp";

it.each([false, true])(
	"recovers only keys from the saved HQ source with a local addition: %s",
	(localAddition) => {
		let doc = keyedCreateApp();
		const [form] = Object.values(doc.forms);
		const operation = form.caseOperations?.find(
			(one) => one.action === "create",
		);
		const placement =
			operation &&
			planPlacements(doc, form.uuid).placements.get(operation.uuid)?.placement;
		if (!operation || placement?.kind !== "save-to-case")
			throw new Error("Missing keyed create placement.");
		operation.placement = placement;
		const { source } = servedHqApp(doc, 1);
		if (typeof source.body !== "string") throw new Error("Missing HQ source.");
		const baseline = normalizeHqAppSource(JSON.parse(source.body));
		if ("malformed" in baseline)
			throw new Error("Missing normalized HQ source.");
		if (localAddition) {
			const localForm = testUuid("second target only");
			const localOperation: typeof operation = {
				...operation,
				uuid: testUuid("other keyed change"),
				id: "other_sample",
				placement: undefined,
			};
			const updatedForm = {
				...form,
				caseOperations: [...(form.caseOperations ?? []), localOperation],
			};
			const expanded = {
				...doc,
				forms: { ...doc.forms, [form.uuid]: updatedForm },
			};
			const otherPlacement = planPlacements(expanded, form.uuid).placements.get(
				localOperation.uuid,
			)?.placement;
			if (otherPlacement?.kind !== "save-to-case")
				throw new Error("Missing the other target's placement.");
			localOperation.placement = otherPlacement;
			const unpublishedForm = {
				...form,
				uuid: localForm,
				name: "Other target",
				caseOperations: [
					{ ...localOperation, uuid: testUuid("another target's key") },
				],
			};
			doc = {
				...expanded,
				forms: { ...expanded.forms, [localForm]: unpublishedForm },
			};
		}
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
	},
);

it("does not attribute a saved HQ key to an unpublished Nova case type", () => {
	const doc = keyedCreateApp();
	const [form] = Object.values(doc.forms);
	const write = form.caseOperations?.find(({ action }) => action === "create");
	const placement =
		write &&
		planPlacements(doc, form.uuid).placements.get(write.uuid)?.placement;
	if (write?.action !== "create" || placement?.kind !== "save-to-case")
		throw new Error("Missing the keyed create.");
	write.placement = placement;
	const { source } = servedHqApp(doc, 1);
	if (typeof source.body !== "string") throw new Error("Missing HQ source.");
	const baseline = normalizeHqAppSource(JSON.parse(source.body));
	if ("malformed" in baseline) throw new Error("Missing normalized HQ source.");
	write.caseType = "patient";
	expect(
		retainedKeyedCaseIds(doc, sourceFromBaseline(baseline.normalized)),
	).toEqual([]);
});
