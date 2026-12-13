import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	availableLookupContext,
	DESTINATIONS_LOOKUP,
} from "@/lib/__tests__/lookupFixtures";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	heldClosed,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { planConflictReplay } from "@/lib/doc/identityMoves";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import { NO_RECORDED_HOLDS } from "@/lib/doc/placementHolds";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc } from "@/lib/domain";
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
const write = (doc: BlueprintDoc) =>
	doc.forms[FORM]?.caseOperations?.find(({ uuid }) => uuid === HELD)
		?.writes?.[0];

const replaceWithToday = (): Mutation => ({
	kind: "updateForm",
	uuid: FORM,
	patch: {},
	caseOperationPatch: {
		operation: "update-write",
		uuid: HELD,
		key: { property: "date_opened" },
		patch: { value: today() },
	},
});

function trackedOpeningDay(historical: BlueprintDoc) {
	const store = createBlueprintDocStore();
	store.getState().load(toPersistableDoc(historical));
	store.getState().startTracking();
	const lookupContext = tables("text");
	const check = (mutations: Mutation[]) => {
		const result = mutationCommitVerdict(
			store.getState(),
			mutations,
			lookupContext,
		);
		if (!result.ok) throw new Error(JSON.stringify(result.findings));
		return result;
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
	return { store, check, step, lookupContext };
}

// The lookup chooses an answer, but the question kinds determine whether
// that answer is a day. An older app could hold a mark in either case.
function conditionalOpeningDay(
	kind: "date" | "time" | "hidden" | "datetime" | "starting day",
	count: 1 | 2,
) {
	const historical = structuredClone(heldClosed());
	if (kind === "datetime") historical.appSettings.runsOnlyOn = "android";
	const questions = [CLOSED_FIELD];
	if (count === 2) {
		const second = testUuid("opening-day-visit-b");
		questions.push(second);
		historical.fieldOrder[FORM].push(second);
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
		isBlank(lookup(labelColumnId)),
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

it.each([1, 2] as const)(
	"undo restores a historical mark after a Date to Time conversion with %i distinct answers",
	(count) => {
		const { store, opening, convert, step, lookupContext } =
			conditionalOpeningDay("date", count);
		const original = toPersistableDoc(store.getState());
		const edit = convert("time");
		store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
		expect(write(store.getState())).toEqual(opening);
		expect(toPersistableDoc(step("undo"))).toEqual(original);
		expect(toPersistableDoc(step("redo"))).toEqual(
			toPersistableDoc(edit.nextDoc),
		);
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
	"undo restores a historical mark after $change",
	({ kind, mutation, expected }) => {
		const { store, check, step, lookupContext } = conditionalOpeningDay(
			kind,
			1,
		);
		const before = store.getState();
		const edit = check([mutation]);
		expect(edit.mutations).toHaveLength(1);
		expect(edit.nextDoc.fields[CLOSED_FIELD]).toMatchObject(expected);
		expect(edit.nextDoc.forms).toEqual(before.forms);
		store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
		expect(toPersistableDoc(step("undo"))).toEqual(toPersistableDoc(before));
		expect(toPersistableDoc(step("redo"))).toEqual(
			toPersistableDoc(edit.nextDoc),
		);
	},
);

it("undo drops the mark after another tab changes the unused text column to Date", () => {
	const historical = structuredClone(heldClosed());
	const opening = write(historical);
	if (!opening) throw new Error("Missing the held write.");
	opening.property = "date_opened";
	opening.value = lookup(labelColumnId);
	const { store, check, step, lookupContext } = trackedOpeningDay(historical);
	const edit = check([replaceWithToday()]);
	store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
	expect(write(store.getState())).toEqual({
		property: "date_opened",
		value: today(),
	});
	expect(extractLookupReferenceTargets(store.getState()).tableIds).toEqual([]);

	const retyped = tables("date", "2");
	const undone = step("undo", retyped);
	expect(write(undone)).toEqual({
		property: "date_opened",
		value: opening.value,
	});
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
		const { store, opening, check, convert, step, lookupContext } =
			conditionalOpeningDay("time", count);
		const edit = check([replaceWithToday()]);
		store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
		store.getState().takeCommandBatches();
		expect(write(store.getState())).toEqual({
			property: "date_opened",
			value: today(),
		});
		const peer = convert("date");
		store.getState().beginRemoteApply();
		try {
			store.getState().applyMany(peer.mutations);
		} finally {
			store.getState().endRemoteApply();
		}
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
	"undo restores a historical opening day after switching to a %s column",
	(dataType) => {
		const lookupContext = tables(dataType);
		const historical = structuredClone(heldClosed());
		const opening = write(historical);
		if (!opening) throw new Error("Missing the held write.");
		opening.property = "date_opened";
		opening.value = lookup(valueColumnId);
		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(historical));
		store.getState().startTracking();
		const edit = mutationCommitVerdict(
			store.getState(),
			[
				{
					kind: "updateForm",
					uuid: FORM,
					patch: {},
					caseOperationPatch: {
						operation: "update-write",
						uuid: HELD,
						key: { property: "date_opened" },
						patch: { value: lookup(labelColumnId) },
					},
				},
			],
			lookupContext,
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
		expect(write(store.getState())).toEqual({
			property: "date_opened",
			value: lookup(labelColumnId),
			...(dataType === "text" && { reservedName: true }),
		});
		const inverse = store.getState().undoBatch();
		if (!inverse) throw new Error("Missing the opening day inverse.");
		for (const action of ["undo", "redo", "undo"] as const) {
			expect(
				runHistoryStep(store.getState(), action, {
					canEdit: true,
					lookupCommitState: { kind: "ready", lookupContext },
				}),
			).toMatchObject({ kind: "applied" });
			expect(toPersistableDoc(store.getState())).toEqual(
				toPersistableDoc(action === "undo" ? historical : edit.nextDoc),
			);
			if (action === "undo")
				expect(
					mutationCommitVerdict(store.getState(), inverse, lookupContext).ok,
				).toBe(false);
		}
	},
);

it("keeps another edit when placement recovery joins a lookup edit and its undo", () => {
	const { store, check, step, lookupContext } = conditionalOpeningDay(
		"date",
		2,
	);
	const initial = store.getState();
	const edit = check([replaceWithToday()]);
	store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
	step("undo");
	const batches = store.getState().takeCommandBatches();
	expect(batches).toHaveLength(2);
	const plan = planConflictReplay(
		initial,
		[[{ kind: "setAppName", name: "Updated visits" }], ...batches],
		NO_RECORDED_HOLDS,
	);
	const restored = mutationCommitVerdict(initial, plan.batch, lookupContext);
	if (!restored.ok) throw new Error(JSON.stringify(restored.findings));
	expect(restored.nextDoc.appName).toBe("Updated visits");
	expect(write(restored.nextDoc)).toEqual(write(initial));
});

it("retains the historical lookup after a condition patch in the same placement retry", () => {
	const { store, check, step, lookupContext } = conditionalOpeningDay(
		"date",
		1,
	);
	const initial = store.getState();
	const edit = check([replaceWithToday()]);
	store.getState().commitDoc(edit.nextDoc, edit.mutations, lookupContext);
	const saved = store.getState();
	saved.takeCommandBatches();
	step("undo");
	const plan = planConflictReplay(
		saved,
		[
			[
				{
					kind: "updateForm",
					uuid: FORM,
					patch: {},
					caseOperationPatch: {
						operation: "update-write",
						uuid: HELD,
						key: { property: "date_opened" },
						patch: { condition: null },
					},
				},
			],
			...store.getState().takeCommandBatches(),
		],
		NO_RECORDED_HOLDS,
	);
	const restored = mutationCommitVerdict(saved, plan.batch, lookupContext);
	if (!restored.ok) throw new Error(JSON.stringify(restored.findings));
	expect(write(restored.nextDoc)).toEqual(write(initial));
	expect(restored.mutations).toEqual(plan.batch);
});

it("restores a removed case change with its old mark only on undo", () => {
	const lookupContext = tables("text");
	const historical = structuredClone(heldClosed());
	const operation = historical.forms[FORM].caseOperations?.find(
		({ uuid }) => uuid === HELD,
	);
	if (!operation) throw new Error("Missing the held change.");
	operation.writes = [
		{
			property: "date_opened",
			value: lookup(valueColumnId),
			reservedName: true,
		},
	];
	const store = createBlueprintDocStore();
	store.getState().load(toPersistableDoc(historical));
	store.getState().startTracking();
	const remove = mutationCommitVerdict(
		store.getState(),
		[
			{
				kind: "updateForm",
				uuid: FORM,
				patch: {},
				caseOperationChange: { operation: "remove", uuid: HELD },
			},
		],
		lookupContext,
	);
	if (!remove.ok) throw new Error(JSON.stringify(remove.findings));
	store.getState().commitDoc(remove.nextDoc, remove.mutations, lookupContext);
	const add = mutationCommitVerdict(
		store.getState(),
		[
			{
				kind: "updateForm",
				uuid: FORM,
				patch: {},
				caseOperationChange: { operation: "add", value: operation },
			},
		],
		lookupContext,
	);
	if (!add.ok) throw new Error(JSON.stringify(add.findings));
	expect(write(add.nextDoc)).toEqual({
		property: "date_opened",
		value: lookup(valueColumnId),
	});
	expect(
		runHistoryStep(store.getState(), "undo", {
			canEdit: true,
			lookupCommitState: { kind: "ready", lookupContext },
		}),
	).toMatchObject({ kind: "applied" });
	expect(write(store.getState())).toEqual(write(historical));
});
