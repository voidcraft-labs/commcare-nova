import AdmZip from "adm-zip";
import { type Element, isTag } from "domhandler";
import { findAll, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import { SaxesParser } from "saxes";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { runValidation } from "@/lib/commcare/validator/runner";
import { retargetCaseOperationLink } from "@/lib/doc/caseOperationIntents";
import {
	caseOperationEditVerdict,
	planCaseOperationUpdate,
} from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { blueprintDocSchema, type Form, proseText } from "@/lib/domain";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { basicForm } from "./hqBasicShape";
import { TEST_RUNTIME_TARGET } from "./runtimeTargetFixture";
import { xpathEvidence } from "./xpathEvidence";

const target = { origin: "https://www.commcarehq.org", domain: "demo-project" };
const scope = "/data/nova_selected_cases/item/nova_operations";
/** The shared update stands in the group whose relevance gates it. */
const UPDATE =
	"nova_condition_update_selected_cases/nova_update_selected_cases";
function one(elements: Element[]): Element {
	expect(elements).toHaveLength(1);
	const element = elements[0];
	if (!element) throw new Error("Missing XML element");
	return element;
}
function child(parent: Element, name: string): Element {
	return one(parent.children.filter(isTag).filter((e) => e.name === name));
}
function parse(xml: string) {
	new SaxesParser({ xmlns: true }).write(xml).close();
	return one(parseDocument(xml, { xmlMode: true }).children.filter(isTag));
}
function formTree(xml: string) {
	const html = parse(xml);
	const model = child(child(html, "h:head"), "model");
	const data = child(
		one(
			model.children
				.filter(isTag)
				.filter((e) => e.name === "instance" && e.attribs.src === undefined),
		),
		"data",
	);
	const operations = child(
		child(child(data, "nova_selected_cases"), "item"),
		"nova_operations",
	);
	return {
		model,
		data,
		operations,
		bind: (path: string) =>
			one(
				model.children
					.filter(isTag)
					.filter((e) => e.name === "bind" && e.attribs.nodeset === path),
			).attribs,
	};
}
function fixture(
	type: "followup" | "close",
	fields: FieldSpec[],
	operation?: NonNullable<Form["caseOperations"]>[number],
	extraType?: "visit" | "archived_patient",
) {
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const doc = buildDoc({
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...list(),
					selection: { kind: "multiple", maximum: 15 },
				},
				forms: [{ name: "Review selected", type, fields }],
			},
			...(extraType === "visit"
				? [
						{
							name: "Visits",
							caseType: "visit",
							caseListMenuItem: {},
							caseListConfig: list(),
							forms: [],
						},
					]
				: []),
		],
		caseTypes: [
			{
				name: "patient",
				properties: ["case_name", "note", "reviewed", "photo", "photo_url"].map(
					(name) => ({ name, label: proseText(name) }),
				),
			},
			...(extraType
				? [
						{
							name: extraType,
							...(extraType === "visit" ? { parent_type: "patient" } : {}),
							properties: (extraType === "archived_patient"
								? ["case_name", "note", "reviewed", "photo", "photo_url"]
								: ["case_name"]
							).map((name) => ({ name, label: proseText(name) })),
						},
					]
				: []),
		],
	});
	if (!operation) return doc;
	// After the own case `buildDoc` gives the form.
	return editDoc(doc, (doc) => {
		const form = doc.forms[doc.formOrder[doc.moduleOrder[0]][0]] as Form;
		form.caseOperations = [...(form.caseOperations ?? []), operation];
	});
}
type CaseChange = NonNullable<Form["caseOperations"]>[number];
type OwnCaseChange = Extract<CaseChange, { action: "own" }>;
/** `doc` with its form's own case change connected through `links`. */
function withOwnLinks(
	doc: ReturnType<typeof buildDoc>,
	links: NonNullable<OwnCaseChange["links"]>,
) {
	const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
	const linked = editDoc(doc, (doc) => {
		const own = doc.forms[formUuid].caseOperations?.[0];
		if (own?.action !== "own") throw new Error("Missing the shared change.");
		own.links = links;
	});
	const own = linked.forms[formUuid].caseOperations?.[0];
	if (own?.action !== "own") throw new Error("Missing the shared change.");
	return { doc: linked, formUuid, own: { ...own, links } };
}
function artifacts(doc: ReturnType<typeof buildDoc>, published = true) {
	expect(blueprintDocSchema.safeParse(toPersistableDoc(doc)).success).toBe(
		true,
	);
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const hq = expandDoc(
		doc,
		published ? { attachmentTarget: target } : undefined,
	);
	const form = basicForm(hq, 0, 0);
	const source = hq._attachments[`${form.unique_id}.xml`];
	if (typeof source !== "string") throw new Error("Missing form source");
	const zip = new AdmZip(
		compileCcz(hq, doc.appName, doc, { runtimeTarget: TEST_RUNTIME_TARGET }),
	);
	const suite = parse(zip.readAsText("suite.xml"));
	const entry = one(
		suite.children
			.filter(isTag)
			.filter(
				(e) =>
					e.name === "entry" &&
					e.children
						.filter(isTag)
						.some((e) => e.name === "form" && textContent(e) === form.xmlns),
			),
	);
	// `always`, as HQ's Case Management save writes it; HQ builds no primary
	// block in a multi-select menu under either condition.
	expect(form.actions.update_case.update).toEqual({});
	expect(form.actions.update_case.condition.type).toBe("always");
	expect(form.actions.case_preload.preload).toEqual({});
	expect(form.actions.case_preload.condition.type).toBe("never");
	return {
		hq,
		entry,
		forms: [
			formTree(source),
			formTree(zip.readAsText("modules-0/forms-0.xml")),
		],
	};
}
it("keeps an unmarked shared lookup through formula edits and a connection rename", () => {
	const first = testUuid("shared-old-contact");
	const next = testUuid("shared-new-contact");
	const {
		doc: source,
		formUuid,
		own,
	} = withOwnLinks(
		fixture("followup", [
			f({ uuid: first, kind: "text", id: "contact" }),
			f({ uuid: next, kind: "text", id: "alternate" }),
		]),
		[
			{
				identifier: "home",
				relationship: "child",
				targetType: "patient",
				target: { kind: "expression", expr: term(formField(first)) },
			},
		],
	);
	const stored = blueprintDocSchema.parse(toPersistableDoc(source));
	const doc = hydratePersistedBlueprint(stored);
	expect(toPersistableDoc(doc)).toEqual(stored);
	expect(
		mutationCommitVerdict(
			doc,
			[
				{
					kind: "setCaseListMeta",
					uuid: doc.moduleOrder[0],
					patch: { selection: null },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		),
	).toMatchObject({
		ok: false,
		findings: [
			{
				code: "CASE_OPERATION_LINK_INVALID",
				details: { reason: "shared-lookup", linkIdentifier: "home" },
			},
		],
	});
	const plan = planCaseOperationUpdate(doc, formUuid, {
		...own,
		links: [
			{
				...own.links[0],
				target: { kind: "expression", expr: term(formField(next)) },
			},
		],
	});
	if (!plan.ok) throw new Error(plan.reason);
	const edit = mutationCommitVerdict(
		doc,
		plan.mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
	const renamed = { ...own.links[0], identifier: "alternate_home" };
	const rename = { ...own, links: [renamed] };
	expect(caseOperationEditVerdict(doc, formUuid, rename)).toEqual({ ok: true });
	const renaming = planCaseOperationUpdate(doc, formUuid, rename);
	if (!renaming.ok) throw new Error(renaming.reason);
	const result = mutationCommitVerdict(
		doc,
		renaming.mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!result.ok) throw new Error(JSON.stringify(result.findings));
	expect(result.nextDoc.forms[formUuid].caseOperations?.[0].links).toEqual([
		{ ...renamed, nativeIndex: "lookup" },
	]);
	// Adding another connection or changing both the name and the
	// calculation is not a rename. Neither can inherit the old lookup.
	for (const links of [
		[...own.links, renamed],
		[
			{
				...renamed,
				target: { kind: "expression" as const, expr: term(formField(next)) },
			},
		],
	]) {
		expect(
			caseOperationEditVerdict(doc, formUuid, { ...own, links }),
		).toMatchObject({ ok: false });
	}
	for (const [version, answer, name] of [
		[doc, "contact", "home"],
		[edit.nextDoc, "alternate", "home"],
		[result.nextDoc, "contact", "alternate_home"],
	] as const) {
		for (const form of artifacts(version).forms) {
			const calculate = form.bind(
				`${scope}/${UPDATE}/case/index/${name}`,
			).calculate;
			expect(calculate).toContain("@case_type");
			expect(calculate).toContain(`/data/${answer}`);
			expect(
				findAll(
					(node) => node.name.startsWith("nova_guard_"),
					form.operations.children,
				),
			).toHaveLength(0);
		}
	}
});

it("keeps shared link calculations and refuses a new lookup guard on the shared change", () => {
	const key = testUuid("shared-contact");
	const target = { kind: "expression" as const, expr: term(formField(key)) };
	const link = { relationship: "child" as const, targetType: "patient" };
	const { doc, formUuid, own } = withOwnLinks(
		fixture("followup", [f({ uuid: key, kind: "text", id: "contact" })]),
		[
			{ ...link, identifier: "former", target: null, nativeIndex: "empty" },
			{ ...link, identifier: "direct", target, keepTargetId: true },
			{ ...link, identifier: "filtered", target, nativeIndex: "lookup" },
		],
	);
	for (const form of artifacts(doc).forms) {
		const index = `${scope}/${UPDATE}/case/index`;
		expect(form.bind(`${index}/former`).calculate).toBe("''");
		expect(form.bind(`${index}/direct`).calculate).toBe("/data/contact");
		expect(form.bind(`${index}/filtered`).calculate).toContain("@case_type");
	}
	const [removal, ...other] = own.links;
	const replacement = retargetCaseOperationLink(removal, target, [], "patient");
	expect(replacement.nativeIndex).toBeUndefined();
	expect(
		caseOperationEditVerdict(doc, formUuid, {
			...own,
			links: [replacement, ...other],
		}),
	).toMatchObject({ ok: false });
});

const TRIMMED_ANSWER = "replace(., '^[\\x00-\\x20]+|[\\x00-\\x20]+$', '')";
const EXTERNAL_ID_CHECK = `string-length(${TRIMMED_ANSWER}) <= 255`;
const NAME_CHECK = `string-length(${TRIMMED_ANSWER}) > 0 and ${EXTERNAL_ID_CHECK}`;
function selectedIdentity(form: ReturnType<typeof formTree>, name: string) {
	// A block inside a group reads the row's id one step further up.
	const nested = "../".repeat(name.split("/").length - 1);
	expect(form.bind(`${scope}/${name}/case/@case_id`)).toEqual({
		nodeset: `${scope}/${name}/case/@case_id`,
		calculate: `current()/../../../../${nested}@id`,
	});
	expect(
		form.data.children.filter(isTag).filter((e) => e.name === "case"),
	).toEqual([]);
	expect(
		one(
			form.model.children
				.filter(isTag)
				.filter(
					(e) => e.name === "instance" && e.attribs.id === "selected_cases",
				),
		).attribs,
	).toEqual({
		src: "jr://instance/selected-entities/selected_cases",
		id: "selected_cases",
	});
}
it("emits an ordinary shared update in both artifacts and limits multiple selection to the short detail", () => {
	const doc = fixture("followup", [
		f({
			kind: "text",
			id: "note",
			caseWrite: { caseType: "patient", property: "note" },
		}),
	]);
	const output = artifacts(doc);
	for (const form of output.forms) {
		expect(form.operations.children.filter(isTag).map((e) => e.name)).toEqual([
			"nova_condition_update_selected_cases",
		]);
		const transaction = child(
			child(
				child(form.operations, "nova_condition_update_selected_cases"),
				"nova_update_selected_cases",
			),
			"case",
		);
		expect(
			child(transaction, "update")
				.children.filter(isTag)
				.map((e) => e.name),
		).toEqual(["note"]);
		expect(form.bind(`${scope}/${UPDATE}/case/update/note`)).toEqual({
			nodeset: `${scope}/${UPDATE}/case/update/note`,
			calculate: "/data/note",
			relevant: "count(/data/note) > 0 and string(/data/note) != ''",
		});
		// An all-blank form sends no empty update to every selected case.
		const { relevant, ...conditionAttributes } = form.bind(
			`${scope}/nova_condition_update_selected_cases`,
		);
		expect(conditionAttributes).toEqual({
			nodeset: `${scope}/nova_condition_update_selected_cases`,
		});
		expect(xpathEvidence(relevant)).toEqual(
			xpathEvidence("count(/data/note) > 0 and string(/data/note) != ''"),
		);
		selectedIdentity(form, UPDATE);
	}
	expect(output.hq.modules[0].case_details.short.multi_select).toBe(true);
	expect(output.hq.modules[0].case_details.short.max_select_value).toBe(15);
	expect(output.hq.modules[0].case_details.long.multi_select).toBeUndefined();
	expect(
		output.hq.modules[0].case_details.long.max_select_value,
	).toBeUndefined();
});
it("keeps a relative link ID at each selected case's index and looks up the unmarked link", () => {
	const unlinked = fixture("followup", [f({ kind: "text", id: "contact" })]);
	const [uuid] =
		unlinked.fieldOrder[unlinked.formOrder[unlinked.moduleOrder[0]][0]];
	const link = { relationship: "child" as const, targetType: "patient" };
	const { doc } = withOwnLinks(unlinked, [
		{
			...link,
			identifier: "direct",
			keepTargetId: true,
			target: {
				kind: "expression",
				expr: term({ kind: "field", uuid, spelling: "relative" }),
			},
		},
		{
			...link,
			identifier: "filtered",
			target: { kind: "expression", expr: term(formField(uuid)) },
		},
	]);
	for (const form of artifacts(doc).forms) {
		const index = `${scope}/${UPDATE}/case/index`;
		expect(form.bind(`${index}/direct`).calculate).toBe(
			`${"../".repeat(8)}contact`,
		);
		expect(xpathEvidence(form.bind(`${index}/filtered`).calculate)).toEqual(
			xpathEvidence(
				"instance('casedb')/casedb/case[@case_id=(/data/contact) and @case_type='patient']/@case_id",
			),
		);
	}
});
for (const published of [true, false]) {
	it(`orders authored effects, shared scalar and link writes and close with ${published ? "a target" : "no target"}`, () => {
		const doc = fixture(
			"close",
			[
				f({
					kind: "text",
					id: "full_name",
					caseWrite: { caseType: "patient", property: "case_name" },
				}),
				f({
					kind: "text",
					id: "note",
					default_value: "'Review completed'",
					caseWrite: { caseType: "patient", property: "note" },
				}),
				f({
					kind: "text",
					id: "external_id",
					caseWrite: { caseType: "patient", property: "external_id" },
				}),
				f({
					kind: "image",
					id: "photo",
					caseWrite: { caseType: "patient", property: "photo" },
				}),
				f({
					kind: "image",
					id: "photo_link",
					caseWrite: { caseType: "patient", property: "photo_url" },
				}),
			],
			{
				uuid: testUuid("mark"),
				id: "mark_selected",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [{ property: "reviewed", value: term(literal("yes")) }],
			},
		);
		for (const form of artifacts(doc, published).forms) {
			expect(form.operations.children.filter(isTag).map((e) => e.name)).toEqual(
				[
					"mark_selected",
					"nova_condition_update_selected_cases",
					"nova_close_selected_cases",
				],
			);
			for (const name of ["mark_selected", UPDATE, "nova_close_selected_cases"])
				selectedIdentity(form, name);
			expect(form.bind(`${scope}/mark_selected/case/update/reviewed`)).toEqual({
				nodeset: `${scope}/mark_selected/case/update/reviewed`,
				calculate: "'yes'",
			});
			const transaction = child(
				child(
					child(form.operations, "nova_condition_update_selected_cases"),
					"nova_update_selected_cases",
				),
				"case",
			);
			// Every capture's write is a link row; no block holds an
			// `<attachment>`.
			expect(transaction.children.filter(isTag).map((e) => e.name)).toEqual([
				"update",
			]);
			expect(
				child(transaction, "update")
					.children.filter(isTag)
					.map((e) => e.name),
			).toEqual([
				"case_name",
				"note",
				"external_id",
				...(published ? ["photo", "photo_url"] : []),
			]);
			// A name and an external id read the question's trimmed sibling.
			const writers = [
				["case_name", "/data/nova_trimmed_full_name"],
				["note", "/data/note"],
				["external_id", "/data/nova_trimmed_external_id"],
				...(published
					? ([
							["photo", "/data/nova_url_photo"],
							["photo_url", "/data/nova_url_photo_link"],
						] as const)
					: []),
			] as const;
			for (const [property, source] of writers)
				expect(form.bind(`${scope}/${UPDATE}/case/update/${property}`)).toEqual(
					{
						nodeset: `${scope}/${UPDATE}/case/update/${property}`,
						calculate: source,
						relevant: `count(${source}) > 0 and string(${source}) != ''`,
					},
				);
			for (const [question, check] of [
				["full_name", NAME_CHECK],
				["external_id", EXTERNAL_ID_CHECK],
			] as const) {
				expect(form.bind(`/data/nova_trimmed_${question}`)).toEqual({
					nodeset: `/data/nova_trimmed_${question}`,
					calculate: `replace(/data/${question}, '^[\\x00-\\x20]+|[\\x00-\\x20]+$', '')`,
					relevant: `count(/data/${question}) > 0`,
				});
				expect(form.bind(`/data/${question}`).constraint).toBe(check);
			}
			const close = child(
				child(form.operations, "nova_close_selected_cases"),
				"case",
			);
			expect(close.children.filter(isTag).map((e) => e.name)).toEqual([
				"close",
			]);
			const initialNote = one(
				form.model.children
					.filter(isTag)
					.filter(
						(e) => e.name === "setvalue" && e.attribs.ref === "/data/note",
					),
			);
			expect(initialNote.attribs.value).toBe("'Review completed'");
			expect(initialNote.attribs.event).toBe("xforms-ready");
		}
	});
}
it("creates one child under each selected case, inside the selected-case iteration", () => {
	const output = artifacts(
		fixture(
			"followup",
			[
				f({
					kind: "text",
					id: "visit_name",
					caseWrite: { caseType: "visit", property: "case_name" },
				}),
			],
			undefined,
			"visit",
		),
	);
	// The child a field writes keeps `main`'s bytes until advanced modules
	// HQ's subcase stays in `subcases`, so its entry
	// still allocates the datum, which the form never reads; HQ's build
	// writes no subcase in a several-case form, and the create is minted per
	// selected case in the source.
	const datum = one(
		child(output.entry, "session")
			.children.filter(isTag)
			.filter(
				(e) => e.name === "datum" && e.attribs.id === "case_id_new_visit_0",
			),
	);
	expect(datum.attribs).toEqual({
		id: "case_id_new_visit_0",
		function: "uuid()",
	});
	for (const form of output.forms) {
		expect(form.operations.children.filter(isTag).map((e) => e.name)).toEqual([
			"nova_subcase_0",
		]);
		const block = `${scope}/nova_subcase_0/case`;
		const transaction = child(child(form.operations, "nova_subcase_0"), "case");
		expect(child(child(transaction, "index"), "parent").attribs).toEqual({
			case_type: "patient",
			relationship: "child",
		});
		expect(form.bind(`${block}/@case_id`)).toEqual({
			nodeset: `${block}/@case_id`,
			calculate: "uuid()",
		});
		expect(form.bind(`${block}/index/parent`)).toEqual({
			nodeset: `${block}/index/parent`,
			calculate: "current()/../../../../../@id",
		});
		expect(
			findAll(
				(e) =>
					Object.values(e.attribs).some((value) =>
						value.includes("session/data/case_id_new_visit"),
					),
				form.model.children,
			),
		).toEqual([]);
	}
});
it("leaves an earlier retype intact when the ordinary final action only closes", () => {
	const output = artifacts(
		fixture(
			"close",
			[f({ kind: "text", id: "note" })],
			{
				uuid: testUuid("88888888-8888-4888-8888-888888888888"),
				id: "archive_selected",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				retype: "archived_patient",
			},
			"archived_patient",
		),
	);
	for (const form of output.forms) {
		expect(form.operations.children.filter(isTag).map((e) => e.name)).toEqual([
			"archive_selected",
			"nova_guard_archive_selected_retype",
			"nova_close_selected_cases",
		]);
		expect(
			form.bind(`${scope}/archive_selected/case/update/case_type`),
		).toEqual({
			nodeset: `${scope}/archive_selected/case/update/case_type`,
			calculate: "'archived_patient'",
		});
		expect(
			child(child(form.operations, "nova_close_selected_cases"), "case")
				.children.filter(isTag)
				.map((e) => e.name),
		).toEqual(["close"]);
		// A close with no condition stands in the row's operations group with
		// no condition group around it, and its `close` carries no bind: its
		// block binds its id and its two timestamps alone.
		const blockBinds = form.model.children
			.filter(isTag)
			.filter(
				(e) =>
					e.name === "bind" &&
					e.attribs.nodeset?.startsWith(`${scope}/nova_close_selected_cases/`),
			)
			.map((e) => e.attribs.nodeset);
		expect(blockBinds.sort()).toEqual(
			["@case_id", "@date_modified", "@user_id"]
				.map((leaf) => `${scope}/nova_close_selected_cases/case/${leaf}`)
				.sort(),
		);
		selectedIdentity(form, "archive_selected");
		selectedIdentity(form, "nova_close_selected_cases");
	}
});
it("closes every selected case on a condition the Case Management tab cannot state, with HQ's close action never", () => {
	const doc = editDoc(
		fixture("close", [f({ kind: "text", id: "outcome" })]),
		(doc) => {
			const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
			const outcome = doc.fieldOrder[formUuid][0];
			(doc.forms[formUuid] as Form).closeCondition = eq(
				formField(outcome),
				literal("it's done"),
			);
		},
	);
	const output = artifacts(doc);
	expect(basicForm(output.hq, 0, 0).actions.close_case.condition.type).toBe(
		"never",
	);
	for (const form of output.forms) {
		// The block stands in the row's condition group, the only element of
		// the row's operations group, so a case the condition leaves open is
		// sent no block.
		expect(form.operations.children.filter(isTag).map((e) => e.name)).toEqual([
			"nova_condition_close",
		]);
		const group = child(form.operations, "nova_condition_close");
		expect(group.children.filter(isTag).map((e) => e.name)).toEqual([
			"nova_close_selected_cases",
		]);
		expect(
			child(child(group, "nova_close_selected_cases"), "case")
				.children.filter(isTag)
				.map((e) => e.name),
		).toEqual(["close"]);
		// The condition is the group's relevance, and nothing in the block
		// carries a bind of its own but its id and its two timestamps.
		expect(form.bind(`${scope}/nova_condition_close`)).toEqual({
			nodeset: `${scope}/nova_condition_close`,
			relevant: `/data/outcome = "it's done"`,
		});
		const blockBinds = form.model.children
			.filter(isTag)
			.filter(
				(e) =>
					e.name === "bind" &&
					e.attribs.nodeset?.startsWith(
						`${scope}/nova_condition_close/nova_close_selected_cases/`,
					),
			)
			.map((e) => e.attribs.nodeset);
		expect(blockBinds.sort()).toEqual(
			["@case_id", "@date_modified", "@user_id"]
				.map(
					(leaf) =>
						`${scope}/nova_condition_close/nova_close_selected_cases/case/${leaf}`,
				)
				.sort(),
		);
		selectedIdentity(form, "nova_condition_close/nova_close_selected_cases");
	}
});

it("writes automatic selection on the ordinary list and its collection datum", () => {
	const doc = editDoc(
		fixture("followup", [
			f({
				kind: "text",
				id: "note",
				caseWrite: { caseType: "patient", property: "note" },
			}),
		]),
		(doc) => {
			const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
			if (!config?.selection) throw new Error("Missing case selection");
			config.selection = { ...config.selection, autoSelect: true };
		},
	);
	const { hq, entry } = artifacts(doc);
	const pair = hq.modules[0]?.case_details;
	expect(pair?.short).toMatchObject({
		multi_select: true,
		auto_select: true,
		max_select_value: 15,
	});
	expect(pair?.long).not.toHaveProperty("auto_select");
	expect(
		one(findAll((element) => element.name === "instance-datum", entry.children))
			.attribs,
	).toMatchObject({
		autoselect: "true",
		"max-select-value": "15",
	});
});

it.each([false, true])(
	"emits a bound of 101 in HQ and Archive for the flat close (automatic %s)",
	(automatic) => {
		const doc = editDoc(
			fixture("close", [
				f({ kind: "hidden", id: "ready", calculate: "'yes'" }),
			]),
			(doc) => {
				doc.appSettings.runsOnlyOn = "web-apps";
				const [module] = doc.moduleOrder;
				const [form] = doc.formOrder[module];
				doc.forms[form].postSubmit = "app_home";
				const config = doc.modules[module].caseListConfig;
				if (!config) throw new Error("Missing case list");
				config.selection = {
					kind: "multiple",
					maximum: 101,
					...(automatic && { autoSelect: true }),
				};
			},
		);
		const { hq, entry } = artifacts(doc);
		expect(hq.modules[0]?.case_details.short).toMatchObject({
			multi_select: true,
			max_select_value: 101,
			...(automatic && { auto_select: true }),
		});
		const datum = one(
			findAll((element) => element.name === "instance-datum", entry.children),
		);
		expect(datum.attribs["max-select-value"]).toBe("101");
		expect(datum.attribs.autoselect ?? "false").toBe(String(automatic));
	},
);
