import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { formField, literal, matchNone, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";

/** The link asks for an episode. Its ID names a reviewed case by the
 * time the worker leaves the household form. */
export function allocatedChildDoc(
	appId: string,
	options: {
		autoSelectSingle?: boolean;
		skipCreate?: boolean;
		literalId?: string;
	} = {},
) {
	const households = testUuid("households-menu");
	const episodes = testUuid("episodes-menu");
	const start = testUuid("review-episode-form");
	const finish = testUuid("finish-episode-form");
	const inspect = testUuid("inspect-episode-form");
	const note = testUuid("episode-note");
	const child = testUuid("allocated-episode");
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
					links: [
						{
							identifier: "parent",
							targetType: "household",
							target: { kind: "session" },
							relationship: "child",
						},
					],
				},
				{
					uuid: testUuid("review-episode"),
					id: "review",
					action: "create",
					caseType: "episode",
					retype: "reviewed",
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "review"],
					},
					name: term(formField(name)),
					...(options.skipCreate && { condition: matchNone() }),
					target: {
						kind: "new",
						expr: options.literalId
							? term(literal(options.literalId))
							: term({
									kind: "session-datum",
									datum: {
										kind: "new-child-case",
										caseType: "episode",
										operation: child,
									},
								}),
					},
				},
			];
		},
	);
	return { doc, households, episodes, start, finish, inspect, name, note };
}
