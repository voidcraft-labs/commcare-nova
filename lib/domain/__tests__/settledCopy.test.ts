/**
 * `settledCopyOf`: the document a whole-app derivation reads when it is
 * handed one that can still be written. The copy must be settled all the way
 * down, or nothing is remembered for it; it must be the document as it
 * stands, or a commit verdict is about another document; and it must freeze
 * nothing its holder can still write, or the next write to the open document
 * throws.
 */
import { freeze, produce } from "immer";
import { describe, expect, it } from "vitest";
import {
	heldCopyOf,
	isDeeplySettled,
	settledCopyOf,
	withHeldDraftReads,
} from "../settled";

interface Sample {
	name: string;
	forms: Record<string, { label: string; fields: string[] }>;
	refIndex?: object;
}

const sample = (): Sample => ({
	name: "Visits",
	forms: {
		first: { label: "First visit", fields: ["weight"] },
		second: { label: "Second visit", fields: ["height"] },
	},
});

describe("settledCopyOf", () => {
	it("answers a settled document with the document itself", () => {
		const settled = freeze(sample(), true);
		expect(settledCopyOf(settled)).toBe(settled);
	});

	it("copies an open document, settled, and leaves the document writable", () => {
		const open = sample();
		const copy = settledCopyOf(open);
		expect(copy).not.toBe(open);
		expect(copy).toEqual(open);
		expect(isDeeplySettled(copy)).toBe(true);
		open.forms.first.fields.push("muac");
		open.name = "Home visits";
		expect(copy.forms.first.fields).toEqual(["weight"]);
		expect(copy.name).toBe("Visits");
	});

	it("shares the settled parts of a document and copies a frozen part that holds an open one", () => {
		const settledForm = freeze(
			{ label: "First visit", fields: ["weight"] },
			true,
		);
		const openFields = ["height"];
		const frozenAroundOpen = Object.freeze({
			label: "Second visit",
			fields: openFields,
		});
		const doc: Sample = {
			name: "Visits",
			forms: { first: settledForm, second: frozenAroundOpen },
		};
		const copy = settledCopyOf(doc);
		expect(copy.forms.first).toBe(settledForm);
		expect(copy.forms.second).not.toBe(frozenAroundOpen);
		expect(copy.forms.second).toEqual(frozenAroundOpen);
		expect(isDeeplySettled(copy)).toBe(true);
		expect(Object.isFrozen(openFields)).toBe(false);
	});

	it("reads a draft as the batch has left it, sharing what the batch did not write", () => {
		const base = freeze(sample(), true);
		let before: Sample | undefined;
		let after: Sample | undefined;
		const next = produce(base, (draft) => {
			before = settledCopyOf(draft as Sample);
			draft.forms.first.label = "Intake";
			after = settledCopyOf(draft as Sample);
			draft.forms.first.label = "Registration";
		});
		expect(before).toEqual(base);
		expect(after?.forms.first.label).toBe("Intake");
		expect(after?.forms.second).toBe(base.forms.second);
		expect(isDeeplySettled(after)).toBe(true);
		expect(next.forms.first.label).toBe("Registration");
	});

	it("keeps the reference index and leaves out what is no document data", () => {
		const held = new Map([["k", 1]]);
		const store = {
			...sample(),
			refIndex: { out: {} },
			apply: () => undefined,
			held,
		};
		const copy = settledCopyOf(store);
		expect(Object.keys(copy).sort()).toEqual(["forms", "name", "refIndex"]);
		expect(copy.refIndex).toEqual({ out: {} });
		expect(isDeeplySettled(copy)).toBe(true);
		held.set("later", 2);
	});

	it("gives one copy of a frozen holder whose document can no longer change", () => {
		const settled = freeze(sample(), true);
		const holder = Object.freeze({ ...settled, held: new Map() });
		expect(settledCopyOf(holder)).toBe(settledCopyOf(holder));
		const open = { ...settled, held: new Map() };
		expect(settledCopyOf(open)).not.toBe(settledCopyOf(open));
	});

	it("gives a draft one copy while its reads are held, and a new one after", () => {
		const base = freeze(sample(), true);
		produce(base, (draft) => {
			const doc = draft as Sample;
			draft.forms.first.label = "Intake";
			const held = withHeldDraftReads(doc, () => {
				const first = settledCopyOf(doc);
				expect(settledCopyOf(doc)).toBe(first);
				return first;
			});
			draft.forms.first.label = "Registration";
			expect(held.forms.first.label).toBe("Intake");
			expect(settledCopyOf(doc).forms.first.label).toBe("Registration");
			expect(heldCopyOf(doc)).toBeUndefined();
			withHeldDraftReads(doc, () => {
				expect(heldCopyOf(doc)).toBe(settledCopyOf(doc));
			});
		});
	});

	it("stops holding a draft's reads when the work throws", () => {
		const base = freeze(sample(), true);
		produce(base, (draft) => {
			const doc = draft as Sample;
			expect(() =>
				withHeldDraftReads(doc, () => {
					settledCopyOf(doc);
					throw new Error("stopped");
				}),
			).toThrow("stopped");
			draft.name = "Home visits";
			expect(settledCopyOf(doc).name).toBe("Home visits");
		});
	});
});
