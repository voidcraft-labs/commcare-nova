import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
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

function hiddenOpeningLookup(answerType: "untyped" | "text") {
	const historical = historicalOpening(term(formField(CLOSED_FIELD)), "lookup");
	historical.fields[CLOSED_FIELD] = {
		uuid: CLOSED_FIELD,
		kind: "hidden",
		id: "visit_day",
		answerType,
		default_value: lookup(labelColumnId),
	};
	return historical;
}

function unmarkedHiddenLookup() {
	const historical = historicalOpening(term(formField(CLOSED_FIELD)), false);
	historical.fields[CLOSED_FIELD] = {
		uuid: CLOSED_FIELD,
		kind: "hidden",
		id: "visit_day",
		calculate: lookup(labelColumnId),
	};
	return historical;
}

it.each(["date", "text"] as const)(
	"checks a %s lookup captured after moving its starting answer ahead of the opening day",
	(type) => {
		const doc = unmarkedHiddenLookup();
		const source = testUuid("visit-reference-day");
		doc.fields[CLOSED_FIELD] = {
			uuid: CLOSED_FIELD,
			kind: "hidden",
			id: "visit_day",
			answerType: "untyped",
			default_value: term(formField(source)),
		};
		doc.fields[source] = {
			uuid: source,
			kind: "hidden",
			id: "starting_value",
			answerType: "untyped",
			default_value: lookup(type === "date" ? valueColumnId : labelColumnId),
		};
		doc.fieldOrder[FORM].push(source);
		doc.fieldParent[source] = FORM;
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
		const result = mutationCommitVerdict(store.getState(), mutations, current);
		if (!result.ok) throw new Error(JSON.stringify(result.findings));
		return result;
	};
	const commit = (edit: ReturnType<typeof check>) => {
		store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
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
		return store.getState();
	};
	return { store, check, commit, applyPeer, step, lookupContext };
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
	const expected = toPersistableDoc(editor.store.getState());
	expect(toPersistableDoc(saved.nextDoc)).toEqual(expected);
	peer.applyPeer(saved);
	expect(toPersistableDoc(peer.store.getState())).toEqual(expected);
}

// The lookup chooses an answer, but the question kinds determine whether
// that answer is a day. An older app could hold a mark in either case.
function conditionalOpeningDay(
	kind: "date" | "time" | "hidden" | "datetime" | "starting day",
	count: 1 | 2,
	condition: "direct" | "hidden" = "direct",
) {
	const historical = structuredClone(heldClosed());
	if (kind === "datetime") historical.appSettings.runsOnlyOn = "android";
	let chooseFirst = isBlank(lookup(labelColumnId));
	if (condition === "hidden") {
		const uuid = testUuid("opening-day-table-note");
		historical.fields[uuid] = {
			uuid,
			kind: "hidden",
			id: "table_note",
			calculate: lookup(labelColumnId),
		};
		historical.fieldOrder[FORM].push(uuid);
		historical.fieldParent[uuid] = FORM;
		chooseFirst = isBlank(formField(uuid));
	}
	const questions = [CLOSED_FIELD];
	if (count === 2) {
		const second = testUuid("opening-day-visit-b");
		questions.push(second);
		historical.fieldOrder[FORM].push(second);
		historical.fieldParent[second] = FORM;
	}
	for (const [index, uuid] of questions.entries()) {
		const id = index === 0 ? "visit_a" : "visit_b";
		historical.fields[uuid] =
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
	const opening = write(historical);
	if (!opening) throw new Error("Missing the held write.");
	opening.property = "date_opened";
	opening.value = ifExpr(
		chooseFirst,
		term(formField(questions[0])),
		term(formField(questions[count - 1])),
	);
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
	const before = editor.store.getState();
	expectAdmittedDoc(before, editor.lookupContext);
	expect(write(before)?.reservedName).toBe(true);
	const peer = trackedOpeningDay(before);
	editor.commit(editor.convert("date"));
	expect(write(editor.store.getState())).toStrictEqual({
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
		const unmarked = withoutOpeningMark(store.getState());
		const edit = convert("time");
		commit(edit);
		expect(write(store.getState())).toEqual(opening);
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
		const before = store.getState();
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
	{ change: "changing its calculation to Date", remove: false, retyped: false },
	{ change: "removing the case change", remove: true, retyped: false },
	{ change: "a peer retyping the unused column", remove: false, retyped: true },
])(
	"undo restores an older unmarked Hidden Value after $change",
	({ remove, retyped }) => {
		const historical = unmarkedHiddenLookup();
		const editor = trackedOpeningDay(historical);
		const { store, step, lookupContext } = editor;
		expectAdmittedDoc(historical, lookupContext);
		const peer = trackedOpeningDay(historical);
		const commands = createBlueprintMutations(store, {
			canEdit: true,
			authoringLanguage: null,
			lookupCommitState: { kind: "ready", lookupContext },
		}).inline;
		const calculate = (column: typeof valueColumnId) =>
			commands.updateField(CLOSED_FIELD, "hidden", {
				calculate: lookup(column),
			});
		if (remove) {
			expect(commands.commitMany([removeOpeningChange]).ok).toBe(true);
			expect(write(store.getState())).toBeUndefined();
		} else {
			expect(calculate(valueColumnId).ok).toBe(true);
			expect(write(store.getState())).toStrictEqual(write(historical));
			// An ordinary edit back to Text still has to supply a date.
			expect(calculate(labelColumnId).ok).toBe(false);
		}
		const edited = toPersistableDoc(store.getState());
		replayBatch(editor, peer);

		const current = retyped ? tables("date", "2") : lookupContext;
		const expected = structuredClone(toPersistableDoc(historical));
		const restored = write(expected);
		if (!restored) throw new Error("Missing the old opening day.");
		if (!retyped) restored.reservedName = "lookup";
		expect(toPersistableDoc(step("undo", current))).toEqual(expected);
		replayBatch(editor, peer, current);
		expect(toPersistableDoc(step("redo", current))).toEqual(edited);
		replayBatch(editor, peer, current);
		// The unused column can become Text again. The preceding clear
		// belonged only to the Undo that saw a Date.
		const latest = retyped ? tables("text", "3") : current;
		restored.reservedName = "lookup";
		expect(toPersistableDoc(step("undo", latest))).toEqual(expected);
		replayBatch(editor, peer, latest);
	},
);

it("refuses both local and queued Undo when a peer changes the answer captured for the opening day", () => {
	const historical = unmarkedHiddenLookup();
	const stage = testUuid("opening-day-stage");
	const relay = testUuid("opening-day-relay");
	historical.fields[stage] = {
		uuid: stage,
		kind: "hidden",
		id: "stage",
		default_value: lookup(labelColumnId),
		calculate: term(literal(7)),
	};
	historical.fields[relay] = {
		uuid: relay,
		kind: "hidden",
		id: "relay",
		default_value: term(literal(7)),
		calculate: term(formField(stage)),
	};
	historical.fields[CLOSED_FIELD] = {
		uuid: CLOSED_FIELD,
		kind: "hidden",
		id: "captured",
		answerType: "untyped",
		default_value: term(formField(relay)),
	};
	historical.fieldOrder[FORM].splice(
		historical.fieldOrder[FORM].indexOf(CLOSED_FIELD),
		1,
		stage,
		CLOSED_FIELD,
		relay,
	);
	historical.fieldParent[stage] = FORM;
	historical.fieldParent[relay] = FORM;
	const context = tables("text");
	expectAdmittedDoc(historical, context);
	const types = lookupTypeIndex(context);
	const captured = (doc: BlueprintDoc) =>
		openingDayAnswerFacts(doc, types)
			.submittedOutputs?.get(CLOSED_FIELD)
			?.filter(({ blank }) => !blank)
			.map(({ type }) => type);
	// Stage first triggers the relay with Text. The copy captures that
	// answer before the relay's own starting value replaces it with 7.
	expect(captured(historical)).toContain("text");
	const editor = trackedOpeningDay(historical, context);
	const peer = trackedOpeningDay(historical, context);
	editor.commit(editor.check([removeOpeningChange]));
	replayBatch(editor, peer);

	// The same edit in a second timeline has already queued its Undo
	// when the other member's move reaches the server.
	const early = trackedOpeningDay(historical, context);
	early.commit(early.check([removeOpeningChange]));
	early.store.getState().takeCommandBatches();
	const undone = early.step("undo");
	expect(write(undone)?.reservedName).toBe("lookup");
	const queued = undone.takeCommandBatches();
	expect(queued).toHaveLength(1);
	const wire = JSON.parse(JSON.stringify(queued[0]));
	expect(peer.check(wire).mutations).toEqual(queued[0]);

	peer.commit(
		peer.check([
			{ kind: "moveField", uuid: relay, toParentUuid: FORM, after: stage },
		]),
	);
	replayBatch(peer, editor);
	const moved = peer.store.getState();
	expect(moved.fields).toEqual(historical.fields);
	expect(captured(moved)).toContain("int");
	expect(captured(moved)).not.toContain("text");
	const state = editor.store.getState();
	expect(
		runHistoryStep(state, "undo", {
			canEdit: true,
			lookupCommitState: { kind: "ready", lookupContext: context },
		}),
	).toMatchObject({ kind: "refused" });
	expect(editor.store.getState()).toBe(state);
	expect(state.takeCommandBatches()).toEqual([]);
	expect(mutationCommitVerdict(moved, wire, context)).toMatchObject({
		ok: false,
		findings: [{ code: "MUTATION_TARGET_INVALID" }],
	});
});

it.each([
	"initial edit",
	"gated Undo and Redo",
	"direct Undo and Redo",
] as const)(
	"undo cannot lend an old unmarked opening day to a peer's new Text calculation after %s",
	(stage) => {
		const historical = unmarkedHiddenLookup();
		const editor = trackedOpeningDay(historical);
		const peer = trackedOpeningDay(historical);
		editor.commit(editor.check([removeOpeningChange]));
		replayBatch(editor, peer);
		if (stage !== "initial edit") {
			for (const action of ["undo", "redo"] as const) {
				if (stage === "direct Undo and Redo") editor.store.getState()[action]();
				else editor.step(action);
				const saved = write(editor.store.getState());
				if (action === "undo") expect(saved?.reservedName).toBe("lookup");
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
		// The store no longer offers the conditional grant, even to a
		// caller reading its raw commands before the gate checks them.
		const inverse = state.undoBatch();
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
		const switched = store.getState();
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
		expect(write(editor.store.getState())).toBeUndefined();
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
	expect(write(store.getState())).toEqual({
		property: "date_opened",
		value: today(),
	});
	expect(extractLookupReferenceTargets(store.getState()).tableIds).toEqual([]);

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
		expect(write(store.getState())).toEqual({
			property: "date_opened",
			value: today(),
		});
		const peer = convert("date");
		applyPeer(peer);
		const beforeUndo = store.getState();
		const undone = step("undo");
		expect(undone.fields).toEqual(peer.nextDoc.fields);
		expect(write(undone)).toEqual({
			property: "date_opened",
			value: opening.value,
		});
		// Autosave checks the queued batch again against the latest app.
		// The new mark decision must survive that check unchanged.
		const queued = undone.takeCommandBatches();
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
		expect(write(store.getState())).toStrictEqual(switched);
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
	expect(write(store.getState())).toStrictEqual({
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
	expect(write(store.getState())).toStrictEqual({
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
	expect(write(store.getState())).toStrictEqual(conditional);
	const peer = check([{ kind: "setAppName", name: "Updated visits" }]);
	applyPeer(peer);
	expect(write(store.getState())).toStrictEqual(conditional);
	expect(toPersistableDoc(step("undo"))).toEqual({
		...toPersistableDoc(historical),
		appName: "Updated visits",
	});
	expect(toPersistableDoc(step("redo"))).toEqual(
		toPersistableDoc(peer.nextDoc),
	);
});

it("keeps another edit when placement recovery joins Undo and Redo of an older unmarked opening day", () => {
	const historical = unmarkedHiddenLookup();
	const editor = trackedOpeningDay(historical);
	const peer = trackedOpeningDay(historical);
	editor.commit(editor.check([removeOpeningChange]));
	replayBatch(editor, peer);
	const saved = peer.store.getState();
	expect(write(editor.step("undo"))?.reservedName).toBe("lookup");
	expect(write(editor.step("redo"))).toBeUndefined();
	editor.commit(editor.check([{ kind: "setAppName", name: "Updated visits" }]));
	const batches = editor.store.getState().takeCommandBatches();
	expect(batches).toHaveLength(3);
	// The grant belongs to the restored write. Redo removes that write
	// again before the combined batch reaches its final document.
	const plan = planConflictReplay(saved, batches, NO_RECORDED_HOLDS);
	const result = mutationCommitVerdict(saved, plan.batch, editor.lookupContext);
	if (!result.ok) throw new Error(JSON.stringify(result.findings));
	const expected = { ...toPersistableDoc(saved), appName: "Updated visits" };
	expect(toPersistableDoc(result.nextDoc)).toEqual(expected);
	expect(result.mutations).toEqual(plan.batch);
	peer.applyPeer(result);
	expect(toPersistableDoc(peer.store.getState())).toEqual(expected);
});

it("keeps another edit when placement recovery joins a lookup edit and its undo", () => {
	const { store, check, commit, step, lookupContext } = conditionalOpeningDay(
		"date",
		2,
	);
	const initial = store.getState();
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
	const initial = store.getState();
	const edit = check([updateOpeningDay({ value: today() })]);
	commit(edit);
	const saved = store.getState();
	saved.takeCommandBatches();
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
		expect(write(store.getState())).toBeUndefined();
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
