import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	mutationCommitVerdict,
	PendingEdits,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { mutationSequenceAdmissionIssue } from "@/lib/doc/mutationSequenceAdmission";
import { mutationTargetsInvalid } from "@/lib/doc/mutationTargetAdmission";
import { type Mutation, mutationSchema } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type CaseListConfig,
	type CaseOperation,
	caseOperationSchema,
	type Uuid,
} from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";
import { admitMutationBatch } from "../mutationAdmission";
import { appliedBatch } from "../mutations";
import { assertAdmittedDoc } from "./admittedDoc";

const MISSING = testUuid("missing-sequence-neighbor");

function literal(value: string) {
	return {
		kind: "term" as const,
		term: { kind: "literal" as const, value },
	};
}

interface Fixture {
	doc: BlueprintDoc;
	moduleOne: Uuid;
	moduleTwo: Uuid;
	formOne: Uuid;
	formTwo: Uuid;
	fieldOne: Uuid;
	fieldTwo: Uuid;
	select: Uuid;
	option: Uuid;
	column: Uuid;
	searchInput: Uuid;
	operation: Uuid;
}

function fixture(): Fixture {
	const built = buildDoc({
		modules: [
			{
				name: "One",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "First",
						type: "survey",
						fields: [
							f({ kind: "text", id: "a", label: proseText("A") }),
							f({
								kind: "single_select",
								id: "choice",
								label: proseText("Choice"),
								options: [
									{ value: "a", label: proseText("A") },
									{ value: "b", label: proseText("B") },
								],
							}),
						],
					},
				],
			},
			{
				name: "Two",
				forms: [
					{
						name: "Second",
						type: "survey",
						fields: [f({ kind: "text", id: "b", label: proseText("B") })],
					},
				],
			},
		],
		caseTypes: [
			{ name: "household", properties: [] },
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "visit_status", label: proseText("Status") },
				],
				parent_type: "household",
			},
		],
	});
	const [moduleOne, moduleTwo] = built.moduleOrder;
	const [formOne] = built.formOrder[moduleOne] ?? [];
	const [formTwo] = built.formOrder[moduleTwo] ?? [];
	const [fieldOne, select] = built.fieldOrder[formOne] ?? [];
	const [fieldTwo] = built.fieldOrder[formTwo] ?? [];
	const selectField = built.fields[select];
	if (
		selectField === undefined ||
		!("optionsSource" in selectField) ||
		selectField.optionsSource.kind !== "inline"
	) {
		throw new Error("select fixture missing");
	}
	const option = selectField.optionsSource.options[0]?.uuid;
	const column = built.modules[moduleOne]?.caseListConfig?.columns[0]?.uuid;
	if (column === undefined || option === undefined) {
		throw new Error("case-list fixture missing");
	}
	const searchInput = testUuid("sequence-search-input");
	const searchInputs: NonNullable<CaseListConfig["searchInputs"]> = [
		{
			uuid: searchInput,
			kind: "simple",
			name: "name",
			label: "Name",
			type: "text",
			property: "case_name",
		},
	];
	const operation = testUuid("sequence-operation");
	const caseOperation: CaseOperation = {
		uuid: operation,
		id: "create_patient",
		action: "create",
		caseType: "patient",
		target: { kind: "new" },
		name: literal("Patient"),
		writes: [{ property: "visit_status", value: literal("open") }],
		links: [
			{
				identifier: "parent",
				targetType: "household",
				target: { kind: "expression", expr: literal("household-one") },
				relationship: "child",
			},
		],
	};
	const doc = editDoc(built, (doc) => {
		const config = doc.modules[moduleOne].caseListConfig;
		if (config === undefined) throw new Error("case-list fixture missing");
		config.searchInputs = searchInputs;
		doc.forms[formOne].caseOperations = [caseOperation];
	});
	assertAdmittedDoc(doc);
	return {
		doc,
		moduleOne,
		moduleTwo,
		formOne,
		formTwo,
		fieldOne,
		fieldTwo,
		select,
		option,
		column,
		searchInput,
		operation,
	};
}

function missingAnchorMutations(fx: Fixture): Array<[string, Mutation]> {
	const currentColumn = fx.doc.modules[fx.moduleOne].caseListConfig?.columns[0];
	const currentInput =
		fx.doc.modules[fx.moduleOne].caseListConfig?.searchInputs[0];
	const selectField = fx.doc.fields[fx.select];
	if (
		currentColumn === undefined ||
		currentInput === undefined ||
		selectField === undefined ||
		!("optionsSource" in selectField) ||
		selectField.optionsSource.kind !== "inline"
	) {
		throw new Error("sequence fixture incomplete");
	}
	const currentOption = selectField.optionsSource.options[0];
	return [
		[
			"add case property",
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "new_value", label: proseText("New value") },
				after: "missing_property",
			},
		],
		[
			"add module",
			{
				kind: "addModule",
				module: {
					uuid: testUuid("new-sequence-module"),
					id: "new_sequence_module",
					name: "New module",
				},
				after: MISSING,
			},
		],
		["move module", { kind: "moveModule", uuid: fx.moduleOne, after: MISSING }],
		[
			"add form",
			{
				kind: "addForm",
				moduleUuid: fx.moduleOne,
				form: {
					uuid: testUuid("new-sequence-form"),
					id: "new_sequence_form",
					name: "New form",
					type: "survey",
				},
				after: MISSING,
			},
		],
		[
			"move form",
			{
				kind: "moveForm",
				uuid: fx.formOne,
				toModuleUuid: fx.moduleOne,
				after: MISSING,
			},
		],
		[
			"add field",
			{
				kind: "addField",
				parentUuid: fx.formOne,
				field: {
					uuid: testUuid("new-sequence-field"),
					kind: "text",
					id: "new_field",
					label: proseText("New field"),
				},
				after: MISSING,
			},
		],
		[
			"move field",
			{
				kind: "moveField",
				uuid: fx.fieldOne,
				toParentUuid: fx.formOne,
				after: MISSING,
			},
		],
		[
			"add worker information",
			{
				kind: "addUserProperty",
				property: {
					uuid: testUuid("new-sequence-user-property"),
					slug: "district",
					label: "District",
				},
				after: MISSING,
			},
		],
		[
			"add user type",
			{
				kind: "addUserType",
				userType: {
					uuid: testUuid("new-sequence-user-type"),
					name: "CHW",
				},
				after: MISSING,
			},
		],
		[
			"add persona",
			{
				kind: "addPersona",
				persona: {
					uuid: testUuid("new-sequence-persona"),
					name: "Pat",
				},
				after: MISSING,
			},
		],
		[
			"add column",
			{
				kind: "addColumn",
				moduleUuid: fx.moduleOne,
				column: {
					...structuredClone(currentColumn),
					uuid: testUuid("new-sequence-column"),
				},
				afterInList: MISSING,
				afterInDetail: fx.column,
			},
		],
		[
			"move column",
			{
				kind: "moveColumn",
				moduleUuid: fx.moduleOne,
				uuid: fx.column,
				surface: "list",
				after: MISSING,
			},
		],
		[
			"add Search input",
			{
				kind: "addSearchInput",
				moduleUuid: fx.moduleOne,
				searchInput: {
					...structuredClone(currentInput),
					uuid: testUuid("new-sequence-search-input"),
					name: "other",
				},
				after: MISSING,
			},
		],
		[
			"move Search input",
			{
				kind: "moveSearchInput",
				moduleUuid: fx.moduleOne,
				uuid: fx.searchInput,
				after: MISSING,
			},
		],
		[
			"add option",
			{
				kind: "addOption",
				fieldUuid: fx.select,
				option: {
					...structuredClone(currentOption),
					uuid: testUuid("new-sequence-option"),
					value: "new",
				},
				after: MISSING,
			},
		],
		[
			"move option",
			{
				kind: "moveOption",
				fieldUuid: fx.select,
				uuid: fx.option,
				after: MISSING,
			},
		],
		[
			"add operation write",
			{
				kind: "updateForm",
				uuid: fx.formOne,
				patch: {},
				caseOperationPatch: {
					operation: "add-write",
					uuid: fx.operation,
					value: { property: "priority", value: literal("high") },
					after: { property: "missing_property" },
				},
			},
		],
		[
			"move operation write",
			{
				kind: "updateForm",
				uuid: fx.formOne,
				patch: {},
				caseOperationPatch: {
					operation: "move-write",
					uuid: fx.operation,
					key: { property: "visit_status" },
					after: { property: "missing_property" },
				},
			},
		],
		[
			"add operation link",
			{
				kind: "updateForm",
				uuid: fx.formOne,
				patch: {},
				caseOperationPatch: {
					operation: "add-link",
					uuid: fx.operation,
					value: {
						identifier: "host",
						targetType: "household",
						target: { kind: "expression", expr: literal("household-one") },
						relationship: "child",
					},
					after: "missing_link",
				},
			},
		],
		[
			"move operation link",
			{
				kind: "updateForm",
				uuid: fx.formOne,
				patch: {},
				caseOperationPatch: {
					operation: "move-link",
					uuid: fx.operation,
					identifier: "parent",
					after: "missing_link",
				},
			},
		],
		[
			"move operation",
			{
				kind: "updateForm",
				uuid: fx.formOne,
				patch: {},
				caseOperationPatch: {
					operation: "move",
					uuid: fx.operation,
					after: MISSING,
				},
			},
		],
	];
}

it("replays a historical choice loss exactly but refuses it in new batches and private continuations", () => {
	const fx = fixture();
	const add = {
		kind: "addOption",
		fieldUuid: fx.select,
		option: {
			uuid: testUuid("additional"),
			value: "additional",
			label: proseText("Other"),
		},
	};
	const patch = {
		kind: "updateField",
		uuid: fx.select,
		targetKind: "single_select",
		patch: { label: proseText("New label") },
	};
	const batch = admitMutationBatch([add, patch]);
	const historical = appliedBatch(fx.doc, batch);
	expect(historical.doc.fields[fx.select]).toEqual({
		...fx.doc.fields[fx.select],
		label: patch.patch.label,
	});
	expect(historical.results).toEqual([undefined, undefined]);
	const verdict = mutationCommitVerdict(
		fx.doc,
		batch,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok ? [] : verdict.findings).toMatchObject([
		{
			code: "MUTATION_FIELD_PATCH_OVERWRITES_EDIT",
			details: { slot: "optionsSource", mutationIndex: "1" },
		},
	]);
	expect(verdict.nextDoc).toBe(fx.doc);
	const prefix = PendingEdits.restore(fx.doc, admitMutationBatch([add]));
	const staged = prefix.pending.prepare(admitMutationBatch([patch]));
	expect(staged.pending).toBeUndefined();
	expect(staged.prepared.refusedMutation).toMatchObject({
		mutationIndex: 1,
		refusal: { refused: "field-patch-overwrites-edit" },
	});
	const restored = PendingEdits.restore(fx.doc, batch);
	expect(restored.doc).toEqual(historical.doc);
	expect(
		restored.pending.prepare(
			admitMutationBatch([{ kind: "setAppName", name: "Next" }]),
		).prepared.refusedMutation,
	).toEqual(staged.prepared.refusedMutation);

	const relabel = { ...patch, patch: { label: proseText("Final label") } };
	const afterPatch = PendingEdits.restore(
		fx.doc,
		admitMutationBatch([patch]),
	).pending.prepare(admitMutationBatch([add, relabel]));
	expect(afterPatch.pending).toBeDefined();
	expect(afterPatch.prepared.nextDoc.fields[fx.select]).toMatchObject({
		label: relabel.patch.label,
		optionsSource: { options: expect.arrayContaining([add.option]) },
	});
	expect(afterPatch.prepared.nextDoc).toEqual(
		appliedBatch(fx.doc, admitMutationBatch([patch, add, relabel])).doc,
	);

	// After a whole-source replacement the field is no longer the batch's
	// original. A later patch preserves even intervening in-place edits.
	const replace = {
		...patch,
		patch: {
			optionsSource: {
				kind: "inline",
				options: [
					{
						uuid: testUuid("first-choice"),
						value: "first",
						label: proseText("First"),
					},
				],
			},
		},
	};
	const updated = PendingEdits.restore(
		fx.doc,
		admitMutationBatch([replace, add]),
	).pending.prepare(admitMutationBatch([patch]));
	expect(updated.pending).toBeDefined();
	expect(updated.prepared.nextDoc.fields[fx.select]).toMatchObject({
		label: patch.patch.label,
		optionsSource: { options: expect.arrayContaining([add.option]) },
	});
	expect(updated.prepared.nextDoc).toEqual(
		appliedBatch(fx.doc, admitMutationBatch([replace, add, patch])).doc,
	);
});

it("reopens stale historical choice edits without admitting them into another save", () => {
	const fx = fixture();
	const replacement = {
		uuid: testUuid("replacement"),
		value: "new",
		label: proseText("New"),
	};
	const cases = {
		kind: "cases",
		caseType: "patient",
		labelProperty: "case_name",
	};
	const inline = { kind: "inline", options: [replacement] };
	const stale = {
		kind: "updateOption",
		fieldUuid: fx.select,
		uuid: fx.option,
		option: { uuid: fx.option, value: "gone", label: proseText("Gone") },
	};
	for (const edit of [
		{
			kind: "updateField",
			uuid: fx.select,
			targetKind: "single_select",
			patch: { optionsSource: inline },
		},
		{
			kind: "convertField",
			uuid: fx.select,
			toKind: "multi_select",
			optionsSource: cases,
		},
	]) {
		const batch = admitMutationBatch([edit, stale]);
		const restored = PendingEdits.restore(fx.doc, batch);
		expect(restored.doc).toEqual(appliedBatch(fx.doc, batch).doc);
		expect(restored.doc.fields[fx.select]).toMatchObject({
			optionsSource: edit.kind === "updateField" ? inline : cases,
		});
		expect(prepareMutationCandidate(fx.doc, batch).targetAdmissionIssue).toBe(
			true,
		);
		const extension = restored.pending.prepare(
			admitMutationBatch([{ kind: "setAppName", name: "Next" }]),
		);
		expect(extension.prepared.targetAdmissionIssue).toBe(true);
		expect(extension.pending).toBeUndefined();
	}
});

it("tracks current choices through replacements and conversions beside a deep link edit", () => {
	const fx = fixture();
	const link = { uuid: testUuid("choice-link"), id: "original" };
	const doc = editDoc(fx.doc, (draft) => {
		draft.modules[fx.moduleOne].entryPoint = link;
	});
	const editLink = {
		kind: "updateEntryPoint",
		entryPointUuid: link.uuid,
		patch: { id: "updated" },
	};
	const next = {
		uuid: testUuid("new-choice"),
		label: proseText("New"),
		value: "new",
	};
	const source = { kind: "inline", options: [next] };
	const replace = {
		kind: "updateField",
		uuid: fx.select,
		targetKind: "single_select",
		patch: { optionsSource: source },
	};
	const update = (uuid: string) => ({
		kind: "updateOption",
		fieldUuid: fx.select,
		uuid,
		option: { uuid, value: "changed", label: proseText("Changed") },
	});
	const prepare = (...edits: unknown[]) =>
		prepareMutationCandidate(doc, admitMutationBatch([editLink, ...edits]));
	expect(prepare(replace, update(fx.option)).targetAdmissionIssue).toBe(true);
	expect(
		prepare(replace, update(next.uuid)).nextDoc.fields[fx.select],
	).toMatchObject({ optionsSource: { options: [update(next.uuid).option] } });
	const media = {
		kind: "setFieldMedia",
		fieldUuid: fx.select,
		optionUuid: fx.option,
		slot: "label",
		sharedOnly: true,
		media: null,
	};
	expect(prepare(replace, media).targetAdmissionIssue).toBe(true);
	const convert = {
		kind: "convertField",
		uuid: fx.select,
		toKind: "multi_select",
	};
	const cases = {
		kind: "cases",
		caseType: "patient",
		labelProperty: "case_name",
	};
	const toCases = { ...convert, optionsSource: cases };
	expect(prepare(toCases, update(fx.option)).targetAdmissionIssue).toBe(true);
	expect(
		prepare(toCases, { kind: "addOption", fieldUuid: fx.select, option: next })
			.targetAdmissionIssue,
	).toBe(true);
	expect(
		prepare(convert, update(fx.option)).nextDoc.fields[fx.select],
	).toMatchObject({
		kind: "multi_select",
		optionsSource: {
			options: expect.arrayContaining([update(fx.option).option]),
		},
	});
	expect(
		prepare({ ...convert, optionsSource: source }, update(next.uuid)).nextDoc
			.fields[fx.select],
	).toMatchObject({
		kind: "multi_select",
		optionsSource: { options: [update(next.uuid).option] },
	});
	expect(
		prepare(
			{ ...convert, toKind: "single_select", optionsSource: source },
			update(next.uuid),
		).targetAdmissionIssue,
	).toBe(true);
	expect(
		prepare(toCases, {
			...replace,
			targetKind: "multi_select",
			patch: {
				optionsSource: { kind: "inline", options: [update(fx.option).option] },
			},
		}).identityAdmissionIssue?.uuid,
	).toBe(fx.option);
});

describe("mutation sequence admission", () => {
	const shared = fixture();
	it.each(missingAnchorMutations(shared))(
		"rejects a missing logical neighbor for %s before reduction",
		(_label, mutation) => {
			const { doc } = shared;
			const admission = mutationSequenceAdmissionIssue(doc, [mutation]);
			expect(admission?.anchor).not.toBeUndefined();
			expect(mutationTargetsInvalid(doc, [mutation])).toBe(true);
			const verdict = mutationCommitVerdict(
				doc,
				[mutation],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok).toBe(false);
			if (verdict.ok) return;
			expect(verdict.findings.map((finding) => finding.code)).toEqual([
				"MUTATION_SEQUENCE_ANCHOR_INVALID",
			]);
		},
	);

	it("rejects a neighbor that exists in a different collection", () => {
		const fx = fixture();
		const mutation: Mutation = {
			kind: "moveForm",
			uuid: fx.formOne,
			toModuleUuid: fx.moduleOne,
			after: fx.formTwo,
		};
		expect(mutationSequenceAdmissionIssue(fx.doc, [mutation])).toMatchObject({
			anchor: fx.formTwo,
		});
	});

	it("reports the first retired anchor after additions, moves and removal", () => {
		const fx = fixture();
		const mutations: Mutation[] = [];
		let anchor = fx.fieldOne;
		for (let i = 0; i < 256; i++) {
			const uuid = testUuid(`sibling-${i}`);
			mutations.push({
				kind: "addField",
				parentUuid: fx.formOne,
				after: anchor,
				field: {
					kind: "text",
					id: `q_${i}`,
					label: proseText("Question"),
					uuid,
				},
			});
			anchor = uuid;
		}
		mutations.push(
			{
				kind: "moveField",
				uuid: anchor,
				toParentUuid: fx.formTwo,
				after: fx.fieldTwo,
			},
			{
				kind: "moveField",
				uuid: fx.fieldTwo,
				toParentUuid: fx.formTwo,
				after: anchor,
			},
			{ kind: "removeField", uuid: anchor },
		);
		const mutationIndex = mutations.length;
		mutations.push(
			{
				kind: "moveField",
				uuid: fx.fieldTwo,
				toParentUuid: fx.formTwo,
				after: anchor,
			},
			{
				kind: "moveField",
				uuid: fx.fieldOne,
				toParentUuid: fx.formOne,
				after: MISSING,
			},
		);
		expect(mutationSequenceAdmissionIssue(fx.doc, mutations)).toMatchObject({
			mutationIndex,
			anchor,
		});
	});

	it("retains moved forms when removing their original module and retires them with the destination", () => {
		const fx = fixture();
		const edits: Mutation[] = [
			{
				kind: "moveForm",
				uuid: fx.formOne,
				toModuleUuid: fx.moduleTwo,
				after: fx.formTwo,
			},
			{ kind: "removeModule", uuid: fx.moduleOne },
		];
		const edit: Mutation = {
			kind: "updateField",
			targetKind: "text",
			uuid: fx.fieldOne,
			patch: { id: "renamed" },
		};
		expect(mutationTargetsInvalid(fx.doc, [...edits, edit])).toBe(false);
		expect(
			mutationTargetsInvalid(fx.doc, [
				...edits,
				{ kind: "removeModule", uuid: fx.moduleTwo },
				edit,
			]),
		).toBe(true);
	});

	it("keeps the old column out of a rebuilt case list", () => {
		const fx = fixture();
		const edits: Mutation[] = [
			{
				kind: "updateModule",
				uuid: fx.moduleOne,
				patch: { caseListConfig: null },
			},
			{
				kind: "updateModule",
				uuid: fx.moduleOne,
				patch: {},
				ensureCaseListConfig: true,
			},
		];
		expect(mutationTargetsInvalid(fx.doc, edits)).toBe(false);
		expect(
			mutationTargetsInvalid(fx.doc, [
				...edits,
				{ kind: "removeColumn", moduleUuid: fx.moduleOne, uuid: fx.column },
			]),
		).toBe(true);
	});
	it("accepts an anchor introduced earlier in the same batch", () => {
		const fx = fixture();
		const first = testUuid("same-batch-first-module");
		const second = testUuid("same-batch-second-module");
		const mutations: Mutation[] = [
			{
				kind: "addModule",
				module: { uuid: first, id: "first_new", name: "First new module" },
				after: fx.moduleOne,
			},
			{
				kind: "addModule",
				module: { uuid: second, id: "second_new", name: "Second new module" },
				after: first,
			},
		];
		expect(mutationSequenceAdmissionIssue(fx.doc, mutations)).toBeUndefined();
		expect(mutationTargetsInvalid(fx.doc, mutations)).toBe(false);
	});

	it("interprets module anchors within the selected sibling group", () => {
		const fx = fixture();
		fx.doc = editDoc(fx.doc, (doc) => {
			doc.modules[fx.moduleTwo].parentModuleUuid = fx.moduleOne;
		});

		const historicalMove: Mutation = {
			kind: "moveModule",
			uuid: fx.moduleTwo,
			after: null,
		};
		expect(
			mutationSequenceAdmissionIssue(fx.doc, [historicalMove]),
		).toBeUndefined();
		expect(mutationTargetsInvalid(fx.doc, [historicalMove])).toBe(false);

		const crossGroupAnchor: Mutation = {
			kind: "moveModule",
			uuid: fx.moduleTwo,
			after: fx.moduleOne,
		};
		expect(
			mutationSequenceAdmissionIssue(fx.doc, [crossGroupAnchor]),
		).toMatchObject({ anchor: fx.moduleOne });
	});

	it("refuses nested parents and parent removal races in batch order", () => {
		const fx = fixture();
		fx.doc = editDoc(fx.doc, (doc) => {
			doc.modules[fx.moduleTwo].parentModuleUuid = fx.moduleOne;
		});
		const grandchild = testUuid("nested-grandchild-module");
		const newborn = testUuid("racing-newborn-child-module");

		expect(
			mutationTargetsInvalid(fx.doc, [
				{
					kind: "addModule",
					module: {
						uuid: grandchild,
						id: "grandchild",
						name: "Grandchild",
						parentModuleUuid: fx.moduleTwo,
					},
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(fx.doc, [
				{ kind: "removeModule", uuid: fx.moduleOne },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(fx.doc, [
				{ kind: "removeModule", uuid: fx.moduleTwo },
				{
					kind: "addModule",
					module: {
						uuid: newborn,
						id: "newborn",
						name: "Newborn",
						parentModuleUuid: fx.moduleOne,
					},
				},
				{ kind: "removeModule", uuid: fx.moduleOne },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(fx.doc, [
				{ kind: "removeModule", uuid: fx.moduleTwo },
				{
					kind: "addModule",
					module: {
						uuid: newborn,
						id: "newborn",
						name: "Newborn",
						parentModuleUuid: fx.moduleOne,
					},
				},
				{ kind: "removeModule", uuid: newborn },
				{ kind: "removeModule", uuid: fx.moduleOne },
			]),
		).toBe(false);
		expect(
			mutationTargetsInvalid(fx.doc, [
				{
					kind: "moveModule",
					uuid: fx.moduleTwo,
					parentModuleUuid: null,
					after: fx.moduleOne,
				},
				{ kind: "removeModule", uuid: fx.moduleOne },
			]),
		).toBe(false);
	});

	it("keeps operation birth as the one explicit append-only sequence arm", () => {
		const fx = fixture();
		const operation = caseOperationSchema.parse({
			uuid: testUuid("append-operation"),
			id: "update_patient",
			action: "create",
			caseType: "patient",
			target: { kind: "new" },
			name: literal("Patient"),
		});
		const mutation: Mutation = {
			kind: "updateForm",
			uuid: fx.formOne,
			patch: {},
			caseOperationChange: { operation: "add", value: operation },
		};
		expect(mutationSchema.safeParse(mutation).success).toBe(true);
		expect(mutationSequenceAdmissionIssue(fx.doc, [mutation])).toBeUndefined();
		const verdict = mutationCommitVerdict(
			fx.doc,
			[mutation],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		expect(
			verdict.nextDoc.forms[fx.formOne].caseOperations?.map(
				(item) => item.uuid,
			),
		).toEqual([fx.operation, operation.uuid]);
	});
});
