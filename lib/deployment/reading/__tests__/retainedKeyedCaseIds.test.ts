import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { planPlacements } from "@/lib/commcare/placement";
import { retainedKeyedCaseIds } from "@/lib/commcare/reader/caseManagement/retainedKeyedCaseIds";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { formField, term } from "@/lib/domain/expression";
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

it("attributes a key to the published writer when a local replacement uses the same case block", () => {
	const published = keyedCreateApp();
	const [form] = Object.values(published.forms);
	const original = form.caseOperations?.find(
		({ action }) => action === "create",
	);
	const placement =
		original &&
		planPlacements(published, form.uuid).placements.get(original.uuid)
			?.placement;
	if (original?.action !== "create" || placement?.kind !== "save-to-case")
		throw new Error("Missing the published keyed create.");
	original.placement = placement;
	const { source } = servedHqApp(published, 1);
	if (typeof source.body !== "string") throw new Error("Missing HQ source.");
	const baseline = normalizeHqAppSource(JSON.parse(source.body));
	if ("malformed" in baseline) throw new Error("Missing normalized HQ source.");
	const current = structuredClone(published);
	current.forms[form.uuid].caseOperations = [
		{
			...original,
			uuid: testUuid("a local replacement for the same case block"),
		},
	];
	expect(
		retainedKeyedCaseIds(
			current,
			sourceFromBaseline(baseline.normalized),
			published,
		),
	).toEqual([
		{
			formUuid: form.uuid,
			operationUuid: original.uuid,
			caseType: original.caseType,
			prefix: EMITTED_KEYED_PREFIX,
		},
	]);
});

it.each(["added-form", "removed-form", "renamed-root"] as const)(
	"uses the source's keyed writer across a comparison with a %s",
	(change) => {
		const recorded = keyedCreateApp();
		const [form] = Object.values(recorded.forms);
		const writer = form.caseOperations?.find(
			({ action }) => action === "create",
		);
		const placement =
			writer &&
			planPlacements(recorded, form.uuid).placements.get(writer.uuid)
				?.placement;
		if (!writer || placement?.kind !== "save-to-case")
			throw new Error("Missing the recorded keyed writer.");
		writer.placement = placement;
		const other = structuredClone(recorded);
		if (change === "renamed-root") form.dataRootName = "survey";
		else delete other.forms[form.uuid];
		const { source } = servedHqApp(recorded, 2);
		if (typeof source.body !== "string") throw new Error("Missing HQ source.");
		const baseline = normalizeHqAppSource(JSON.parse(source.body));
		if ("malformed" in baseline)
			throw new Error("Missing normalized HQ source.");
		const [current, previouslyPublished] =
			change === "removed-form" ? [other, recorded] : [recorded, other];
		expect(
			retainedKeyedCaseIds(
				current,
				sourceFromBaseline(baseline.normalized),
				previouslyPublished,
			),
		).toEqual([
			{
				formUuid: form.uuid,
				operationUuid: writer.uuid,
				caseType: writer.caseType,
				prefix: EMITTED_KEYED_PREFIX,
			},
		]);
	},
);

it("reads the repeated block as unkeyed when its saved ID now comes from UUID", () => {
	const formUuid = testUuid("repeated create form");
	const repeat = testUuid("repeated create repeat");
	const key = testUuid("repeated create key");
	const writer = testUuid("repeated create writer");
	const previous = buildDoc({
		appId: keyedCreateApp().appId,
		caseTypes: [{ name: "sample", properties: [] }],
		modules: [
			{
				name: "Samples",
				forms: [
					{
						uuid: formUuid,
						name: "Collect",
						type: "survey",
						fields: [
							f({
								uuid: repeat,
								id: "samples",
								kind: "repeat",
								children: [f({ uuid: key, id: "code", kind: "text" })],
							}),
						],
					},
				],
			},
		],
	});
	const form = previous.forms[formUuid];
	form.caseOperations = [
		{
			uuid: writer,
			id: "sample",
			action: "create",
			caseType: "sample",
			forEach: { repeat },
			target: { kind: "new", idFrom: key },
			name: term(formField(key)),
		},
	];
	const placement = planPlacements(previous, formUuid).placements.get(
		writer,
	)?.placement;
	if (placement?.kind !== "save-to-case")
		throw new Error("Missing repeat placement.");
	form.caseOperations[0].placement = placement;
	const current = structuredClone(previous);
	const replacement = current.forms[formUuid].caseOperations?.[0];
	if (replacement?.action !== "create")
		throw new Error("Missing repeated create.");
	replacement.target = { kind: "new" };
	const { source } = servedHqApp(current, 2);
	if (typeof source.body !== "string") throw new Error("Missing HQ source.");
	const baseline = normalizeHqAppSource(JSON.parse(source.body));
	if ("malformed" in baseline) throw new Error("Missing normalized HQ source.");
	expect(
		retainedKeyedCaseIds(
			current,
			sourceFromBaseline(baseline.normalized),
			previous,
		),
	).toEqual([]);
});

it("recovers the original key namespace even when the case type is answered by the worker", () => {
	const doc = keyedCreateApp();
	const [form] = Object.values(doc.forms);
	const operation = form.caseOperations?.find(
		({ action }) => action === "create",
	);
	if (
		operation?.action !== "create" ||
		operation.target.kind !== "new" ||
		operation.target.idFrom === undefined
	)
		throw new Error("Missing keyed create.");
	operation.caseType = "";
	operation.typeExpression = term(formField(operation.target.idFrom));
	const placement = planPlacements(doc, form.uuid).placements.get(
		operation.uuid,
	)?.placement;
	if (placement?.kind !== "save-to-case")
		throw new Error("Missing calculated create placement.");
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
			caseType: "",
			prefix: authoredCaseIdPrefix({
				appId: doc.appId,
				formUuid: form.uuid,
				operationUuid: operation.uuid,
				caseType: "",
			}),
		},
	]);
});
