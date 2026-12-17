import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import {
	availableLookupContext,
	DESTINATIONS_LOOKUP,
} from "@/lib/__tests__/lookupFixtures";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	heldClosed,
	historicalOpening,
	PHONE_FIELD,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { createBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import { planConflictReplay } from "@/lib/doc/identityMoves";
import {
	extractLookupReferenceTargets,
	lookupTypeIndex,
} from "@/lib/doc/lookupReferences";
import { NO_RECORDED_HOLDS } from "@/lib/doc/placementHolds";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	caseOperationSchema,
	type Expression,
	type PersistableDoc,
} from "@/lib/domain";
import {
	arith,
	coalesce,
	formField,
	ifExpr,
	isBlank,
	literal,
	matchAll,
	now,
	tableLookup,
	term,
	today,
} from "@/lib/domain/expression/builders";
import { openingDayAnswerFacts } from "@/lib/domain/expression/inference";
import { fieldWalkOf } from "@/lib/domain/fieldWalk";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { runHistoryStep } from "../historyStep";

const { tableId, valueColumnId, labelColumnId, definition } =
	DESTINATIONS_LOOKUP;
const lookup = (column: typeof valueColumnId) =>
	tableLookup(tableId, column, matchAll());
function tables(other: "date" | "text", revision = "1") {
	const context = availableLookupContext([
		{
			...definition,
			definitionRevision: parseLookupRevision(revision),
			columns: definition.columns.map((column) => ({
				...column,
				dataType: column.id === valueColumnId ? "date" : other,
			})),
		},
	]);
	if (context.kind !== "available") throw new Error("Missing lookup data.");
	return { ...context, projectRevision: parseLookupRevision(revision) };
}
const write = (doc: PersistableDoc) =>
	doc.forms[FORM]?.caseOperations?.find(({ uuid }) => uuid === HELD)
		?.writes?.[0];

const historicalLookup = (column: typeof valueColumnId) =>
	historicalOpening(lookup(column));

function hiddenOpeningLookup(
	answerType: "untyped" | "text" | "date" | "datetime",
	column = labelColumnId,
	mark: false | "lookup" = "lookup",
) {
	const historical = historicalOpening(term(formField(CLOSED_FIELD)), mark);
	return editDoc(historical, (draft) => {
		draft.fields[CLOSED_FIELD] = {
			uuid: CLOSED_FIELD,
			kind: "hidden",
			id: "visit_day",
			answerType,
			default_value: lookup(column),
		};
	});
}

function calculatedOpeningLookup(mark: false | "lookup") {
	const historical = historicalOpening(term(formField(CLOSED_FIELD)), mark);
	return editDoc(historical, (draft) => {
		draft.fields[CLOSED_FIELD] = {
			uuid: CLOSED_FIELD,
			kind: "hidden",
			id: "visit_day",
			calculate: lookup(labelColumnId),
		};
	});
}

it.each(["date", "text"] as const)(
	"checks a %s lookup captured after moving its starting answer ahead of the opening day",
	(type) => {
		const source = testUuid("visit-reference-day");
		const doc = editDoc(calculatedOpeningLookup(false), (draft) => {
			draft.fields[CLOSED_FIELD] = {
				uuid: CLOSED_FIELD,
				kind: "hidden",
				id: "visit_day",
				answerType: "untyped",
				default_value: term(formField(source)),
			};
			draft.fields[source] = {
				uuid: source,
				kind: "hidden",
				id: "starting_value",
				answerType: "untyped",
				default_value: lookup(type === "date" ? valueColumnId : labelColumnId),
			};
			draft.fieldOrder[FORM].push(source);
			draft.fieldParent[source] = FORM;
		});
		const context = tables("text");
		expectAdmittedDoc(doc, context);
		// At first the copy runs before its source and captures a blank.
		// The move changes which value it captures without editing a formula.
		const result = mutationCommitVerdict(
			doc,
			[
				{
					kind: "moveField",
					uuid: CLOSED_FIELD,
					toParentUuid: FORM,
					after: source,
				},
			],
			context,
		);
		if (type === "date") {
			if (!result.ok) throw new Error(JSON.stringify(result.findings));
			expect(write(result.nextDoc)?.reservedName).toBeUndefined();
		} else {
			if (result.ok) throw new Error("The earlier answer supplied text.");
			expect(result.findings.map(({ code }) => code)).toContain(
				"CASE_OPERATION_EXPRESSION_TYPE",
			);
		}
	},
);

function withoutOpeningMark(doc: BlueprintDoc) {
	const expected = structuredClone(toPersistableDoc(doc));
	const opening = write(expected);
	if (!opening) throw new Error("Missing the held write.");
	delete opening.reservedName;
	return expected;
}

const updateOpeningDay = (
	patch: { value: Expression } | { condition: Expression },
): Mutation => ({
	kind: "updateForm",
	uuid: FORM,
	patch: {},
	caseOperationPatch: {
		operation: "update-write",
		uuid: HELD,
		key: { property: "date_opened" },
		patch,
	},
});

const removeOpeningChange: Mutation = {
	kind: "updateForm",
	uuid: FORM,
	patch: {},
	caseOperationChange: { operation: "remove", uuid: HELD },
};

function trackedOpeningDay(
	historical: BlueprintDoc,
	lookupContext = tables("text"),
) {
	const store = createBlueprintDocStore();
	store.getState().load(toPersistableDoc(historical));
	store.getState().startTracking();
	const check = (mutations: Mutation[], current = lookupContext) => {
		const result = mutationCommitVerdict(
			store.getState().doc,
			mutations,
			current,
		);
		if (!result.ok) throw new Error(JSON.stringify(result.findings));
		return result;
	};
	const commit = (edit: ReturnType<typeof check>) => {
		store.getState().commitDoc(edit.nextDoc, edit.mutations);
	};
	const applyPeer = (edit: ReturnType<typeof check>) => {
		store.getState().beginRemoteApply();
		try {
			store.getState().applyMany(edit.mutations);
		} finally {
			store.getState().endRemoteApply();
		}
	};
	const step = (action: "undo" | "redo", current = lookupContext) => {
		expect(
			runHistoryStep(store.getState(), action, {
				canEdit: true,
				lookupCommitState: { kind: "ready", lookupContext: current },
			}),
		).toMatchObject({ kind: "applied" });
		return store.getState().doc;
	};
	const commands = createBlueprintMutations(store, {
		canEdit: true,
		authoringLanguage: null,
		lookupCommitState: { kind: "ready", lookupContext },
	}).inline;
	return { store, check, commit, applyPeer, step, lookupContext, commands };
}

// Autosave checks the batch with Project definitions. The other tab
// then applies the saved commands without consulting those definitions.
function replayBatch(
	editor: ReturnType<typeof trackedOpeningDay>,
	peer: ReturnType<typeof trackedOpeningDay>,
	current = editor.lookupContext,
) {
	const queued = editor.store.getState().takeCommandBatches();
	expect(queued).toHaveLength(1);
	const saved = peer.check(JSON.parse(JSON.stringify(queued[0])), current);
	expect(saved.mutations).toEqual(queued[0]);
	const expected = toPersistableDoc(editor.store.getState().doc);
	expect(toPersistableDoc(saved.nextDoc)).toEqual(expected);
	peer.applyPeer(saved);
	expect(toPersistableDoc(peer.store.getState().doc)).toEqual(expected);
}

// The lookup chooses an answer, but the question kinds determine whether
// that answer is a day. An older app could hold a mark in either case.
function conditionalOpeningDay(
	kind: "date" | "time" | "hidden" | "datetime" | "starting day",
	count: 1 | 2,
	condition: "direct" | "hidden" = "direct",
) {
	const questions = [CLOSED_FIELD];
	const historical = editDoc(heldClosed(), (draft) => {
		if (kind === "datetime") draft.appSettings.runsOnlyOn = "android";
		let chooseFirst = isBlank(lookup(labelColumnId));
		if (condition === "hidden") {
			const uuid = testUuid("opening-day-table-note");
			draft.fields[uuid] = {
				uuid,
				kind: "hidden",
				id: "table_note",
				calculate: lookup(labelColumnId),
			};
			draft.fieldOrder[FORM].push(uuid);
			draft.fieldParent[uuid] = FORM;
			chooseFirst = isBlank(formField(uuid));
		}
		if (count === 2) {
			const second = testUuid("opening-day-visit-b");
			questions.push(second);
			draft.fieldOrder[FORM].push(second);
			draft.fieldParent[second] = FORM;
		}
		for (const [index, uuid] of questions.entries()) {
			const id = index === 0 ? "visit_a" : "visit_b";
			draft.fields[uuid] =
				kind === "starting day"
					? { uuid, kind: "hidden", id, default_value: today() }
					: kind === "hidden"
						? { uuid, kind, id, calculate: today() }
						: {
								uuid,
								kind,
								id,
								label: proseText(index === 0 ? "Visit A" : "Visit B"),
								...(kind === "datetime" && { default_value: now() }),
							};
		}
		const opening = write(draft);
		if (!opening) throw new Error("Missing the held write.");
		opening.property = "date_opened";
		opening.value = ifExpr(
			chooseFirst,
			term(formField(questions[0])),
			term(formField(questions[count - 1])),
		);
	});
	const opening = write(historical);
	if (!opening) throw new Error("Missing the held write.");
	const tracked = trackedOpeningDay(historical);
	const convert = (toKind: "date" | "time") => {
		const edit = tracked.check(
			questions.map((uuid) => ({ kind: "convertField", uuid, toKind })),
		);
		for (const uuid of questions)
			expect(edit.nextDoc.fields[uuid].kind).toBe(toKind);
		return edit;
	};
	return { ...tracked, opening, convert };
}

it("clears the old Time mark on both tabs when a hidden lookup chooses between two answers converted to Date", () => {
	const editor = conditionalOpeningDay("time", 2, "hidden");
	const before = editor.store.getState().doc;
	expectAdmittedDoc(before, editor.lookupContext);
	expect(write(before)?.reservedName).toBe(true);
	const peer = trackedOpeningDay(before);
	editor.commit(editor.convert("date"));
	expect(write(editor.store.getState().doc)).toStrictEqual({
		property: "date_opened",
		value: editor.opening.value,
	});
	replayBatch(editor, peer);
});

it.each([1, 2] as const)(
	"undo drops a redundant Date mark and redo restores the Time mark for %i distinct answers",
	(count) => {
		const { store, opening, convert, commit, step } = conditionalOpeningDay(
			"date",
			count,
		);
		const unmarked = withoutOpeningMark(store.getState().doc);
		const edit = convert("time");
		commit(edit);
		expect(write(store.getState().doc)).toEqual(opening);
		expect(toPersistableDoc(step("undo"))).toEqual(unmarked);
		// The original conversion changed only the questions. Redo must
		// also reverse the mark removal that the gate added to Undo.
		expect(toPersistableDoc(step("redo"))).toEqual(
			toPersistableDoc(edit.nextDoc),
		);
		expect(toPersistableDoc(step("undo"))).toEqual(unmarked);
	},
);

it.each([
	{
		change: "editing a Hidden Value calculation",
		kind: "hidden",
		mutation: {
			kind: "updateField",
			uuid: CLOSED_FIELD,
			targetKind: "hidden",
			patch: { calculate: term(literal("later")) },
		},
		expected: { kind: "hidden", calculate: term(literal("later")) },
	},
	{
		change: "setting the answer type of a Hidden Value to Text",
		kind: "starting day",
		mutation: {
			kind: "updateField",
			uuid: CLOSED_FIELD,
			targetKind: "hidden",
			patch: { answerType: "text" },
		},
		expected: { kind: "hidden", default_value: today(), answerType: "text" },
	},
	{
		// Only a visible Date and Time answer can supply its day directly.
		// The Hidden Value still starts at now() and has the same scalar type.
		change: "converting an Android Date and Time question to a Hidden Value",
		kind: "datetime",
		mutation: { kind: "convertField", uuid: CLOSED_FIELD, toKind: "hidden" },
		expected: { kind: "hidden", default_value: now() },
	},
] as const)(
	"undo restores the day without the redundant mark after $change",
	({ kind, mutation, expected }) => {
		const { store, check, commit, step } = conditionalOpeningDay(kind, 1);
		const before = store.getState().doc;
		const edit = check([mutation]);
		expect(edit.mutations).toHaveLength(1);
		expect(edit.nextDoc.fields[CLOSED_FIELD]).toMatchObject(expected);
		expect(edit.nextDoc.forms).toEqual(before.forms);
		commit(edit);
		expect(toPersistableDoc(step("undo"))).toEqual(withoutOpeningMark(before));
		expect(toPersistableDoc(step("redo"))).toEqual(
			toPersistableDoc(edit.nextDoc),
		);
	},
);

it.each([
	{ change: "changing its calculation to Date", remove: false },
	{ change: "removing the case change", remove: true },
])(
	"undo refuses to restore unmarked Text as an opening day after $change",
	({ remove }) => {
		const historical = calculatedOpeningLookup(false);
		const editor = trackedOpeningDay(historical);
		const { store, step, lookupContext, commands } = editor;
		expectAdmittedDoc(historical, lookupContext);
		const peer = trackedOpeningDay(historical);
		const calculate = (column: typeof valueColumnId) =>
			commands.updateField(CLOSED_FIELD, "hidden", {
				calculate: lookup(column),
			});
		if (remove) {
			expect(commands.commitMany([removeOpeningChange]).ok).toBe(true);
			expect(write(store.getState().doc)).toBeUndefined();
		} else {
			expect(calculate(valueColumnId).ok).toBe(true);
			expect(store.getState().doc.fields[CLOSED_FIELD]).toMatchObject({
				calculate: lookup(valueColumnId),
			});
			expect(write(store.getState().doc)).toStrictEqual(write(historical));
			// An ordinary edit back to Text still has to supply a date.
			expect(calculate(labelColumnId).ok).toBe(false);
		}
		const edited = toPersistableDoc(store.getState().doc);
		replayBatch(editor, peer);

		const refuseUndo = (current: typeof lookupContext) => {
			const state = store.getState();
			const inverse = state.historyStepBatch("undo");
			if (!inverse) throw new Error("Missing the correction to undo.");
			const access = {
				canEdit: true,
				lookupCommitState: { kind: "ready" as const, lookupContext: current },
			};
			expect(runHistoryStep(state, "undo", access)).toMatchObject({
				kind: "refused",
			});
			// Confirming the same step or sending it straight to autosave
			// cannot turn the old assignment into an exception.
			const confirmed = createBlueprintMutations(store, {
				...access,
				authoringLanguage: null,
			}).inline;
			expect(confirmed.commitStated(inverse.batch, "undo").ok).toBe(false);
			const saved = mutationCommitVerdict(
				peer.store.getState().doc,
				JSON.parse(JSON.stringify(inverse.batch)),
				current,
			);
			expect(saved).toMatchObject({
				ok: false,
				findings: [{ code: "CASE_OPERATION_EXPRESSION_TYPE" }],
			});
			expect(store.getState()).toBe(state);
			expect(toPersistableDoc(state.doc)).toEqual(edited);
			expect(state.takeCommandBatches()).toEqual([]);
		};
		refuseUndo(lookupContext);
		if (remove) return;

		// The correction freed the old column. If it now supplies a Date,
		// the very same Undo can restore it without a mark.
		const current = tables("date", "2");
		expect(toPersistableDoc(step("undo", current))).toEqual(
			toPersistableDoc(historical),
		);
		replayBatch(editor, peer, current);
		expect(toPersistableDoc(step("redo", current))).toEqual(edited);
		replayBatch(editor, peer, current);
		refuseUndo(tables("text", "3"));
	},
);

function capturedOpeningDay(
	source: "Hidden Value" | "generated repeat count" | "repeat boundary",
) {
	const relay = testUuid("opening-day-relay");
	let after = PHONE_FIELD;
	const historical = editDoc(calculatedOpeningLookup("lookup"), (draft) => {
		draft.fields[CLOSED_FIELD] = {
			uuid: CLOSED_FIELD,
			kind: "hidden",
			id: "captured",
			answerType: "untyped",
			default_value: term(formField(relay)),
		};
		draft.fieldParent[relay] = FORM;
		if (source === "repeat boundary") {
			// Both starting answers run as the row opens. Moving the relay
			// immediately before the repeat keeps their order, but the row now
			// sees its parent's settled 7 instead of the temporary Text answer.
			const repeat = testUuid("opening-day-rows");
			const member = testUuid("opening-day-row-member");
			draft.fields[repeat] = {
				uuid: repeat,
				kind: "repeat",
				id: "members",
				label: proseText("Members"),
				repeat_mode: "user_controlled",
			};
			draft.fields[relay] = {
				uuid: relay,
				kind: "hidden",
				id: "relay",
				default_value: lookup(labelColumnId),
				calculate: term(literal(7)),
			};
			draft.fields[member] = {
				uuid: member,
				kind: "text",
				id: "member",
				label: proseText("Member"),
			};
			draft.fieldOrder[FORM] = [PHONE_FIELD, repeat];
			draft.fieldOrder[repeat] = [relay, CLOSED_FIELD, member];
			draft.fieldParent[repeat] = FORM;
			draft.fieldParent[relay] = repeat;
			draft.fieldParent[CLOSED_FIELD] = repeat;
			draft.fieldParent[member] = repeat;
			const update = draft.forms[FORM].caseOperations?.find(
				({ uuid }) => uuid === HELD,
			);
			if (update?.action !== "update") throw new Error("Missing the update.");
			update.forEach = { repeat };
		} else if (source === "Hidden Value") {
			// Stage triggers the relay with Text. Moving the relay before
			// the copy lets its own starting answer replace that Text with 7.
			const stage = testUuid("opening-day-stage");
			draft.fields[stage] = {
				uuid: stage,
				kind: "hidden",
				id: "stage",
				default_value: lookup(labelColumnId),
				calculate: term(literal(7)),
			};
			draft.fields[relay] = {
				uuid: relay,
				kind: "hidden",
				id: "relay",
				default_value: term(literal(7)),
				calculate: term(formField(stage)),
			};
			draft.fieldOrder[FORM] = [PHONE_FIELD, stage, CLOSED_FIELD, relay];
			draft.fieldParent[stage] = FORM;
			after = stage;
		} else {
			// The lookup now starts the relay itself. Moving it before n
			// lets n trigger a new count that replaces Text before the copy.
			const n = testUuid("opening-day-count-input");
			const repeat = testUuid("opening-day-members");
			const member = testUuid("opening-day-member");
			draft.fields[n] = {
				uuid: n,
				kind: "int",
				id: "n",
				label: proseText("Number of members"),
				default_value: term(literal(1)),
			};
			draft.fields[repeat] = {
				uuid: repeat,
				kind: "repeat",
				id: "members",
				repeat_mode: "count_bound",
				repeat_count: arith("+", term(formField(n)), term(literal(1))),
			};
			draft.fields[member] = {
				uuid: member,
				kind: "text",
				id: "member",
				label: proseText("Member"),
			};
			draft.fields[relay] = {
				uuid: relay,
				kind: "hidden",
				id: "relay",
				default_value: lookup(labelColumnId),
				calculate: term({
					kind: "form-node",
					node: { kind: "repeat", repeat, role: "count-result" },
					spelling: "relative",
				}),
			};
			draft.fieldOrder[FORM] = [PHONE_FIELD, n, repeat, relay, CLOSED_FIELD];
			draft.fieldOrder[repeat] = [member];
			draft.fieldParent[n] = FORM;
			draft.fieldParent[repeat] = FORM;
			draft.fieldParent[member] = repeat;
		}
	});
	const move: Mutation = {
		kind: "moveField",
		uuid: relay,
		toParentUuid: FORM,
		after,
	};
	return { historical, move };
}

// A second timeline takes the same Undo before a peer's change. Its queued
// commands must still pass autosave against the unchanged assignment.
function queueOpeningUndo(
	early: ReturnType<typeof trackedOpeningDay>,
	peer: ReturnType<typeof trackedOpeningDay>,
) {
	early.store.getState().takeCommandBatches();
	const undone = early.step("undo");
	expect(write(undone)?.reservedName).toBe("lookup");
	const queued = early.store.getState().takeCommandBatches();
	expect(queued).toHaveLength(1);
	const wire = JSON.parse(JSON.stringify(queued[0]));
	const saved = peer.check(wire);
	expect(saved.mutations).toEqual(queued[0]);
	expect(toPersistableDoc(saved.nextDoc)).toEqual(toPersistableDoc(undone));
	return { undone, pending: saved.mutations, wire };
}

function expectStaleUndoRefused(
	editor: ReturnType<typeof trackedOpeningDay>,
	peer: ReturnType<typeof trackedOpeningDay>,
	{ pending, wire }: ReturnType<typeof queueOpeningUndo>,
) {
	const state = editor.store.getState();
	const { lookupContext } = editor;
	expect(
		runHistoryStep(state, "undo", {
			canEdit: true,
			lookupCommitState: { kind: "ready", lookupContext },
		}),
	).toMatchObject({ kind: "refused" });
	// A confirmation offered before the peer's edit also checks the current
	// assignment, as does autosave of an already queued Undo.
	expect(editor.commands.commitStated(pending, "undo")).toEqual({
		ok: false,
		messages: [expect.stringContaining("moved, changed type, or disappeared")],
	});
	expect(editor.store.getState()).toBe(state);
	expect(state.takeCommandBatches()).toEqual([]);
	expect(
		mutationCommitVerdict(peer.store.getState().doc, wire, lookupContext),
	).toMatchObject({
		ok: false,
		findings: [{ code: "MUTATION_TARGET_INVALID" }],
	});
}

it("refuses to restore a held lookup mark onto a peer's replacement opening-day formula", () => {
	const historical = calculatedOpeningLookup("lookup");
	const editor = trackedOpeningDay(historical);
	expectAdmittedDoc(historical, editor.lookupContext);
	const peer = trackedOpeningDay(historical);
	const early = trackedOpeningDay(historical);
	for (const { commands, store } of [editor, early]) {
		// Correct only the Hidden Value. The gate clears the old mark on
		// the unchanged case write when the answer becomes a Date.
		const outcome = commands.updateField(CLOSED_FIELD, "hidden", {
			calculate: lookup(valueColumnId),
		});
		expect(outcome.ok).toBe(true);
		expect(write(store.getState().doc)).toStrictEqual({
			property: "date_opened",
			value: term(formField(CLOSED_FIELD)),
		});
	}
	replayBatch(editor, peer);
	const queued = queueOpeningUndo(early, peer);
	expect(toPersistableDoc(queued.undone)).toEqual(toPersistableDoc(historical));

	// The replacement still supplies a Date, but never held the Text mark.
	const value = coalesce(
		term(formField(CLOSED_FIELD)),
		term(formField(CLOSED_FIELD)),
	);
	peer.commit(peer.check([updateOpeningDay({ value })]));
	replayBatch(peer, editor);
	expect(write(editor.store.getState().doc)).toStrictEqual({
		property: "date_opened",
		value,
	});
	expectStaleUndoRefused(editor, peer, queued);
});

it.each(["Hidden Value", "generated repeat count", "repeat boundary"] as const)(
	"refuses fresh, pending and queued Undo when a peer changes the opening day captured through a %s",
	(source) => {
		const { historical, move } = capturedOpeningDay(source);
		const context = tables("text");
		expectAdmittedDoc(historical, context);
		const types = lookupTypeIndex(context);
		const captured = (doc: BlueprintDoc) =>
			openingDayAnswerFacts(doc, types)
				.submittedOutputs?.get(CLOSED_FIELD)
				?.filter(({ blank }) => !blank)
				.map(({ type }) => type);
		expect(captured(historical)).toContain("text");
		const editor = trackedOpeningDay(historical, context);
		const peer = trackedOpeningDay(historical, context);
		const early = trackedOpeningDay(historical, context);
		// Keep the write itself. Correcting the starting answer clears its
		// genuine mark, so Undo must check the assignment before restoring it.
		for (const tab of [editor, early]) {
			const result = tab.commands.updateField(CLOSED_FIELD, "hidden", {
				default_value: lookup(valueColumnId),
			});
			expect(result.ok).toBe(true);
			expect(write(tab.store.getState().doc)).toStrictEqual({
				property: "date_opened",
				value: term(formField(CLOSED_FIELD)),
			});
		}
		replayBatch(editor, peer);
		const queued = queueOpeningUndo(early, peer);
		expect(toPersistableDoc(queued.undone)).toEqual(
			toPersistableDoc(historical),
		);

		const corrected = peer.store.getState().doc;
		peer.commit(peer.check([move]));
		replayBatch(peer, editor);
		const moved = peer.store.getState().doc;
		expect(moved.fields).toEqual(corrected.fields);
		// Show what the original starting answer would now capture with
		// this order, independently of whether the guarded Undo succeeds.
		const reordered = early.check([move]).nextDoc;
		expect(reordered.fields).toEqual(historical.fields);
		expect(reordered.fieldOrder).toEqual(moved.fieldOrder);
		if (source === "repeat boundary") {
			const starts = (doc: BlueprintDoc) =>
				fieldWalkOf(doc.fieldOrder, FORM).uuids.filter(
					(uuid) => doc.fields[uuid].kind === "hidden",
				);
			expect(starts(moved)).toEqual(starts(historical));
		}
		const answers = captured(reordered);
		expect(answers).toContain("int");
		expect(answers).not.toContain("text");
		expectStaleUndoRefused(editor, peer, queued);
	},
);

it.each([
	"initial edit",
	"gated Undo and Redo",
	"confirmed Undo and Redo",
] as const)(
	"undo refuses a peer's new Text calculation for an unmarked opening day after %s",
	(stage) => {
		const historical = calculatedOpeningLookup(false);
		// A full Undo and Redo cycle starts with an ordinary Date. An older
		// Text assignment can also be removed, but cannot be restored.
		const context = tables(stage === "initial edit" ? "text" : "date");
		expectAdmittedDoc(historical, context);
		const editor = trackedOpeningDay(historical, context);
		const peer = trackedOpeningDay(historical, context);
		editor.commit(editor.check([removeOpeningChange]));
		replayBatch(editor, peer);
		if (stage !== "initial edit") {
			for (const action of ["undo", "redo"] as const) {
				if (stage === "confirmed Undo and Redo") {
					const step = editor.store.getState().historyStepBatch(action);
					if (!step) throw new Error("Missing the step to confirm.");
					const outcome = editor.commands.commitStated(step.batch, action);
					expect(outcome.ok).toBe(true);
				} else editor.step(action);
				const saved = write(editor.store.getState().doc);
				if (action === "undo") expect(saved).toStrictEqual(write(historical));
				else expect(saved).toBeUndefined();
				replayBatch(editor, peer);
			}
		}
		peer.commit(
			peer.check([
				{
					kind: "updateField",
					uuid: CLOSED_FIELD,
					targetKind: "hidden",
					patch: { calculate: term(literal("later")) },
				},
			]),
		);
		replayBatch(peer, editor);
		const state = editor.store.getState();
		// The inverse still restores the original unmarked write. The gate
		// must judge it against the formula the peer has since supplied.
		const inverse = state.historyStepBatch("undo")?.batch;
		expect(inverse).toHaveLength(1);
		const add = inverse?.[0];
		if (
			add?.kind !== "updateForm" ||
			add.caseOperationChange?.operation !== "add"
		)
			throw new Error("Missing the restored case change.");
		expect(add.caseOperationChange.value.writes).toEqual([write(historical)]);
		expect(
			runHistoryStep(state, "undo", {
				canEdit: true,
				lookupCommitState: {
					kind: "ready",
					lookupContext: editor.lookupContext,
				},
			}),
		).toMatchObject({ kind: "refused" });
		expect(editor.store.getState()).toBe(state);
		expect(state.takeCommandBatches()).toEqual([]);
	},
);

it.each([
	["date", "direct lookup"],
	["datetime", "direct lookup"],
	["date", "earlier Hidden Value"],
	["datetime", "earlier Hidden Value"],
] as const)(
	"checks the column supplying a %s Hidden Value's opening day (%s)",
	(answerType, source) => {
		const base = hiddenOpeningLookup(answerType, valueColumnId, false);
		const target =
			source === "direct lookup" ? CLOSED_FIELD : testUuid("starting-day");
		const before =
			target === CLOSED_FIELD
				? base
				: editDoc(base, (draft) => {
						// The first starting answer runs before the typed copy, so
						// the copy sees the column's value when the form opens.
						draft.fields[target] = {
							uuid: target,
							kind: "hidden",
							id: "starting_day",
							answerType: "untyped",
							default_value: lookup(valueColumnId),
						};
						draft.fieldOrder[FORM].unshift(target);
						draft.fieldParent[target] = FORM;
						const opening = draft.fields[CLOSED_FIELD];
						if (opening.kind !== "hidden") throw new Error("Missing the copy.");
						opening.default_value = term(formField(target));
					});
		const patch = { default_value: lookup(labelColumnId) };
		const text = trackedOpeningDay(before, tables("text"));
		expectAdmittedDoc(before, text.lookupContext);
		const initial = text.store.getState();
		expect(text.commands.updateField(target, "hidden", patch).ok).toBe(false);
		expect(text.store.getState()).toBe(initial);
		expect(initial.takeCommandBatches()).toEqual([]);
		expect(
			mutationCommitVerdict(
				initial.doc,
				[{ kind: "updateField", uuid: target, targetKind: "hidden", patch }],
				text.lookupContext,
			),
		).toMatchObject({
			ok: false,
			findings: [
				{
					code: "CASE_OPERATION_EXPRESSION_TYPE",
					location: { formUuid: FORM },
					details: {
						reason: "opening-day-column",
						property: "date_opened",
						operationUuid: HELD,
					},
				},
			],
		});

		// The identical edit is valid when the new column supplies a day.
		const context = tables("date", "2");
		const editor = trackedOpeningDay(before, context);
		const peer = trackedOpeningDay(before, context);
		const edited = editor.commands.updateField(target, "hidden", patch);
		if (!edited.ok) throw new Error(JSON.stringify(edited));
		const after = editor.store.getState().doc;
		expect(after.fields[target]).toMatchObject(patch);
		expect(write(after)).toStrictEqual({
			property: "date_opened",
			value: term(formField(CLOSED_FIELD)),
		});
		replayBatch(editor, peer);
		expect(toPersistableDoc(editor.step("undo"))).toEqual(
			toPersistableDoc(before),
		);
		replayBatch(editor, peer);
		expect(toPersistableDoc(editor.step("redo"))).toEqual(
			toPersistableDoc(after),
		);
		replayBatch(editor, peer);
	},
);

it.each([
	{ answerType: "untyped", restoredColumn: "text" },
	{ answerType: "untyped", restoredColumn: "date" },
	{ answerType: "text", restoredColumn: "date" },
] as const)(
	"undo and redo replay a Hidden Value's $answerType starting answer when its old column is now $restoredColumn",
	({ answerType, restoredColumn }) => {
		const historical = hiddenOpeningLookup(answerType);
		const base = tables("text");
		expectAdmittedDoc(historical, base);
		const editor = trackedOpeningDay(historical, base);
		const { store, check, commit, step } = editor;
		const peer = trackedOpeningDay(historical, base);

		const edit = check([
			{
				kind: "updateField",
				uuid: CLOSED_FIELD,
				targetKind: "hidden",
				patch: { default_value: lookup(valueColumnId) },
			},
		]);
		commit(edit);
		const switched = store.getState().doc;
		// A Text starting answer casts even a Date column to text.
		expect(write(switched)).toStrictEqual({
			property: "date_opened",
			value: term(formField(CLOSED_FIELD)),
			...(answerType === "text" && { reservedName: "lookup" }),
		});
		expect(extractLookupReferenceTargets(switched).columnTargets).toEqual([
			{ tableId, columnId: valueColumnId },
		]);
		replayBatch(editor, peer);

		const current = restoredColumn === "date" ? tables("date", "2") : base;
		const restored =
			answerType === "text" || restoredColumn === "text"
				? toPersistableDoc(historical)
				: withoutOpeningMark(historical);
		expect(toPersistableDoc(step("undo", current))).toEqual(restored);
		replayBatch(editor, peer, current);
		expect(toPersistableDoc(step("redo", current))).toEqual(
			toPersistableDoc(switched),
		);
		replayBatch(editor, peer, current);
	},
);

it.each([
	{ type: "Date", answer: today(), marked: false },
	{ type: "Text", answer: term(literal("later")), marked: true },
])(
	"undo restores a removed case change after a peer replaces its hidden lookup with $type",
	({ answer, marked }) => {
		const historical = hiddenOpeningLookup("untyped");
		const editor = trackedOpeningDay(historical);
		expectAdmittedDoc(historical, editor.lookupContext);
		const peer = trackedOpeningDay(historical);
		editor.commit(editor.check([removeOpeningChange]));
		expect(write(editor.store.getState().doc)).toBeUndefined();
		replayBatch(editor, peer);

		const edit = peer.check([
			{
				kind: "updateField",
				uuid: CLOSED_FIELD,
				targetKind: "hidden",
				patch: { default_value: answer },
			},
		]);
		peer.commit(edit);
		replayBatch(peer, editor);

		const undone = editor.step("undo");
		expect(undone.fields[CLOSED_FIELD]).toMatchObject({
			default_value: answer,
		});
		expect(extractLookupReferenceTargets(undone).tableIds).toEqual([]);
		expect(write(undone)).toStrictEqual({
			property: "date_opened",
			value: term(formField(CLOSED_FIELD)),
			...(marked && { reservedName: true }),
		});
		replayBatch(editor, peer);
	},
);

it("undo drops the mark after another tab changes the unused text column to Date", () => {
	const historical = historicalLookup(labelColumnId);
	const { store, check, commit, step } = trackedOpeningDay(historical);
	const edit = check([updateOpeningDay({ value: today() })]);
	commit(edit);
	expect(write(store.getState().doc)).toEqual({
		property: "date_opened",
		value: today(),
	});
	expect(extractLookupReferenceTargets(store.getState().doc).tableIds).toEqual(
		[],
	);

	const retyped = tables("date", "2");
	const undone = step("undo", retyped);
	expect(toPersistableDoc(undone)).toEqual(withoutOpeningMark(historical));
	expect(toPersistableDoc(step("redo", retyped))).toEqual(
		toPersistableDoc(edit.nextDoc),
	);
	expect(toPersistableDoc(step("undo", retyped))).toEqual(
		toPersistableDoc(undone),
	);
});

it.each([1, 2] as const)(
	"undo respects a peer's Time to Date conversion in a formula with %i distinct answers",
	(count) => {
		const {
			store,
			opening,
			check,
			commit,
			applyPeer,
			convert,
			step,
			lookupContext,
		} = conditionalOpeningDay("time", count);
		const edit = check([updateOpeningDay({ value: today() })]);
		commit(edit);
		store.getState().takeCommandBatches();
		expect(write(store.getState().doc)).toEqual({
			property: "date_opened",
			value: today(),
		});
		const peer = convert("date");
		applyPeer(peer);
		const beforeUndo = store.getState().doc;
		const undone = step("undo");
		expect(undone.fields).toEqual(peer.nextDoc.fields);
		expect(write(undone)).toEqual({
			property: "date_opened",
			value: opening.value,
		});
		// Autosave checks the queued batch again against the latest app.
		// The new mark decision must survive that check unchanged.
		const queued = store.getState().takeCommandBatches();
		expect(queued).toHaveLength(1);
		const saved = mutationCommitVerdict(
			beforeUndo,
			JSON.parse(JSON.stringify(queued[0])),
			lookupContext,
		);
		if (!saved.ok) throw new Error(JSON.stringify(saved.findings));
		expect(saved.mutations).toEqual(queued[0]);
		expect(toPersistableDoc(saved.nextDoc)).toEqual(toPersistableDoc(undone));
		expect(toPersistableDoc(step("redo"))).toEqual(
			toPersistableDoc(peer.nextDoc),
		);
		expect(toPersistableDoc(step("undo"))).toEqual(toPersistableDoc(undone));
	},
);

it.each(["date", "text"] as const)(
	"undo restores the original Date column unmarked and redo restores the %s column",
	(dataType) => {
		const historical = historicalLookup(valueColumnId);
		const { store, check, commit, step } = trackedOpeningDay(
			historical,
			tables(dataType),
		);
		const edit = check([updateOpeningDay({ value: lookup(labelColumnId) })]);
		commit(edit);
		const switched = {
			property: "date_opened",
			value: lookup(labelColumnId),
			...(dataType === "text" && { reservedName: true }),
		};
		expect(write(store.getState().doc)).toStrictEqual(switched);
		const restored = withoutOpeningMark(historical);
		expect(toPersistableDoc(step("undo"))).toEqual(restored);
		expect(write(step("redo"))).toStrictEqual(switched);
		expect(toPersistableDoc(step("undo"))).toEqual(restored);
	},
);

it("redo drops the Text mark if the unused column became a Date after undo", () => {
	const historical = historicalLookup(valueColumnId);
	const { store, check, commit, step } = trackedOpeningDay(historical);
	const value = lookup(labelColumnId);
	commit(check([updateOpeningDay({ value })]));
	expect(write(store.getState().doc)).toStrictEqual({
		property: "date_opened",
		value,
		reservedName: true,
	});
	const undone = step("undo");
	expect(extractLookupReferenceTargets(undone).columnTargets).toEqual([
		{ tableId, columnId: valueColumnId },
	]);
	const retyped = tables("date", "2");
	expect(write(step("redo", retyped))).toStrictEqual({
		property: "date_opened",
		value,
	});
	expect(toPersistableDoc(step("undo", retyped))).toEqual(
		withoutOpeningMark(historical),
	);
});

it("undo restores a held Text column with its mark when it still supplies text", () => {
	const historical = historicalLookup(labelColumnId);
	const { store, check, commit, step } = trackedOpeningDay(historical);
	const edit = check([updateOpeningDay({ value: lookup(valueColumnId) })]);
	commit(edit);
	expect(write(store.getState().doc)).toStrictEqual({
		property: "date_opened",
		value: lookup(valueColumnId),
	});
	expect(toPersistableDoc(step("undo"))).toEqual(toPersistableDoc(historical));
	expect(toPersistableDoc(step("redo"))).toEqual(
		toPersistableDoc(edit.nextDoc),
	);
});

it("a condition edit and an unrelated peer edit leave a historical Date mark alone", () => {
	const historical = historicalLookup(valueColumnId);
	const { store, check, commit, applyPeer, step } =
		trackedOpeningDay(historical);
	const condition = isBlank(formField(CLOSED_FIELD));
	const edit = check([updateOpeningDay({ condition })]);
	commit(edit);
	const conditional = { ...write(historical), condition };
	expect(write(store.getState().doc)).toStrictEqual(conditional);
	const peer = check([{ kind: "setAppName", name: "Updated visits" }]);
	applyPeer(peer);
	expect(write(store.getState().doc)).toStrictEqual(conditional);
	expect(toPersistableDoc(step("undo"))).toEqual({
		...toPersistableDoc(historical),
		appName: "Updated visits",
	});
	expect(toPersistableDoc(step("redo"))).toEqual(
		toPersistableDoc(peer.nextDoc),
	);
});

it("keeps another edit when placement recovery joins Undo and Redo of a held opening day", () => {
	const historical = calculatedOpeningLookup("lookup");
	const editor = trackedOpeningDay(historical);
	expectAdmittedDoc(historical, editor.lookupContext);
	const peer = trackedOpeningDay(historical);
	editor.commit(editor.check([removeOpeningChange]));
	replayBatch(editor, peer);
	const saved = peer.store.getState().doc;
	expect(write(editor.step("undo"))?.reservedName).toBe("lookup");
	expect(write(editor.step("redo"))).toBeUndefined();
	editor.commit(editor.check([{ kind: "setAppName", name: "Updated visits" }]));
	const batches = editor.store.getState().takeCommandBatches();
	expect(batches).toHaveLength(3);
	// Undo restores the marked write and Redo removes it again before
	// the combined batch reaches its final document.
	const plan = planConflictReplay(saved, batches, NO_RECORDED_HOLDS);
	const result = mutationCommitVerdict(saved, plan.batch, editor.lookupContext);
	if (!result.ok) throw new Error(JSON.stringify(result.findings));
	const expected = { ...toPersistableDoc(saved), appName: "Updated visits" };
	expect(toPersistableDoc(result.nextDoc)).toEqual(expected);
	expect(result.mutations).toEqual(plan.batch);
	peer.applyPeer(result);
	expect(toPersistableDoc(peer.store.getState().doc)).toEqual(expected);
});

it("keeps another edit when placement recovery joins a lookup edit and its undo", () => {
	const { store, check, commit, step, lookupContext } = conditionalOpeningDay(
		"date",
		2,
	);
	const initial = store.getState().doc;
	const edit = check([updateOpeningDay({ value: today() })]);
	commit(edit);
	expect(toPersistableDoc(step("undo"))).toEqual(withoutOpeningMark(initial));
	const batches = store.getState().takeCommandBatches();
	expect(batches).toHaveLength(2);
	const plan = planConflictReplay(
		initial,
		[[{ kind: "setAppName", name: "Updated visits" }], ...batches],
		NO_RECORDED_HOLDS,
	);
	const restored = mutationCommitVerdict(initial, plan.batch, lookupContext);
	if (!restored.ok) throw new Error(JSON.stringify(restored.findings));
	expect(toPersistableDoc(restored.nextDoc)).toEqual({
		...withoutOpeningMark(initial),
		appName: "Updated visits",
	});
	expect(restored.mutations).toEqual(plan.batch);
});

it("keeps the condition when placement recovery also restores the lookup unmarked", () => {
	const { store, check, commit, step, lookupContext } = conditionalOpeningDay(
		"date",
		1,
	);
	const initial = store.getState().doc;
	const edit = check([updateOpeningDay({ value: today() })]);
	commit(edit);
	const saved = store.getState().doc;
	store.getState().takeCommandBatches();
	step("undo");
	const condition = isBlank(formField(CLOSED_FIELD));
	const plan = planConflictReplay(
		saved,
		[
			[updateOpeningDay({ condition })],
			...store.getState().takeCommandBatches(),
		],
		NO_RECORDED_HOLDS,
	);
	const restored = mutationCommitVerdict(saved, plan.batch, lookupContext);
	if (!restored.ok) throw new Error(JSON.stringify(restored.findings));
	expect(write(restored.nextDoc)).toStrictEqual({
		...write(withoutOpeningMark(initial)),
		condition,
	});
	expect(restored.mutations).toEqual(plan.batch);
});

it.each([
	{ type: "Date", column: valueColumnId, marked: false },
	{ type: "Text", column: labelColumnId, marked: true },
])(
	"adding or undoing removal of a case change settles its $type lookup",
	({ column, marked }) => {
		const historical = historicalLookup(column);
		const { store, check, commit, step } = trackedOpeningDay(historical);
		const operation = historical.forms[FORM].caseOperations?.find(
			({ uuid }) => uuid === HELD,
		);
		if (!operation) throw new Error("Missing the held change.");
		const remove = check([removeOpeningChange]);
		commit(remove);
		expect(write(store.getState().doc)).toBeUndefined();
		const add = check([
			{
				kind: "updateForm",
				uuid: FORM,
				patch: {},
				caseOperationChange: {
					operation: "add",
					value: caseOperationSchema.parse(operation),
				},
			},
		]);
		const expected = marked
			? toPersistableDoc(historical)
			: withoutOpeningMark(historical);
		expect(toPersistableDoc(add.nextDoc)).toEqual(expected);
		expect(toPersistableDoc(step("undo"))).toEqual(expected);
		expect(toPersistableDoc(step("redo"))).toEqual(
			toPersistableDoc(remove.nextDoc),
		);
		expect(toPersistableDoc(step("undo"))).toEqual(expected);
	},
);
