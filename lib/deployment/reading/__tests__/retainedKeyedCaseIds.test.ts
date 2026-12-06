import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { planPlacements } from "@/lib/commcare/placement";
import { readHqApp } from "@/lib/commcare/reader";
import { retainedKeyedCaseIds } from "@/lib/commcare/reader/caseManagement/retainedKeyedCaseIds";
import { sourceFromBaseline } from "@/lib/deployment/hqChanges/baselineSource";
import { normalizeHqAppSource } from "@/lib/deployment/hqSourceBaseline";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import {
	concat,
	eq,
	formField,
	idOf,
	ifExpr,
	literal,
	term,
} from "@/lib/domain/expression";
import { readBackInput, servedExport } from "./novaReading";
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

it.each(["generated UUID", "explicit ID"] as const)(
	"reads the repeated block as unkeyed when its saved ID is a %s",
	(kind) => {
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
		replacement.target =
			kind === "generated UUID"
				? { kind: "new" }
				: { kind: "new", expr: term(literal("case-123")) };
		const { source } = servedHqApp(current, 2);
		if (typeof source.body !== "string") throw new Error("Missing HQ source.");
		const baseline = normalizeHqAppSource(JSON.parse(source.body));
		if ("malformed" in baseline)
			throw new Error("Missing normalized HQ source.");
		expect(
			retainedKeyedCaseIds(
				current,
				sourceFromBaseline(baseline.normalized),
				previous,
			),
		).toEqual([]);
	},
);

it.each([
	"answer",
	"one result",
	"two known types",
	"literal concat with a space",
	"literal concat of a known type",
	"old ungrouped concat of a known type",
] as const)(
	"recovers a calculated key declaration with %s",
	async (sourceType) => {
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
		const answer = term(formField(operation.target.idFrom));
		operation.typeExpression =
			sourceType === "answer"
				? answer
				: sourceType === "literal concat with a space"
					? concat(term(literal("east")), term(literal(" region")))
					: sourceType.endsWith("of a known type")
						? concat(term(literal("sam")), term(literal("ple")))
						: ifExpr(
								eq(answer, term(literal("x"))),
								term(literal("sample")),
								term(
									literal(sourceType === "one result" ? "sample" : "patient"),
								),
							);
		const placement = planPlacements(doc, form.uuid).placements.get(
			operation.uuid,
		)?.placement;
		if (placement?.kind !== "save-to-case")
			throw new Error("Missing calculated create placement.");
		operation.placement = placement;
		const changed = structuredClone(doc);
		const replacement = changed.forms[form.uuid].caseOperations?.find(
			({ uuid }) => uuid === operation.uuid,
		);
		if (replacement?.action !== "create")
			throw new Error("Missing case writer.");
		replacement.uuid = testUuid("a locally replaced calculated create");
		replacement.caseType = "sample";
		delete replacement.typeExpression;
		const served = servedExport(doc);
		const ungroup = (xml: string) =>
			sourceType === "old ungrouped concat of a known type"
				? xml.replace(
						"(concat(&apos;sam&apos;, &apos;ple&apos;))",
						"concat(&apos;sam&apos;, &apos;ple&apos;)",
					)
				: xml;
		if (sourceType === "old ungrouped concat of a known type")
			rewriteAttachments(served, ungroup);
		const roundTrip = readHqApp(await readBackInput(doc, served));
		expect(roundTrip.kind === "account" ? roundTrip.findings : []).toEqual([]);
		expect(roundTrip.kind).toBe("read");
		if (roundTrip.kind === "read") {
			expect(
				roundTrip.draft.doc.forms[form.uuid].caseOperations,
			).toContainEqual(
				expect.objectContaining({
					uuid: operation.uuid,
					caseType: "",
					typeExpression: operation.typeExpression,
				}),
			);
		}
		const { source } = servedHqApp(doc, 1, ungroup);
		if (typeof source.body !== "string") throw new Error("Missing HQ source.");
		const baseline = normalizeHqAppSource(JSON.parse(source.body));
		if ("malformed" in baseline)
			throw new Error("Missing normalized HQ source.");
		expect(
			retainedKeyedCaseIds(
				changed,
				sourceFromBaseline(baseline.normalized),
				doc,
			),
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
	},
);

function rewriteAttachments(
	served: ReturnType<typeof servedExport>,
	rewrite: (xml: string) => string,
): void {
	const attachments = served.body._attachments as Record<string, string>;
	for (const [name, xml] of Object.entries(attachments)) {
		const changed = rewrite(xml);
		if (changed === xml) continue;
		attachments[name] = changed;
		return;
	}
	throw new Error(
		"The legacy spelling did not change the exported attachment.",
	);
}

it.each(["explicit ID", "ID read later", "condition reads prior ID"] as const)(
	"keeps a calculated type with a legacy ungrouped bind and %s",
	async (shape) => {
		const doc = keyedCreateApp();
		const [form] = Object.values(doc.forms);
		const change = form.caseOperations?.find(
			({ action }) => action === "create",
		);
		if (change?.action !== "create") throw new Error("Missing create.");
		const peer = {
			...change,
			uuid: testUuid("receipt for calculated create"),
			id: "receipt",
			target: { kind: "new" } as const,
		};
		if (shape === "ID read later") peer.name = idOf(change.uuid);
		const name = change.name;
		if (name === undefined) throw new Error("Missing name.");
		change.caseType = "";
		change.target =
			shape === "explicit ID"
				? { kind: "new", expr: term(literal("record-1")) }
				: { kind: "new" };
		change.typeExpression = ifExpr(
			eq(
				shape === "condition reads prior ID" ? idOf(peer.uuid) : name,
				term(literal("x")),
			),
			term(literal("sample")),
			term(literal("patient")),
		);
		if (shape === "ID read later") form.caseOperations?.push(peer);
		if (shape === "condition reads prior ID")
			form.caseOperations?.splice(form.caseOperations.indexOf(change), 0, peer);
		const served = servedExport(doc);
		rewriteAttachments(served, (xml) =>
			xml.replace(
				/calculate="\((if\([^"]+&apos;sample&apos;, &apos;patient&apos;\))\)"/,
				'calculate="$1"',
			),
		);
		const roundTrip = readHqApp(await readBackInput(doc, served));
		if (roundTrip.kind !== "read")
			throw new Error(JSON.stringify(roundTrip.findings));
		expect(roundTrip.draft.doc.forms[form.uuid].caseOperations).toContainEqual(
			expect.objectContaining({
				uuid: change.uuid,
				caseType: "",
				typeExpression: change.typeExpression,
				target: change.target,
			}),
		);
	},
);
