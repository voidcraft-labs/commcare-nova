/**
 * `settledCopyOf`, the one door that gives a document the settled type. The
 * copy must be settled all the way down, or no answer is kept for it; it must
 * be the document as it stands, or a commit verdict is about another
 * document; and it must freeze nothing a caller can still write, or that
 * caller's next write throws.
 *
 * It reads a draft with Immer's `current`, so the first block pins what
 * `current` does: the module's comment relies on each of these.
 *
 * `settledEditOf` is the door that edits a settled document: its result is
 * settled wherever it runs, at the outermost level or while another recipe
 * is on the stack, and the outer recipe goes on writing its draft after it.
 */
import { createDraft, current, produce } from "immer";
import { describe, expect, it } from "vitest";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc, BlueprintDocShape } from "../blueprint";
import { isDeeplySettled, settledCopyOf, settledEditOf } from "../settled";
import type { Uuid } from "../uuid";

function visits(): BlueprintDoc {
	return buildDoc({
		appName: "Visits",
		modules: [
			{
				name: "Registration",
				forms: [
					{
						name: "Register",
						type: "survey",
						fields: [{ kind: "text", id: "patient", label: "Patient" }],
					},
				],
			},
			{
				name: "Follow-up",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [{ kind: "text", id: "weight", label: "Weight" }],
					},
				],
			},
		],
	});
}

/** The two modules' uuids, in order. */
function modulesOf(doc: BlueprintDocShape): [Uuid, Uuid] {
	const [first, second] = doc.moduleOrder;
	if (first === undefined || second === undefined)
		throw new Error("The fixture holds two modules.");
	return [first, second];
}

describe("Immer's current, as settledCopyOf reads a draft", () => {
	it("returns the base object itself for a draft nothing has written", () => {
		const base = visits();
		produce(base, (draft) => {
			expect(current(draft)).toBe(base);
			expect(current(draft.modules)).toBe(base.modules);
		});
	});

	it("shares every subtree the batch did not write, and copies the rest unfrozen", () => {
		const base = visits();
		const [first, second] = modulesOf(base);
		produce(base, (draft) => {
			draft.modules[first].name = "Intake";
			const read = current(draft);
			expect(read).not.toBe(base);
			expect(read.modules).not.toBe(base.modules);
			expect(read.modules[first]).not.toBe(base.modules[first]);
			expect(Object.isFrozen(read.modules[first])).toBe(false);
			expect(read.modules[second]).toBe(base.modules[second]);
			expect(read.forms).toBe(base.forms);
			expect(read.fields).toBe(base.fields);
		});
	});

	it("copies an open object a recipe assigned into the draft, and hands back a frozen one as it is", () => {
		const base = visits();
		const [first, second] = modulesOf(base);
		const owned = { ...base.modules[first], name: "Owned by the caller" };
		const frozen = Object.freeze({ ...base.modules[second] });
		produce(base, (draft) => {
			draft.modules[first] = owned;
			draft.modules[second] = frozen;
			const read = current(draft);
			expect(read.modules[first]).not.toBe(owned);
			expect(read.modules[first]).toEqual(owned);
			expect(read.modules[second]).toBe(frozen);
		});
	});
});

describe("settledCopyOf", () => {
	it("answers a document settled all the way down with the document itself", () => {
		const doc = visits();
		expect(settledCopyOf(doc)).toBe(doc);
	});

	it("reads a draft nothing has written as the document it was drawn from", () => {
		const base = visits();
		let read: BlueprintDoc | undefined;
		produce(base, (draft) => {
			read = settledCopyOf(draft);
		});
		expect(read).toBe(base);
	});

	it("reads a written draft as it stands, settled, sharing what the batch did not write", () => {
		const base = visits();
		const [first, second] = modulesOf(base);
		let written: BlueprintDoc | undefined;
		const next = produce(base, (draft) => {
			draft.modules[first].name = "Intake";
			written = settledCopyOf(draft);
			draft.modules[first].name = "Registration desk";
		});
		if (written === undefined) throw new Error("The recipe ran.");
		expect(isDeeplySettled(written)).toBe(true);
		expect(written.modules[first].name).toBe("Intake");
		expect(written.modules[second]).toBe(base.modules[second]);
		expect(written.forms).toBe(base.forms);
		expect(next.modules[first].name).toBe("Registration desk");
	});

	it("freezes nothing a recipe assigned into the draft from outside it", () => {
		const base = visits();
		const [first] = modulesOf(base);
		const owned = { ...base.modules[first], name: "Owned by the caller" };
		produce(base, (draft) => {
			draft.modules[first] = owned;
			const written = settledCopyOf(draft);
			expect(isDeeplySettled(written)).toBe(true);
			expect(written.modules[first]).toEqual(owned);
			// Immer's own produce freezes what the recipe assigned once the
			// recipe ends; while it runs, the caller's object is the caller's.
			expect(Object.isFrozen(owned)).toBe(false);
			owned.name = "Renamed while the recipe runs";
			expect(written.modules[first].name).toBe("Owned by the caller");
		});
	});

	it("copies a frozen object a recipe assigned into the draft around an open one, and leaves the open one writable", () => {
		const base = visits();
		const [first] = modulesOf(base);
		const openOrder = [...base.formOrder[first]];
		const formOrder = Object.freeze({ ...base.formOrder, [first]: openOrder });
		produce(base, (draft) => {
			draft.formOrder = formOrder;
			const written = settledCopyOf(draft);
			expect(isDeeplySettled(written)).toBe(true);
			expect(written.formOrder).toEqual(formOrder);
			expect(Object.isFrozen(openOrder)).toBe(false);
		});
	});

	it("freezes nothing of an open document a draft was drawn from", () => {
		const original = visits();
		// Immer freezes a draft's base when the draft is finished, so each
		// claim is read while its draft is still open.
		const base: BlueprintDocShape = structuredClone(original);
		const untouched = createDraft(base);
		const asItWas = settledCopyOf(untouched);
		expect(isDeeplySettled(asItWas)).toBe(true);
		expect(asItWas).toEqual(original);
		expect(Object.isFrozen(base)).toBe(false);
		expect(Object.isFrozen(base.modules)).toBe(false);

		const written = createDraft(base);
		written.appName = "Renamed";
		const renamed = settledCopyOf(written);
		expect(renamed.appName).toBe("Renamed");
		expect(isDeeplySettled(renamed)).toBe(true);
		expect(Object.isFrozen(base.modules)).toBe(false);
		expect(Object.isFrozen(Object.values(base.fields)[0])).toBe(false);
	});

	it("copies an open document that is no draft, sharing its settled parts and freezing none of its own", () => {
		const settled = visits();
		const [first, second] = modulesOf(settled);
		const modules = { ...settled.modules };
		const open: BlueprintDocShape = { ...settled, modules };
		const copy = settledCopyOf(open);
		expect(copy).not.toBe(open);
		expect(isDeeplySettled(copy)).toBe(true);
		expect(copy.modules).not.toBe(modules);
		expect(copy.modules[second]).toBe(settled.modules[second]);
		expect(copy.forms).toBe(settled.forms);
		expect(Object.isFrozen(open)).toBe(false);
		expect(Object.isFrozen(modules)).toBe(false);
		modules[first] = { ...settled.modules[first], name: "Intake" };
		expect(copy.modules[first].name).toBe("Registration");
	});

	it("makes a fresh copy at each call of an open document", () => {
		const settled = visits();
		const open: BlueprintDocShape = { ...settled, appName: "Home visits" };
		const first = settledCopyOf(open);
		const second = settledCopyOf(open);
		expect(second).not.toBe(first);
		expect(second).toEqual(first);
		expect(first.appName).toBe("Home visits");
	});

	it("keeps every key of a document and leaves out what its holder keeps beside it", () => {
		const settled = visits();
		const holder = {
			...settled,
			publishedQuestions: [] as Uuid[],
			canUndo: true,
			held: new Map([["k", 1]]),
		};
		const copy = settledCopyOf(holder);
		expect(Object.keys(copy)).not.toContain("canUndo");
		expect(Object.keys(copy)).not.toContain("held");
		expect(copy.publishedQuestions).toEqual([]);
		expect(isDeeplySettled(copy)).toBe(true);
	});

	it("copies a part frozen at its top around an open one, and leaves the open one writable", () => {
		const settled = visits();
		const [first] = modulesOf(settled);
		const openOrder = [...settled.formOrder[first]];
		const formOrder = Object.freeze({
			...settled.formOrder,
			[first]: openOrder,
		});
		const copy = settledCopyOf({ ...settled, formOrder });
		expect(isDeeplySettled(copy)).toBe(true);
		expect(copy.formOrder).not.toBe(formOrder);
		expect(copy.formOrder).toEqual(formOrder);
		expect(Object.isFrozen(openOrder)).toBe(false);
	});
});

describe("settledEditOf", () => {
	it("is needed because Immer leaves what a produce inside another recipe writes open", () => {
		const doc = visits();
		produce(visits(), () => {
			const inner = produce(doc, (draft) => {
				draft.appName = "Inner";
			});
			expect(isDeeplySettled(inner)).toBe(false);
		});
	});

	it("hands back a settled edit at the outermost level", () => {
		const doc = visits();
		const [first, second] = modulesOf(doc);
		const next = settledEditOf(doc, (draft) => {
			draft.modules[first].name = "Intake";
		});
		expect(isDeeplySettled(next)).toBe(true);
		expect(next.modules[first].name).toBe("Intake");
		expect(next.modules[second]).toBe(doc.modules[second]);
		expect(doc.modules[first].name).toBe("Registration");
	});

	it("hands back a settled edit inside a recipe over another document, and the outer recipe goes on writing", () => {
		const doc = visits();
		const other = visits();
		let inner: BlueprintDoc | undefined;
		const outer = produce(other, (draft) => {
			draft.appName = "Outer before";
			inner = settledEditOf(doc, (edit) => {
				edit.appName = "Inner";
			});
			draft.appName = "Outer after";
		});
		if (inner === undefined) throw new Error("The recipe ran.");
		expect(isDeeplySettled(inner)).toBe(true);
		expect(inner.appName).toBe("Inner");
		expect(inner.forms).toBe(doc.forms);
		expect(outer.appName).toBe("Outer after");
		expect(isDeeplySettled(outer)).toBe(true);
	});

	it("hands back a settled edit inside a recipe over the same document's draft, and the outer recipe goes on writing", () => {
		const doc = visits();
		const [first] = modulesOf(doc);
		let inner: BlueprintDoc | undefined;
		const outer = produce(doc, (draft) => {
			draft.modules[first].name = "Outer before";
			inner = settledEditOf(doc, (edit) => {
				edit.appName = "Inner";
			});
			draft.modules[first].name = "Outer after";
		});
		if (inner === undefined) throw new Error("The recipe ran.");
		expect(isDeeplySettled(inner)).toBe(true);
		expect(inner.appName).toBe("Inner");
		expect(inner.modules).toBe(doc.modules);
		expect(outer.appName).toBe(doc.appName);
		expect(outer.modules[first].name).toBe("Outer after");
		expect(isDeeplySettled(outer)).toBe(true);
	});

	it("reads a part of the outer draft the inner recipe assigns as it stands, and never freezes it", () => {
		const doc = visits();
		const [first, second] = modulesOf(doc);
		let inner: BlueprintDoc | undefined;
		const outer = produce(doc, (draft) => {
			draft.modules[first].name = "Outer before";
			inner = settledEditOf(doc, (edit) => {
				edit.modules = draft.modules;
			});
			draft.modules[first].name = "Outer after";
			draft.modules[second].name = "Written after";
		});
		if (inner === undefined) throw new Error("The recipe ran.");
		expect(isDeeplySettled(inner)).toBe(true);
		expect(inner.modules[first].name).toBe("Outer before");
		expect(inner.modules[second]).toBe(doc.modules[second]);
		expect(outer.modules[first].name).toBe("Outer after");
		expect(outer.modules[second].name).toBe("Written after");
		expect(isDeeplySettled(outer)).toBe(true);
	});

	it("hands back the document itself where the recipe changes nothing, at the outermost level and inside a recipe", () => {
		const doc = visits();
		expect(settledEditOf(doc, () => {})).toBe(doc);
		let inner: BlueprintDoc | undefined;
		produce(visits(), (draft) => {
			inner = settledEditOf(doc, () => {});
			draft.appName = "Outer";
		});
		expect(inner).toBe(doc);
	});
});
