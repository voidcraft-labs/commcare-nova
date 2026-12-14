import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import {
	concat,
	type Expression,
	formField,
	literal,
	matchNone,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";

export function wholeChildId(id: Expression): Expression {
	return { kind: "call", fn: "substr", args: [id, term(literal(0))] };
}

export function nestedChildId(id: Expression): Expression {
	return concat(term(literal("")), {
		kind: "call",
		fn: "substr",
		args: [
			concat(term(literal("🌲")), wholeChildId(id), term(literal("-x"))),
			term(literal(2)),
			term(literal(-2)),
		],
	});
}

/** Save to Case uses the child's allocated ID. The automatic link sees
 * a reviewed case, while the manual link sees a closed episode. */
export function allocatedChildDoc(
	appId: string,
	options: {
		autoSelectSingle?: boolean;
		skipCreate?: boolean;
		createId?: (childId: Expression) => Expression;
		manualLink?: { literalId?: string };
		underHousehold?: boolean;
	} = {},
) {
	const households = testUuid("households-menu");
	const episodes = testUuid("episodes-menu");
	const start = testUuid("review-episode-form");
	const finish = testUuid("finish-episode-form");
	const inspect = testUuid("inspect-episode-form");
	const note = testUuid("episode-note");
	const child = testUuid("allocated-episode");
	const childId = term({
		kind: "session-datum",
		datum: { kind: "new-child-case", caseType: "episode", operation: child },
	});
	const parent = {
		identifier: "parent",
		targetType: "household",
		target: { kind: "session" },
		relationship: "child",
	} as const;
	const name = testUuid("episode-name");
	const list = () => {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		config.columns[0].visibleInDetail = false;
		return config;
	};
	const doc = buildDoc(
		{
			appId,
			caseTypes: [
				{ name: "household", properties: [] },
				...["episode", "reviewed"].map((type) => ({
					name: type,
					properties: [{ name: "note", label: "Note" }],
				})),
			],
			modules: [
				{
					uuid: households,
					name: "Households",
					caseType: "household",
					caseListConfig: list(),
					forms: [
						{
							uuid: start,
							name: "Review episode",
							type: "followup",
							fields: [
								f({
									kind: "text",
									uuid: name,
									id: "episode_name",
									label: proseText("Episode name"),
								}),
							],
							formLinks: [
								{
									target: {
										type: "form",
										moduleUuid: episodes,
										formUuid: finish,
									},
								},
							],
						},
					],
				},
				{
					uuid: episodes,
					name: "Episodes",
					caseType: "episode",
					caseListConfig: list(),
					forms: [
						{
							uuid: finish,
							name: "Finish episode",
							type: "followup",
							fields: [
								f({
									uuid: note,
									kind: "text",
									id: "note",
									label: proseText("Episode note"),
									caseWrite: { caseType: "episode", property: "note" },
								}),
							],
						},
						{
							uuid: inspect,
							name: "Inspect episode",
							type: "followup",
							fields: [
								f({
									uuid: testUuid("episode-comment"),
									kind: "text",
									id: "comment",
									label: proseText("Inspection comment"),
								}),
							],
						},
					],
				},
			],
		},
		(doc) => {
			if (options.autoSelectSingle)
				doc.modules[episodes].autoSelectSingle = true;
			if (options.manualLink) {
				const [link] = doc.forms[start].formLinks ?? [];
				link.datums = [
					{
						name: { kind: "selected-case", module: episodes },
						xpath: options.manualLink.literalId
							? term(literal(options.manualLink.literalId))
							: childId,
					},
				];
			}
			// The Basic child allocates a session ID even though its own
			// create never runs. Save to Case makes the record with that ID.
			doc.forms[start].caseOperations = [
				{
					uuid: child,
					id: "episode",
					action: "create",
					caseType: "episode",
					name: term(formField(name)),
					target: { kind: "new" },
					condition: matchNone(),
					placement: { kind: "basic", slot: "subcase", index: 0 },
					links: [parent],
				},
				{
					uuid: testUuid("review-episode"),
					id: "review",
					action: "create",
					caseType: "episode",
					// A manual link checks the case's type before opening the list.
					...(options.manualLink
						? { closeAfter: true as const }
						: { retype: "reviewed" }),
					...(options.underHousehold && { links: [parent] }),
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "review"],
					},
					name: term(formField(name)),
					...(options.skipCreate && { condition: matchNone() }),
					target: {
						kind: "new",
						expr: options.createId?.(childId) ?? childId,
					},
				},
			];
		},
	);
	return { doc, households, episodes, start, finish, inspect, name, note };
}
