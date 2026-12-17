/**
 * `settledHolderOf`, which `settledCopyOf` is for a whole document: the
 * document a whole-app derivation reads when it is handed one that can still
 * be written. The copy must be settled all the way
 * down, or nothing is remembered for it; it must be the document as it
 * stands, or a commit verdict is about another document; and it must freeze
 * nothing its holder can still write, or the next write to the open document
 * throws.
 */
import { freeze, produce } from "immer";
import { describe, expect, it } from "vitest";
import { documentValue, isDeeplySettled, settledHolderOf } from "../settled";

interface Sample {
	appName: string;
	forms: Record<string, { label: string; fields: string[] }>;
	publishedQuestions?: string[];
}

const sample = (): Sample => ({
	appName: "Visits",
	forms: {
		first: { label: "First visit", fields: ["weight"] },
		second: { label: "Second visit", fields: ["height"] },
	},
});

describe("settledHolderOf", () => {
	it("answers a settled document with the document itself", () => {
		const settled = freeze(sample(), true);
		expect(settledHolderOf(settled)).toBe(settled);
	});

	it("copies an open document, settled, and leaves the document writable", () => {
		const open = sample();
		const copy = settledHolderOf(open);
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
		const copy = settledHolderOf(doc);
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
			before = settledHolderOf(draft as Sample);
			draft.forms.first.label = "Intake";
			after = settledHolderOf(draft as Sample);
			draft.forms.first.label = "Registration";
		});
		expect(before).toEqual(base);
		expect(before).toBe(settledHolderOf(base));
		expect(after?.forms.first.label).toBe("Intake");
		expect(after?.forms.second).toBe(base.forms.second);
		expect(isDeeplySettled(after)).toBe(true);
		expect(next.forms.first.label).toBe("Registration");
	});

	it("stands a draft no write has reached at the value of the document it was drawn from", () => {
		const base = freeze(sample(), true);
		const holder = { ...base };
		let unwritten: Sample | undefined;
		let read: Sample | undefined;
		produce(holder, (draft) => {
			unwritten = settledHolderOf(draft as Sample);
			expect(draft.forms.first.label).toBe("First visit");
			read = settledHolderOf(draft as Sample);
		});
		expect(unwritten).toBe(documentValue(holder));
		expect(read).toBe(unwritten);
		expect(settledHolderOf(base)).toBe(unwritten);
	});

	it("keeps every key of a document and leaves out what is no key of one", () => {
		const held = new Map([["k", 1]]);
		const store = {
			...sample(),
			publishedQuestions: ["weight"],
			apply: () => undefined,
			held,
			canUndo: true,
			commandQueueRevision: 3,
		};
		const copy = settledHolderOf(store);
		expect(Object.keys(copy).sort()).toEqual([
			"appName",
			"forms",
			"publishedQuestions",
		]);
		expect(copy.publishedQuestions).toEqual(["weight"]);
		expect(isDeeplySettled(copy)).toBe(true);
		held.set("later", 2);
	});

	it("gives every holder of the same settled parts one value, the first asked for", () => {
		const settled = freeze(sample(), true);
		expect(settledHolderOf(settled)).toBe(settled);
		const frozenHolder = Object.freeze({ ...settled, held: new Map() });
		const openHolder = { ...settled, apply: () => undefined, canUndo: true };
		expect(settledHolderOf(frozenHolder)).toBe(settled);
		expect(settledHolderOf(openHolder)).toBe(settled);
		expect(settledHolderOf({ ...settled })).toBe(settled);
		expect(settledHolderOf({ ...openHolder, canUndo: false })).toBe(settled);
	});

	it("answers a settled document met after a holder of its parts with the holder's value", () => {
		const parts = freeze(sample(), true);
		const value = settledHolderOf({ ...parts, apply: () => undefined });
		expect(isDeeplySettled(value)).toBe(true);
		const settled = Object.freeze({ ...parts });
		expect(settledHolderOf(settled)).toBe(value);
		expect(documentValue(settled)).toBe(value);
	});

	it("gives the holders of parts no settled document holds one value between them", () => {
		const settled = freeze(sample(), true);
		const renamed = () => ({ ...settled, appName: "Follow-ups" });
		const value = settledHolderOf(renamed());
		expect(value).not.toBe(settled);
		expect(value.appName).toBe("Follow-ups");
		expect(value.forms).toBe(settled.forms);
		expect(isDeeplySettled(value)).toBe(true);
		expect(settledHolderOf(renamed())).toBe(value);
		expect(settledHolderOf({ ...renamed(), held: new Set() })).toBe(value);
	});

	it("follows an open holder to the value it stands at after a write", () => {
		const settled = freeze(sample(), true);
		expect(settledHolderOf(settled)).toBe(settled);
		const holder: Sample = { ...settled };
		expect(settledHolderOf(holder)).toBe(settled);
		holder.appName = "Follow-ups";
		const later = settledHolderOf(holder);
		expect(later.appName).toBe("Follow-ups");
		holder.appName = settled.appName;
		expect(settledHolderOf(holder)).toBe(settled);
		expect(later.appName).toBe("Follow-ups");
	});

	it("tells documents that hold different keys apart, and reads a key held as undefined as not held", () => {
		const settled = freeze(sample(), true);
		expect(settledHolderOf(settled)).toBe(settled);
		const published = settledHolderOf({
			...settled,
			publishedQuestions: ["weight"],
		});
		expect(published).not.toBe(settled);
		expect(Object.keys(published)).toContain("publishedQuestions");
		expect(settledHolderOf({ ...settled, publishedQuestions: undefined })).toBe(
			settled,
		);
	});

	it("reads an open document as the copy last made of it until a write reaches it, however deep", () => {
		const open = sample();
		const first = settledHolderOf(open);
		expect(settledHolderOf(open)).toBe(first);
		open.forms.second.fields.push("temperature");
		const second = settledHolderOf(open);
		expect(second).not.toBe(first);
		expect(first.forms.second.fields).toEqual(["height"]);
		expect(second.forms.second.fields).toEqual(["height", "temperature"]);
		open.forms.third = { label: "Third visit", fields: [] };
		expect(Object.keys(settledHolderOf(open).forms)).toHaveLength(3);
		delete open.forms.third;
		open.appName = "Home visits";
		const renamed = settledHolderOf(open);
		expect(renamed.appName).toBe("Home visits");
		expect(Object.keys(renamed.forms)).toHaveLength(2);
		expect(settledHolderOf(open)).toBe(renamed);
	});

	it("keeps a document with a part still open as the value it is asked by", () => {
		const open = sample();
		expect(documentValue(open)).toBe(open);
		const settled = freeze(sample(), true);
		expect(documentValue(settled)).toBe(settled);
		expect(documentValue({ ...settled, held: new Map() })).toBe(settled);
		const partly = { ...settled, forms: { ...settled.forms } };
		expect(documentValue(partly)).toBe(partly);
	});

	it("copies a draft as it stands at each question, and keeps the draft as its own value", () => {
		const base = freeze(sample(), true);
		produce(base, (draft) => {
			const doc = draft as Sample;
			draft.forms.first.label = "Intake";
			const first = settledHolderOf(doc);
			expect(isDeeplySettled(first)).toBe(true);
			expect(settledHolderOf(doc)).not.toBe(first);
			draft.forms.first.label = "Registration";
			expect(first.forms.first.label).toBe("Intake");
			expect(settledHolderOf(doc).forms.first.label).toBe("Registration");
			expect(documentValue(doc)).toBe(doc);
		});
	});
});
