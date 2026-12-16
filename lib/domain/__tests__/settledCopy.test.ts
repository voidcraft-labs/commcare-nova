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
	documentValue,
	isDeeplySettled,
	settledCopyOf,
	withHeldDraftReads,
} from "../settled";

interface Sample {
	appName: string;
	forms: Record<string, { label: string; fields: string[] }>;
	refIndex?: object;
}

const sample = (): Sample => ({
	appName: "Visits",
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
		open.appName = "Home visits";
		expect(copy.forms.first.fields).toEqual(["weight"]);
		expect(copy.appName).toBe("Visits");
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
			appName: "Visits",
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

	it("keeps the reference index and leaves out what is no key of a document", () => {
		const held = new Map([["k", 1]]);
		const store = {
			...sample(),
			refIndex: { out: {} },
			apply: () => undefined,
			held,
			canUndo: true,
			commandQueueRevision: 3,
		};
		const copy = settledCopyOf(store);
		expect(Object.keys(copy).sort()).toEqual(["appName", "forms", "refIndex"]);
		expect(copy.refIndex).toEqual({ out: {} });
		expect(isDeeplySettled(copy)).toBe(true);
		held.set("later", 2);
	});

	it("gives every holder of the same settled parts one value, the first asked for", () => {
		const settled = freeze(sample(), true);
		expect(settledCopyOf(settled)).toBe(settled);
		const frozenHolder = Object.freeze({ ...settled, held: new Map() });
		const openHolder = { ...settled, apply: () => undefined, canUndo: true };
		expect(settledCopyOf(frozenHolder)).toBe(settled);
		expect(settledCopyOf(openHolder)).toBe(settled);
		expect(settledCopyOf({ ...settled })).toBe(settled);
		expect(settledCopyOf({ ...openHolder, canUndo: false })).toBe(settled);
	});

	it("answers a settled document met after a holder of its parts with the holder's value", () => {
		const parts = freeze(sample(), true);
		const value = settledCopyOf({ ...parts, apply: () => undefined });
		expect(isDeeplySettled(value)).toBe(true);
		const settled = Object.freeze({ ...parts });
		expect(settledCopyOf(settled)).toBe(value);
		expect(documentValue(settled)).toBe(value);
	});

	it("gives the holders of parts no settled document holds one value between them", () => {
		const settled = freeze(sample(), true);
		const renamed = () => ({ ...settled, appName: "Follow-ups" });
		const value = settledCopyOf(renamed());
		expect(value).not.toBe(settled);
		expect(value.appName).toBe("Follow-ups");
		expect(value.forms).toBe(settled.forms);
		expect(isDeeplySettled(value)).toBe(true);
		expect(settledCopyOf(renamed())).toBe(value);
		expect(settledCopyOf({ ...renamed(), held: new Set() })).toBe(value);
	});

	it("follows an open holder to the value it stands at after a write", () => {
		const settled = freeze(sample(), true);
		expect(settledCopyOf(settled)).toBe(settled);
		const holder: Sample = { ...settled };
		expect(settledCopyOf(holder)).toBe(settled);
		holder.appName = "Follow-ups";
		const later = settledCopyOf(holder);
		expect(later.appName).toBe("Follow-ups");
		holder.appName = settled.appName;
		expect(settledCopyOf(holder)).toBe(settled);
		expect(later.appName).toBe("Follow-ups");
	});

	it("tells documents that hold different keys apart, and reads a key held as undefined as not held", () => {
		const settled = freeze(sample(), true);
		expect(settledCopyOf(settled)).toBe(settled);
		const indexed = settledCopyOf({ ...settled, refIndex: { out: {} } });
		expect(indexed).not.toBe(settled);
		expect(Object.keys(indexed)).toContain("refIndex");
		expect(settledCopyOf({ ...settled, refIndex: undefined })).toBe(settled);
	});

	it("keeps a document with a part still open as the value it is asked by, and copies it afresh", () => {
		const open = sample();
		expect(documentValue(open)).toBe(open);
		expect(settledCopyOf(open)).not.toBe(settledCopyOf(open));
		const settled = freeze(sample(), true);
		expect(documentValue(settled)).toBe(settled);
		expect(documentValue({ ...settled, held: new Map() })).toBe(settled);
		const partly = { ...settled, forms: { ...settled.forms } };
		expect(documentValue(partly)).toBe(partly);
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
			expect(documentValue(doc)).toBe(doc);
			withHeldDraftReads(doc, () => {
				expect(documentValue(doc)).toBe(settledCopyOf(doc));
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
			draft.appName = "Home visits";
			expect(settledCopyOf(doc).appName).toBe("Home visits");
		});
	});
});
