import { describe, expect, it } from "vitest";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { takeHistoryStep } from "@/lib/doc/__tests__/takeHistoryStep";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { proseText } from "@/lib/domain/prose";
import {
	createBuilderLocationSource,
	hasSelectedField,
	locationKind,
	selectedFieldUuid,
	selectedFormUuid,
	selectedModuleUuid,
	selectedProjectDataTableId,
} from "../builderLocation";
import type { Location } from "../types";

function fixture() {
	const store = createBlueprintDocStore();
	store.getState().load(
		buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Intake",
							type: "survey",
							fields: [
								f({ kind: "text", id: "one" }),
								f({ kind: "text", id: "two" }),
							],
						},
					],
				},
			],
		}),
	);
	const moduleUuid = store.getState().doc.moduleOrder[0];
	const [formUuid] = store.getState().doc.formOrder[moduleUuid];
	const [first, second] = store.getState().doc.fieldOrder[formUuid];
	let segments: string[] = [first];
	const listeners = new Set<() => void>();
	const source = createBuilderLocationSource({
		getSegments: () => segments,
		subscribe: (callback) => {
			listeners.add(callback);
			return () => {
				listeners.delete(callback);
			};
		},
	});
	return {
		store,
		source,
		moduleUuid,
		formUuid,
		first,
		second,
		listeners,
		navigate: (next: string[]) => {
			segments = next;
			for (const fn of listeners) fn();
		},
	};
}

describe("Builder location source", () => {
	it("shares stable semantic snapshots across readers and ignores scalar edits", () => {
		const h = fixture();
		const initial = h.source.getSnapshot(h.store);
		const observations: Location[] = [];
		const unsubscribe = h.source.subscribe(h.store, () =>
			observations.push(h.source.getSnapshot(h.store)),
		);
		try {
			expect(initial).toEqual({
				kind: "form",
				moduleUuid: h.moduleUuid,
				formUuid: h.formUuid,
				selectedUuid: h.first,
			});
			expect(h.source.getSnapshot(h.store)).toBe(initial);
			expect(
				h.store.getState().applyMany([
					{
						kind: "updateField",
						uuid: h.first,
						targetKind: "text",
						patch: { label: proseText("Renamed") },
					},
				]),
			).toEqual([undefined]);
			expect(observations).toEqual([]);
			expect(h.source.getSnapshot(h.store)).toBe(initial);
			h.navigate([h.second]);
			const next = h.source.getSnapshot(h.store);
			expect(observations).toEqual([next]);
			expect(next).toEqual({ ...initial, selectedUuid: h.second });
			// These are the primitive values React observes; only the field changes.
			for (const projection of [
				selectedModuleUuid,
				selectedFormUuid,
				hasSelectedField,
				locationKind,
				selectedProjectDataTableId,
			]) {
				expect(projection(next)).toBe(projection(initial));
			}
			expect(selectedFieldUuid(next)).toBe(h.second);
		} finally {
			unsubscribe();
		}
		expect(h.listeners.size).toBe(0);
	});

	it("re-resolves the unchanged field URL after a real move, removal and undo", () => {
		const h = fixture();
		h.store.getState().startTracking();
		const observations: Location[] = [];
		const unsubscribe = h.source.subscribe(h.store, () =>
			observations.push(h.source.getSnapshot(h.store)),
		);
		try {
			const initial = h.source.getSnapshot(h.store);
			expect(
				h.store.getState().applyMany([
					{
						kind: "moveField",
						uuid: h.first,
						toParentUuid: h.formUuid,
						after: h.second,
					},
				]),
			).toEqual([undefined]);
			// The moved field is still where the URL finds it: the location is
			// re-resolved against the new document and comes out the same, so
			// it is the same snapshot and no reader is told of a change.
			expect(h.source.getSnapshot(h.store)).toEqual({
				kind: "form",
				moduleUuid: h.moduleUuid,
				formUuid: h.formUuid,
				selectedUuid: h.first,
			});
			expect(h.source.getSnapshot(h.store)).toBe(initial);
			expect(observations).toEqual([]);
			expect(
				h.store.getState().applyMany([{ kind: "removeField", uuid: h.first }]),
			).toEqual([undefined]);
			expect(observations.at(-1)).toEqual({ kind: "home" });
			takeHistoryStep(h.store, "undo");
			expect(observations.at(-1)).toEqual({
				kind: "form",
				moduleUuid: h.moduleUuid,
				formUuid: h.formUuid,
				selectedUuid: h.first,
			});
		} finally {
			unsubscribe();
		}
		const before = observations.length;
		h.navigate([]);
		takeHistoryStep(h.store, "undo");
		expect(observations).toHaveLength(before);
	});

	it("keeps distinct documents isolated and resolves malformed and module paths", () => {
		const h = fixture();
		const empty = createBlueprintDocStore();
		expect(h.source.getSnapshot(empty)).toEqual({ kind: "home" });
		expect(h.source.getSnapshot(h.store).kind).toBe("form");
		h.navigate([h.moduleUuid]);
		expect(h.source.getSnapshot(h.store)).toEqual({
			kind: "module",
			moduleUuid: h.moduleUuid,
		});
		expect(h.source.getSnapshot(empty)).toEqual({ kind: "home" });
		h.navigate(["missing"]);
		expect(h.source.getSnapshot(h.store)).toEqual({ kind: "home" });
		h.navigate([]);
		expect(h.source.getSnapshot(h.store)).toEqual({ kind: "home" });
	});

	it("follows an edit that changes which forms a menu lists from another, though no order changes", () => {
		// A second menu lists the first menu's forms, and the URL opens the
		// intake form through it.
		const store = createBlueprintDocStore();
		const built = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Intake",
							type: "survey",
							fields: [f({ kind: "text", id: "one" })],
						},
					],
				},
				{ name: "Visits again", forms: [] },
			],
		});
		const [source, route] = built.moduleOrder;
		const [formUuid] = built.formOrder[source];
		store.getState().load(
			editDoc(built, (doc) => {
				doc.modules[route].formsFromMenu = { menuUuid: source };
			}),
		);
		const locations = createBuilderLocationSource({
			getSegments: () => [route, "forms", formUuid],
			subscribe: () => () => {},
		});
		const observations: Location[] = [];
		const unsubscribe = locations.subscribe(store, () =>
			observations.push(locations.getSnapshot(store)),
		);
		try {
			expect(locations.getSnapshot(store)).toEqual({
				kind: "form",
				moduleUuid: route,
				formUuid,
			});
			const orders = store.getState().doc.formOrder;
			// The second menu stops listing the intake form: only that menu's
			// list of forms changes.
			store.getState().applyMany([
				{
					kind: "updateModule",
					uuid: route,
					patch: {},
					listedForm: { sourceUuid: source, formUuid, included: false },
				},
			]);
			expect(
				store.getState().doc.modules[route].formsFromMenu?.excludedFormUuids,
			).toEqual([formUuid]);
			expect(store.getState().doc.formOrder).toBe(orders);
			const opened: Location = { kind: "module", moduleUuid: route };
			expect(locations.getSnapshot(store)).toEqual(opened);
			expect(observations).toEqual([opened]);
		} finally {
			unsubscribe();
		}
	});
});
