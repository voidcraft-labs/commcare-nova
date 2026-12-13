import { expect, it } from "vitest";
import {
	availableLookupContext,
	DESTINATIONS_LOOKUP,
} from "@/lib/__tests__/lookupFixtures";
import {
	FORM,
	HELD,
	heldClosed,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { BlueprintDoc } from "@/lib/domain";
import { matchAll, tableLookup } from "@/lib/domain/expression/builders";
import { runHistoryStep } from "../historyStep";

const { tableId, valueColumnId, labelColumnId, definition } =
	DESTINATIONS_LOOKUP;
const lookup = (column: typeof valueColumnId) =>
	tableLookup(tableId, column, matchAll());
const tables = (other: "date" | "text") =>
	availableLookupContext([
		{
			...definition,
			columns: definition.columns.map((column) => ({
				...column,
				dataType: column.id === valueColumnId ? "date" : other,
			})),
		},
	]);
const write = (doc: BlueprintDoc) =>
	doc.forms[FORM]?.caseOperations?.find(({ uuid }) => uuid === HELD)
		?.writes?.[0];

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
		store.getState().commitDoc(edit.nextDoc, edit.mutations);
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
	store.getState().commitDoc(remove.nextDoc, remove.mutations);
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
