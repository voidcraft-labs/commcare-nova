/**
 * The one allocator of generated node names: what it gives a form whose
 * authored names equal its bases, that it is a function of the document, and
 * that the XForm builder and `formActions.ts` read the same names from it.
 */
import { type Element, isTag } from "domhandler";
import { parseDocument } from "htmlparser2";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import { expandDoc } from "@/lib/commcare/expander";
import { queryRepeatNodeReads } from "@/lib/commcare/xform/builder";
import {
	type GeneratedNodePlan,
	planGeneratedNodes,
} from "@/lib/commcare/xform/generatedNodes";
import { orderedFieldUuids } from "@/lib/doc/fieldWalk";
import {
	type BlueprintDoc,
	type CaseOperation,
	makeTranslationUnitId,
	proseText,
	translationSourceFingerprint,
	type Uuid,
} from "@/lib/domain";
import {
	coalesce,
	eq,
	formField,
	literal,
	now,
	term,
} from "@/lib/domain/expression/builders";
import { settledCopyOf } from "@/lib/domain/settled";
import { FormPath } from "../xform/formPath";
import { emissionFixtures } from "./emissionFixtures";
import { basicForm } from "./hqBasicShape";

function collisionDoc(): { doc: BlueprintDoc; formUuid: Uuid } {
	const doc = buildDoc({
		appName: "Generated names",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "photo_url", label: proseText("Photo") },
					{ name: "seen_at", label: proseText("Seen"), data_type: "datetime" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({ kind: "text", id: "nova_url_photo" }),
							f({
								kind: "image",
								id: "photo",
								caseWrite: {
									caseType: "patient",
									property: "photo_url",
								},
							}),
							f({ kind: "text", id: "nova_operations" }),
							f({ kind: "text", id: "nova_datetime_when" }),
							f({
								kind: "datetime",
								id: "when",
								caseWrite: { caseType: "patient", property: "seen_at" },
							}),
							f({ kind: "text", id: "other" }),
							f({ kind: "text", id: "nova_constraint_message_x" }),
							f({
								kind: "text",
								id: "message_x",
								validate:
									"count(#form/other[. = 'yes']) > 0 and count(#form/other[. = 'no']) = 0",
							}),
							f({
								kind: "text",
								id: "x",
								validate: ". != ''",
								// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal `${` is what makes a message protected
								validate_msg: proseText("Write ${1}"),
							}),
							f({ kind: "text", id: "nova_count_items" }),
							f({
								kind: "repeat",
								id: "items",
								repeat_mode: "count_bound",
								repeat_count: "2",
								children: [f({ kind: "text", id: "note" })],
							}),
						],
					},
				],
			},
		],
	});
	const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
	const key = Object.values(doc.fields).find((field) => field.id === "other");
	if (key === undefined) throw new Error("Missing key question");
	const operations: CaseOperation[] = [
		{
			uuid: "make" as Uuid,
			id: "make",
			action: "create",
			caseType: "patient",
			target: { kind: "new", idFrom: key.uuid },
			name: term(formField(key.uuid)),
			condition: eq(formField(key.uuid), literal("yes")),
		},
		{
			uuid: "taken" as Uuid,
			id: "nova_keyed_make",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			rename: term(formField(key.uuid)),
		},
	];
	// After the own case, which saves the photo's link and the time seen.
	return {
		doc: editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = [
				...(doc.forms[formUuid].caseOperations ?? []),
				...operations,
			];
		}),
		formUuid,
	};
}

/** Every name a plan gives the collision form, in allocation order. */
function names(doc: BlueprintDoc, formUuid: Uuid, plan: GeneratedNodePlan) {
	const field = (id: string) => {
		const found = Object.values(doc.fields).find((field) => field.id === id);
		if (found === undefined) throw new Error(`Missing ${id}`);
		return found.uuid;
	};
	return {
		constraintCounts: [0, 1].map((n) =>
			plan.constraintCount(field("message_x"), n),
		),
		constraintMessage: plan.constraintMessage(field("x")),
		url: plan.url(field("photo")),
		datetime: plan.datetime(field("when")),
		count: plan.count(field("items")),
		operations: plan.operations(FormPath.root()),
		selectedCases: plan.selectedCases(FormPath.root()),
		keyedCount: plan.keyedCount("make" as Uuid),
		keyed: plan.keyed("make" as Uuid),
		condition: plan.condition("make" as Uuid),
		guards: [
			plan.guard("make" as Uuid, "text"),
			plan.guard("taken" as Uuid, "text"),
		],
		nodes: plan.nodes,
		formUuid,
	};
}

describe("planGeneratedNodes", () => {
	it("steps around every authored name, Connect ids at the root among them", () => {
		const collision = collisionDoc();
		const { formUuid } = collision;
		const doc = editDoc(collision.doc, (doc) => {
			doc.connectRoles = ["deliver"];
			doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
			addFixtureField(doc, formUuid, {
				kind: "connect_activity",
				uuid: testUuid("generated-node-activity"),
				id: "nova_selected_cases",
				activity: { kind: "delivery", name: "Visit" },
			});
		});
		const plan = planGeneratedNodes(doc, formUuid);
		expect(names(doc, formUuid, plan)).toMatchObject({
			constraintCounts: [
				"nova_constraint_message_x_0",
				"nova_constraint_message_x_1",
			],
			// The authored sibling takes the base and the earlier count its
			// first suffix, so the message takes the next.
			constraintMessage: "nova_constraint_message_x_2",
			url: "nova_url_photo_1",
			datetime: "nova_datetime_when_1",
			count: "nova_count_items_1",
			operations: "nova_operations_1",
			selectedCases: "nova_selected_cases_1",
			keyedCount: "nova_count_nova_keyed_make_1",
			keyed: "nova_keyed_make_1",
			condition: "nova_condition_make",
			guards: ["nova_guard_make_text", "nova_guard_nova_keyed_make_text"],
		});
	});

	it("allocates the Save to Case close last, stepping around an operation named like it", () => {
		const collision = collisionDoc();
		const { formUuid } = collision;
		const doc = editDoc(collision.doc, (doc) => {
			const operations = doc.forms[formUuid].caseOperations ?? [];
			doc.forms[formUuid].caseOperations = [
				...operations,
				{
					uuid: "closer" as Uuid,
					id: "nova_close",
					action: "close",
					caseType: "patient",
					target: { kind: "session" },
				},
			];
		});
		const plan = planGeneratedNodes(doc, formUuid);
		expect([plan.conditionClose(), plan.close()]).toEqual([
			"nova_condition_close",
			"nova_close_1",
		]);
	});

	it("names a clock node after every other name of its scope, past an operation's block of that name, and the same on a second ask", () => {
		const collision = collisionDoc();
		const { formUuid } = collision;
		const doc = editDoc(collision.doc, (doc) => {
			const make = doc.forms[formUuid].caseOperations?.find(
				(operation) => operation.id === "make",
			);
			if (!make) throw new Error("Missing create");
			make.writes = [{ property: "seen_at", value: coalesce(now(), now()) }];
			doc.forms[formUuid].caseOperations = [
				...(doc.forms[formUuid].caseOperations ?? []),
				{
					uuid: "clocked" as Uuid,
					id: "nova_instant_make_1",
					action: "close",
					caseType: "patient",
					target: { kind: "session" },
				},
			];
		});
		const asked = planGeneratedNodes(doc, formUuid);
		expect(Object.isFrozen(asked.nodes)).toBe(true);
		expect(
			asked.nodes.filter((node) => node.purpose === "instant"),
		).toHaveLength(2);
		const first = asked.instant("make" as Uuid, 1);
		const second = asked.instant("make" as Uuid, 2);
		// An operation's block holds the first base, so the node takes `_1`.
		expect([first, second]).toEqual([
			"nova_instant_make_1_1",
			"nova_instant_make_2",
		]);
		// Asked again, the same names, and no new node.
		const count = asked.nodes.length;
		expect(asked.instant("make" as Uuid, 1)).toBe(first);
		expect(asked.instant("make" as Uuid, 2)).toBe(second);
		expect(asked.nodes.length).toBe(count);
		expect(
			asked.nodes
				.filter((node) => node.purpose === "instant")
				.map((node) => [node.owner, node.name]),
		).toEqual([
			["make", first],
			["make", second],
		]);
		// Asked before every other name, a clock node still takes its name
		// after them: no other name moves.
		const { nodes: _askedNodes, ...withClock } = names(doc, formUuid, asked);
		const { nodes: _plainNodes, ...without } = names(
			doc,
			formUuid,
			planGeneratedNodes(doc, formUuid),
		);
		expect(withClock).toEqual(without);
		expect(() => asked.instant("missing" as Uuid, 1)).toThrow(
			/instant node of missing/,
		);
	});

	it("reserves no carrier for a protected message no constraint can fail, so a sibling's count keeps its base", () => {
		const doc = buildDoc({
			appName: "Unwritten message",
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({ kind: "text", id: "other" }),
								f({
									kind: "text",
									id: "x_1",
									// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal `${` is what makes a message protected
									validate_msg: proseText("Write ${1}"),
								}),
								f({
									kind: "text",
									id: "message_x",
									validate:
										"count(#form/other[. = 'yes']) > 0 and count(#form/other[. = 'no']) = 0",
								}),
							],
						},
					],
				},
			],
		});
		const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
		const field = (id: string) => {
			const found = Object.values(doc.fields).find((one) => one.id === id);
			if (found === undefined) throw new Error(`Missing ${id}`);
			return found.uuid;
		};
		const plan = planGeneratedNodes(doc, formUuid);
		expect(
			plan.nodes.filter((node) => node.purpose === "constraint-message"),
		).toEqual([]);
		expect(() => plan.constraintMessage(field("x_1"))).toThrow();
		expect(
			[0, 1].map((n) => plan.constraintCount(field("message_x"), n)),
		).toEqual(["nova_constraint_message_x_0", "nova_constraint_message_x_1"]);
		// The same question with a condition carries its message, and the count steps around it.
		const conditioned = buildDoc({
			appName: "Written message",
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({ kind: "text", id: "other" }),
								f({
									kind: "text",
									id: "x_1",
									validate: ". != ''",
									// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal `${` is what makes a message protected
									validate_msg: proseText("Write ${1}"),
								}),
								f({
									kind: "text",
									id: "message_x",
									validate:
										"count(#form/other[. = 'yes']) > 0 and count(#form/other[. = 'no']) = 0",
								}),
							],
						},
					],
				},
			],
		});
		const conditionedForm =
			conditioned.formOrder[conditioned.moduleOrder[0]][0];
		const conditionedField = (id: string) => {
			const found = Object.values(conditioned.fields).find(
				(one) => one.id === id,
			);
			if (found === undefined) throw new Error(`Missing ${id}`);
			return found.uuid;
		};
		const written = planGeneratedNodes(conditioned, conditionedForm);
		expect(written.constraintMessage(conditionedField("x_1"))).toBe(
			"nova_constraint_message_x_1",
		);
		expect(
			[0, 1].map((n) =>
				written.constraintCount(conditionedField("message_x"), n),
			),
		).toEqual(["nova_constraint_message_x_0", "nova_constraint_message_x_1_1"]);
	});

	it("derives the same names independently on an open copy and keeps them on a settled copy", () => {
		const { doc, formUuid } = collisionDoc();
		const copy = mistypedAsSettled(structuredClone(doc));
		const first = planGeneratedNodes(copy, formUuid);
		expect(planGeneratedNodes(copy, formUuid)).not.toBe(first);
		expect(names(copy, formUuid, first)).toEqual(
			names(doc, formUuid, planGeneratedNodes(doc, formUuid)),
		);
		const settled = settledCopyOf(copy);
		expect(
			names(settled, formUuid, planGeneratedNodes(settled, formUuid)),
		).toEqual(names(doc, formUuid, planGeneratedNodes(doc, formUuid)));
		expect(planGeneratedNodes(settled, formUuid)).toBe(
			planGeneratedNodes(settled, formUuid),
		);
	});

	it.each(emissionFixtures())(
		"$name: names counts and protected messages as today",
		({ doc }) => {
			for (const formUuid of Object.keys(doc.forms) as Uuid[]) {
				const plan = planGeneratedNodes(doc, formUuid);
				const messages = new Set(
					plan.nodes
						.filter((node) => node.purpose === "constraint-message")
						.map((node) => node.owner),
				);
				const visit = (parentUuid: Uuid) => {
					const siblings = new Set(
						orderedFieldUuids(doc, parentUuid).map(
							(uuid) => doc.fields[uuid].id,
						),
					);
					// Today each allocator steps around its siblings' authored names;
					// no fixture holds a suffixed name that meets a generated one.
					const free = (base: string) => {
						let name = base;
						for (let n = 1; siblings.has(name); n++) name = `${base}_${n}`;
						return name;
					};
					for (const uuid of orderedFieldUuids(doc, parentUuid)) {
						const field = doc.fields[uuid];
						if (field.kind === "repeat" && field.repeat_mode === "count_bound")
							expect(plan.count(uuid)).toBe(free(`nova_count_${field.id}`));
						if (messages.has(uuid))
							expect(plan.constraintMessage(uuid)).toBe(
								free(`nova_constraint_message_${field.id}`),
							);
						visit(uuid);
					}
				};
				visit(formUuid);
			}
		},
	);
});

it("names the URL and datetime siblings in the form's actions as its XForm writes them, under a collision", () => {
	const collision = collisionDoc();
	const { formUuid } = collision;
	const doc = editDoc(collision.doc, (doc) => {
		doc.forms[formUuid].caseOperations = doc.forms[
			formUuid
		].caseOperations?.filter((operation) => operation.action === "own");
	});
	const hq = expandDoc(doc, {
		attachmentTarget: {
			origin: "https://www.commcarehq.org",
			domain: "demo-project",
		},
	});
	const form = basicForm(hq, 0, 0);
	const source = hq._attachments[`${form.unique_id}.xml`];
	if (typeof source !== "string") throw new Error("Missing source XForm");
	const data = (
		[...parseDocument(source, { xmlMode: true }).children].filter(isTag)[0]
			.children as Element[]
	)
		.filter(isTag)
		.flatMap((head) => head.children.filter(isTag))
		.flatMap((model) => model.children.filter(isTag))
		.find((instance) => instance.name === "instance" && !instance.attribs.src)
		?.children.filter(isTag)[0];
	const dataNames = new Set(
		data?.children.filter(isTag).map((element) => element.name),
	);
	const actions = form.actions;
	const update = actions.update_case.update;
	expect(update.photo_url.question_path).toBe("/data/nova_url_photo_1");
	expect(update.seen_at.question_path).toBe("/data/nova_datetime_when_1");
	expect(dataNames.has("nova_url_photo_1")).toBe(true);
	expect(dataNames.has("nova_datetime_when_1")).toBe(true);
});

/**
 * A query repeat's five generated names are reserved from the form's
 * structure, in both placements and whether or not an expression reads the
 * node: the wrapper's three in the wrapper's namespace, whose only authored
 * name is `item`, and the row's two in the row's, before any node an
 * authored child of the row owns. Plausible failures: a name that moves when
 * an expression starts reading the node, a row name taken by a generated
 * node of a row child, or a wrapper name suffixed for a name that lives in
 * another element.
 */
describe("query repeat names", () => {
	const NESTED = testUuid("query-names-nested");
	const ROOT = testUuid("query-names-root");
	const readPosition = {
		kind: "term",
		term: {
			kind: "form-node",
			node: { kind: "repeat", repeat: NESTED, role: "query-position" },
			spelling: "relative",
		},
	} as const;
	function queryDoc(readsPosition: boolean) {
		const doc = buildDoc({
			appName: "Query names",
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Rounds",
							type: "survey",
							fields: [
								f({
									uuid: ROOT,
									kind: "repeat",
									id: "visits",
									repeat_mode: "query_bound",
									data_source: { ids_query: "'a b'" },
									children: [f({ kind: "text", id: "note" })],
								}),
								// A sibling of the wrapper, in the form root's namespace.
								f({ kind: "text", id: "nova_query_ids_tasks" }),
								f({
									kind: "repeat",
									id: "rounds",
									children: [
										f({
											uuid: NESTED,
											kind: "repeat",
											id: "tasks",
											repeat_mode: "query_bound",
											data_source: { ids_query: "'a b'" },
											children: [
												f({ kind: "text", id: "nova_query_id_tasks" }),
												f({ kind: "text", id: "nova_query_index_tasks" }),
												f({ kind: "text", id: "answer" }),
												...(readsPosition
													? [
															f({
																kind: "hidden",
																id: "position",
																calculate: readPosition,
															}),
														]
													: []),
											],
										}),
									],
								}),
							],
						},
					],
				},
			],
		});
		return { doc, formUuid: doc.formOrder[doc.moduleOrder[0]][0] };
	}
	const queryNames = (plan: GeneratedNodePlan, repeat: Uuid) => ({
		ids: plan.queryIds(repeat),
		count: plan.queryCount(repeat),
		position: plan.queryPosition(repeat),
		id: plan.queryId(repeat),
		index: plan.queryIndex(repeat),
	});

	it("suffixes a row name an authored child of the row holds, and no wrapper name", () => {
		const { doc, formUuid } = queryDoc(false);
		expect(queryNames(planGeneratedNodes(doc, formUuid), NESTED)).toEqual({
			ids: "nova_query_ids_tasks",
			count: "nova_query_count_tasks",
			position: "nova_query_position_tasks",
			id: "nova_query_id_tasks_1",
			index: "nova_query_index_tasks_1",
		});
	});

	it("reserves the names of a model-iteration repeat too", () => {
		const { doc, formUuid } = queryDoc(false);
		expect(queryNames(planGeneratedNodes(doc, formUuid), ROOT)).toEqual({
			ids: "nova_query_ids_visits",
			count: "nova_query_count_visits",
			position: "nova_query_position_visits",
			id: "nova_query_id_visits",
			index: "nova_query_index_visits",
		});
	});

	it("shares the position reads across unrelated edits, and sees a read in translated question text", () => {
		const { doc, formUuid } = queryDoc(false);
		const first = queryRepeatNodeReads(doc, formUuid);
		expect(first.positions.has(NESTED)).toBe(false);
		const renamed = editDoc(doc, (draft) => {
			draft.appName = "Rounds";
		});
		expect(queryRepeatNodeReads(renamed, formUuid)).toBe(first);
		const answer = Object.values(doc.fields).find(
			(field) => field.id === "answer",
		);
		if (answer?.kind !== "text" || !answer.label)
			throw new Error("Missing question label");
		const unit = makeTranslationUnitId("field", answer.uuid, "label");
		const sourceFingerprint = translationSourceFingerprint(
			"prose",
			answer.label,
		);
		const translated = editDoc(renamed, (draft) => {
			draft.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "spa"],
				wireCodes: { eng: "en", spa: "es" },
				translations: {
					spa: {
						[unit]: {
							sourceFingerprint,
							value: { parts: [{ kind: "value", expression: readPosition }] },
							valueMode: "independent-values",
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});
		expect(
			queryRepeatNodeReads(translated, formUuid).positions.has(NESTED),
		).toBe(true);
	});

	it("names the same nodes whether or not an expression reads them", () => {
		const unread = queryDoc(false);
		const read = queryDoc(true);
		for (const repeat of [ROOT, NESTED])
			expect(
				queryNames(planGeneratedNodes(read.doc, read.formUuid), repeat),
			).toEqual(
				queryNames(planGeneratedNodes(unread.doc, unread.formUuid), repeat),
			);
	});

	it("lists every query name among the plan's nodes, owned by its repeat", () => {
		const { doc, formUuid } = queryDoc(false);
		const purposes = planGeneratedNodes(doc, formUuid)
			.nodes.filter((node) => node.owner === NESTED)
			.map((node) => node.purpose);
		expect(purposes.sort()).toEqual(
			[
				"query-count",
				"query-id",
				"query-ids",
				"query-index",
				"query-position",
			].sort(),
		);
	});
});
