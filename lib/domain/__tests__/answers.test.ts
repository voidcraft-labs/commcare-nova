/**
 * The one table of answers (`lib/domain/answers.ts`). Each test makes its own
 * constructors, so what one derivation keeps is its own, and counts each
 * derivation it hands the table: a kept answer is one the derivation is not
 * asked for again.
 *
 * The failures these guard against: an answer derived again for a subject
 * that cannot change (the cost the table exists to remove), an answer kept
 * for a subject that can still change and read stale after a write, a kept
 * answer a caller can write under every other asker, a derivation that asks
 * for itself looping or keeping what it derived from a stand-in, and a
 * failed derivation leaving a mark that wedges the next ask.
 */
import { freeze, produce } from "immer";
import { describe, expect, expectTypeOf, it } from "vitest";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import {
	answerOver,
	carryAnswer,
	documentAnswer,
	documentAnswerBy,
	documentWorkspace,
	type Frozen,
	ownedSnapshot,
	partAnswer,
	partAnswerBy,
	partsAnswer,
} from "../answers";
import type { BlueprintDoc, BlueprintDocShape } from "../blueprint";

function clinic(): BlueprintDoc {
	return buildDoc({
		appName: "Clinic",
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Register",
						type: "survey",
						fields: [{ kind: "text", id: "patient", label: "Patient" }],
					},
				],
			},
		],
	});
}

function moduleNames(doc: BlueprintDocShape): string[] {
	return doc.moduleOrder.map((uuid) => doc.modules[uuid].name);
}

/** The one module's uuid. */
function onlyModule(doc: BlueprintDocShape): string {
	const [uuid] = doc.moduleOrder;
	if (uuid === undefined) throw new Error("The fixture holds no module.");
	return uuid;
}

describe("an answer is kept once per subject and key", () => {
	it("derives a document's answer once and hands every asker the same value", () => {
		let derived = 0;
		const names = documentAnswer("module names", (doc) => {
			derived++;
			return moduleNames(doc);
		});
		const doc = clinic();
		const first = names(doc);
		expect(names(doc)).toBe(first);
		expect(first).toEqual(["Visits"]);
		expect(derived).toBe(1);

		const renamed = editDoc(doc, (draft) => {
			draft.modules[onlyModule(draft)].name = "Rounds";
		});
		expect(names(renamed)).toEqual(["Rounds"]);
		expect(derived).toBe(2);
	});

	it("keeps undefined as an answer", () => {
		let derived = 0;
		const nothing = documentAnswer("nothing", () => {
			derived++;
			return undefined;
		});
		const doc = clinic();
		expect(nothing(doc)).toBeUndefined();
		expect(nothing(doc)).toBeUndefined();
		expect(derived).toBe(1);
	});

	it("keeps one answer per key, a single part or a tuple", () => {
		const asked: string[] = [];
		const labelled = documentAnswerBy(
			"labelled module",
			(prefix: string, times: number) => [prefix, times],
			(doc, prefix, times) => {
				asked.push(`${prefix}${times}`);
				return `${prefix.repeat(times)}${moduleNames(doc)[0]}`;
			},
		);
		const byPrefix = documentAnswerBy(
			"prefixed module",
			(prefix: string) => prefix,
			(doc, prefix) => {
				asked.push(prefix);
				return `${prefix}${moduleNames(doc)[0]}`;
			},
		);
		const doc = clinic();
		expect(labelled(doc, "*", 2)).toBe("**Visits");
		expect(labelled(doc, "*", 2)).toBe("**Visits");
		expect(labelled(doc, "*", 1)).toBe("*Visits");
		expect(byPrefix(doc, "#")).toBe("#Visits");
		expect(byPrefix(doc, "#")).toBe("#Visits");
		expect(byPrefix(doc, "!")).toBe("!Visits");
		expect(asked).toEqual(["*2", "*1", "#", "!"]);
	});

	it("separates answers by an identity key part and keeps each", () => {
		let derived = 0;
		const named = partAnswerBy(
			"named modules",
			// The naming is a key part the caller never changes.
			(naming: { readonly prefix: string }) => [naming],
			(modules: BlueprintDocShape["modules"], naming) => {
				derived++;
				return Object.values(modules).map(
					(module) => `${naming.prefix}${module.name}`,
				);
			},
		);
		const doc = clinic();
		const one = { prefix: "a:" };
		const other = { prefix: "a:" };
		expect(named(doc.modules, one)).toEqual(["a:Visits"]);
		expect(named(doc.modules, other)).toEqual(["a:Visits"]);
		expect(derived).toBe(2);
		expect(named(doc.modules, one)).toBe(named(doc.modules, one));
		expect(derived).toBe(2);
	});
});

describe("a part answer belongs to the part", () => {
	it("carries to the next document that holds the same part", () => {
		let derived = 0;
		const count = partAnswer(
			"module count",
			(modules: BlueprintDocShape["modules"]) => {
				derived++;
				return { modules: Object.keys(modules).length };
			},
		);
		const doc = clinic();
		const first = count(doc.modules);
		const renamed = editDoc(doc, (draft) => {
			draft.appName = "Clinic two";
		});
		expect(renamed.modules).toBe(doc.modules);
		expect(count(renamed.modules)).toBe(first);
		expect(derived).toBe(1);
	});

	it("reads several parts off any holder, so a fresh view finds the answer", () => {
		let derived = 0;
		const formFields = partsAnswer(
			"fields per form",
			{ forms: true, fieldOrder: true },
			(view: Pick<BlueprintDocShape, "forms" | "fieldOrder">) => {
				derived++;
				return Object.keys(view.forms).map(
					(form) => view.fieldOrder[form]?.length ?? 0,
				);
			},
		);
		const doc = clinic();
		const first = formFields(doc);
		expect(first).toEqual([1]);
		expect(formFields({ forms: doc.forms, fieldOrder: doc.fieldOrder })).toBe(
			first,
		);
		const renamed = editDoc(doc, (draft) => {
			draft.appName = "Clinic two";
		});
		expect(formFields(renamed)).toBe(first);
		expect(derived).toBe(1);

		const open = {
			forms: doc.forms,
			fieldOrder: structuredClone(doc.fieldOrder),
		};
		formFields(open);
		formFields(open);
		expect(derived).toBe(3);
	});

	it("keeps nothing for a view of primitives alone", () => {
		let derived = 0;
		const shout = partsAnswer(
			"shouted name",
			{ appName: true },
			(view: Pick<BlueprintDocShape, "appName">) => {
				derived++;
				return view.appName.toUpperCase();
			},
		);
		const doc = clinic();
		expect(shout(doc)).toBe("CLINIC");
		expect(shout(doc)).toBe("CLINIC");
		expect(derived).toBe(2);
	});

	it("keeps one answer per primitive part named before an object part", () => {
		let derived = 0;
		const titled = partsAnswer(
			"titled menu count",
			{ appName: true, moduleOrder: true },
			(view: Pick<BlueprintDocShape, "appName" | "moduleOrder">) => {
				derived++;
				return `${view.appName}: ${view.moduleOrder.length}`;
			},
		);
		const doc = clinic();
		const { appName, moduleOrder } = doc;
		expect(titled(doc)).toBe(titled({ appName, moduleOrder }));
		expect(derived).toBe(1);
		expect(titled({ appName: "Other", moduleOrder })).toBe(
			`Other: ${moduleOrder.length}`,
		);
		expect(titled({ appName: "Other", moduleOrder })).toBe(
			`Other: ${moduleOrder.length}`,
		);
		expect(derived).toBe(2);
	});
});

describe("nothing is kept for a subject something can still write", () => {
	it("derives for a draft each time, handing it the draft itself", () => {
		let derived = 0;
		const received: unknown[] = [];
		const names = partAnswer(
			"module names of a part",
			(modules: BlueprintDocShape["modules"]) => {
				derived++;
				received.push(modules);
				return Object.values(modules).map((module) => module.name);
			},
		);
		const doc = clinic();
		produce(doc, (draft) => {
			expect(names(draft.modules)).toEqual(["Visits"]);
			draft.modules[onlyModule(draft)].name = "Rounds";
			expect(names(draft.modules)).toEqual(["Rounds"]);
			expect(received).toHaveLength(2);
			for (const modules of received) expect(modules).toBe(draft.modules);
		});
		expect(derived).toBe(2);
	});

	it("derives for an open document each time, right after a write", () => {
		let derived = 0;
		const names = documentAnswer("module names, open", (doc) => {
			derived++;
			return moduleNames(doc);
		});
		const open = structuredClone(clinic());
		const mistyped = mistypedAsSettled(open);
		expect(names(mistyped)).toEqual(["Visits"]);
		open.modules[onlyModule(open)].name = "Rounds";
		expect(names(mistyped)).toEqual(["Rounds"]);
		expect(derived).toBe(2);
	});

	it("derives for a document frozen at its root around an open part", () => {
		let derived = 0;
		const names = documentAnswer("module names, root frozen", (doc) => {
			derived++;
			return moduleNames(doc);
		});
		const open = structuredClone(clinic());
		const rootFrozen = mistypedAsSettled(Object.freeze(open));
		expect(Object.isFrozen(rootFrozen)).toBe(true);
		expect(names(rootFrozen)).toEqual(["Visits"]);
		open.modules[onlyModule(open)].name = "Rounds";
		expect(names(rootFrozen)).toEqual(["Rounds"]);
		expect(derived).toBe(2);
	});
});

describe("a kept answer cannot be written", () => {
	const shapes = documentAnswer("shapes", () => ({
		record: { count: 1 },
		list: [{ at: 0 }],
		byName: new Map([["visits", { at: 1 }]]),
		members: new Set([{ at: 2 }]),
	}));

	it("freezes a plain object and an array all the way down", () => {
		const kept = shapes(clinic());
		expect(Object.isFrozen(kept)).toBe(true);
		expect(Reflect.set(kept.record, "count", 2)).toBe(false);
		expect(kept.record.count).toBe(1);
		expect(() => Reflect.apply(Array.prototype.push, kept.list, [1])).toThrow(
			TypeError,
		);
		expect(Object.isFrozen(kept.list[0])).toBe(true);
	});

	it("freezes a Map and a Set: their writes throw and their values are frozen", () => {
		const kept = shapes(clinic());
		for (const method of ["set", "delete", "clear"])
			expect(() =>
				Reflect.apply(Reflect.get(kept.byName, method), kept.byName, [
					"visits",
					{ at: 9 },
				]),
			).toThrow("This object has been frozen and should not be mutated");
		expect(kept.byName.get("visits")).toEqual({ at: 1 });
		expect(Object.isFrozen(kept.byName.get("visits"))).toBe(true);
		for (const method of ["add", "delete", "clear"])
			expect(() =>
				Reflect.apply(Reflect.get(kept.members, method), kept.members, [
					{ at: 9 },
				]),
			).toThrow("This object has been frozen and should not be mutated");
		for (const member of kept.members)
			expect(Object.isFrozen(member)).toBe(true);
	});

	it("leaves a Map's keys, a class instance and a function as they are", () => {
		class Tally {
			count = 0;
		}
		const key = { name: "visits" };
		const step = () => 1;
		const kept = documentAnswer("unfreezable", () => ({
			byKey: new Map([[key, 1]]),
			tally: new Tally(),
			step,
		}))(clinic());
		expect(Object.isFrozen(kept)).toBe(true);
		expect(Object.isFrozen(key)).toBe(false);
		expect(Object.isFrozen(kept.tally)).toBe(false);
		kept.tally.count++;
		expect(kept.tally.count).toBe(1);
		expect(Object.isFrozen(step)).toBe(false);
	});

	it("freezes what an already frozen object holds, where Immer alone stops", () => {
		const immerAlone = Object.freeze({ inner: { count: 1 } });
		freeze(immerAlone, true);
		expect(Object.isFrozen(immerAlone.inner)).toBe(false);

		const kept = documentAnswer("frozen around open", () =>
			Object.freeze({ inner: { count: 1 } }),
		)(clinic());
		expect(Object.isFrozen(kept.inner)).toBe(true);
	});

	it("refuses a Map frozen without Immer's guard and keeps nothing", () => {
		let derived = 0;
		const unguarded = documentAnswer("unguarded map", () => {
			derived++;
			return Object.freeze(new Map([["visits", 1]]));
		});
		const doc = clinic();
		expect(() => unguarded(doc)).toThrow(
			'"unguarded map" returned a Map frozen with Object.freeze',
		);
		expect(() => unguarded(doc)).toThrow();
		expect(derived).toBe(2);
	});

	it("refuses a draft inside an answer", () => {
		const doc = clinic();
		produce(doc, (draft) => {
			const holdsDraft = documentAnswer("holds a draft", () => ({
				modules: draft.modules,
			}));
			expect(() => holdsDraft(doc)).toThrow(
				'"holds a draft" returned an Immer draft inside its answer',
			);
		});
	});

	it("types a kept Map, Set or array read-only, container by container", () => {
		const doc = clinic();
		const map = documentAnswer("typed map", () => new Map<string, number[]>());
		const set = documentAnswer("typed set", () => new Set<string>());
		const list = documentAnswer("typed list", () => [[1]]);
		expectTypeOf(map(doc)).toEqualTypeOf<
			ReadonlyMap<string, readonly number[]>
		>();
		expectTypeOf(set(doc)).toEqualTypeOf<ReadonlySet<string>>();
		expectTypeOf(list(doc)).toEqualTypeOf<readonly (readonly number[])[]>();
		expectTypeOf<Frozen<{ count: number }>>().toEqualTypeOf<{
			count: number;
		}>();
	});
});

describe("re-entry", () => {
	it("throws, naming the answer, when a derivation asks for itself", () => {
		const loops: (doc: BlueprintDoc) => Frozen<number> = documentAnswer(
			"loops",
			(doc): number => loops(doc) + 1,
		);
		const doc = clinic();
		expect(() => loops(doc)).toThrow(
			'"loops" was asked for again while it was still being worked out',
		);
		// The mark is cleared, so the next ask meets the same loop, not a
		// stale mark.
		expect(() => loops(doc)).toThrow('"loops" was asked for again');
	});

	it("hands a re-entrant ask the stand-in and keeps nothing derived under it", () => {
		const derived = { outer: 0, middle: 0, inner: 0 };
		const received: number[] = [];
		const outer: (doc: BlueprintDoc) => Frozen<number> = documentAnswer(
			"outer",
			(doc): number => {
				derived.outer++;
				return middle(doc) + 100;
			},
			{ onReentry: () => -1 },
		);
		const middle = documentAnswer("middle", (doc): number => {
			derived.middle++;
			return inner(doc) + 10;
		});
		const inner = documentAnswer("inner", (doc): number => {
			derived.inner++;
			const seen = outer(doc);
			received.push(seen);
			return seen;
		});
		const doc = clinic();
		expect(outer(doc)).toBe(109);
		expect(received).toEqual([-1]);
		expect(derived).toEqual({ outer: 1, middle: 1, inner: 1 });

		// The answer the stand-in stood for is kept.
		expect(outer(doc)).toBe(109);
		expect(derived.outer).toBe(1);

		// Neither answer derived while the stand-in stood was kept: asked
		// again, each derives over the kept answer and is kept then.
		expect(inner(doc)).toBe(109);
		expect(middle(doc)).toBe(119);
		expect(derived).toEqual({ outer: 1, middle: 2, inner: 2 });
		expect(middle(doc)).toBe(119);
		expect(inner(doc)).toBe(109);
		expect(derived).toEqual({ outer: 1, middle: 2, inner: 2 });
	});
});

describe("answerOver", () => {
	it("keeps an answer only over the very value a kept answer returned", () => {
		const plan = documentAnswer("plan", (doc) => ({
			names: moduleNames(doc),
			nested: { size: doc.moduleOrder.length },
		}));
		let derived = 0;
		const sized = answerOver(
			"plan size",
			(subject: {
				readonly names?: readonly string[];
				readonly size?: number;
			}) => {
				derived++;
				return subject.names?.length ?? subject.size ?? 0;
			},
		);
		const doc = clinic();
		expect(sized(plan(doc))).toBe(1);
		expect(sized(plan(doc))).toBe(1);
		expect(derived).toBe(1);

		const lookalike = freeze({ names: ["Visits"] }, true);
		sized(lookalike);
		sized(lookalike);
		expect(derived).toBe(3);

		sized(plan(doc).nested);
		sized(plan(doc).nested);
		expect(derived).toBe(5);

		const open = mistypedAsSettled(structuredClone(doc));
		sized(plan(open));
		sized(plan(open));
		expect(derived).toBe(7);
	});
});

describe("a derivation that throws", () => {
	it("leaves nothing kept, and the next ask derives again", () => {
		let derived = 0;
		const flaky = documentAnswer("flaky", (doc) => {
			derived++;
			if (derived === 1) throw new Error("not yet");
			return moduleNames(doc);
		});
		const doc = clinic();
		expect(() => flaky(doc)).toThrow("not yet");
		expect(flaky(doc)).toEqual(["Visits"]);
		expect(flaky(doc)).toEqual(["Visits"]);
		expect(derived).toBe(2);
	});
});

describe("documentWorkspace", () => {
	it("keeps one unfrozen workspace per document and options", () => {
		let made = 0;
		const workspace = documentWorkspace(
			"workspace",
			(metadataOnly: boolean) => metadataOnly,
			(doc, metadataOnly) => {
				made++;
				return { doc, metadataOnly, filled: new Map<string, number>() };
			},
			"fresh",
		);
		const doc = clinic();
		const first = workspace(doc, true);
		expect(workspace(doc, true)).toBe(first);
		expect(workspace(doc, false)).not.toBe(first);
		expect(made).toBe(2);
		first.filled.set("asked", 1);
		expect(workspace(doc, true).filled.get("asked")).toBe(1);
		expect(Object.isFrozen(first)).toBe(false);

		const over = answerOver("over a workspace", (subject: object) => {
			made++;
			return Object.keys(subject).length;
		});
		over(first);
		over(first);
		expect(made).toBe(4);

		const open = mistypedAsSettled(structuredClone(doc));
		expect(workspace(open, true)).not.toBe(workspace(open, true));
	});

	it("refuses an open document where its askers share what it holds", () => {
		const plan = documentWorkspace(
			"shared plan",
			(form: string) => form,
			(_doc, form) => ({ form, taken: new Set<string>() }),
			"refuse",
		);
		const doc = clinic();
		expect(plan(doc, "a")).toBe(plan(doc, "a"));
		const open = mistypedAsSettled(structuredClone(doc));
		expect(() => plan(open, "a")).toThrow(
			/"shared plan" was asked for a document that can still be written/,
		);
	});
});

describe("an open subject its derivation calls a value", () => {
	it("is worked out once for the length of the outermost derivation", () => {
		let derived = 0;
		const names = partAnswer(
			"module names, counted",
			(modules: BlueprintDocShape["modules"]) => {
				derived++;
				return Object.values(modules).map((module) => module.name);
			},
			{ heldWhileDeriving: true },
		);
		const twice = documentAnswer("module names read twice", (doc) => [
			names(doc.modules),
			names(doc.modules),
		]);
		const open = mistypedAsSettled(structuredClone(clinic()));
		const [first, second] = twice(open);
		expect(second).toBe(first);
		expect(derived).toBe(1);
		// Held for that derivation alone, and never frozen: it is the open
		// document's own to change.
		expect(Object.isFrozen(first)).toBe(false);
		open.modules[onlyModule(open)].name = "Renamed";
		expect(twice(open)[0]).toEqual(["Renamed"]);
		expect(derived).toBe(2);
		expect(names(open.modules)).toEqual(["Renamed"]);
		expect(derived).toBe(3);
	});

	it("lets go of what it held when the outermost derivation throws", () => {
		let derived = 0;
		const names = partAnswer(
			"module names before a throw",
			(modules: BlueprintDocShape["modules"]) => {
				derived++;
				return Object.keys(modules);
			},
			{ heldWhileDeriving: true },
		);
		const failing = documentAnswer("reads names, then fails", (doc) => {
			names(doc.modules);
			throw new Error("stop");
		});
		const open = mistypedAsSettled(structuredClone(clinic()));
		expect(() => failing(open)).toThrow("stop");
		names(open.modules);
		expect(derived).toBe(2);
	});
});

describe("an open subject its derivation does not call a value", () => {
	it("is worked out at each ask, inside another derivation too", () => {
		let derived = 0;
		const names = partAnswer(
			"module names of what may be written",
			(modules: BlueprintDocShape["modules"]) => {
				derived++;
				return Object.values(modules).map((module) => module.name);
			},
		);
		// A derivation that writes a copy of its own between two asks.
		const renamedInside = documentAnswer("names around a write", (doc) => {
			const copy: BlueprintDocShape = structuredClone(doc);
			const before = names(copy.modules);
			copy.modules[onlyModule(copy)].name = "Renamed";
			return [before, names(copy.modules)];
		});
		expect(renamedInside(clinic())).toEqual([["Visits"], ["Renamed"]]);
		expect(derived).toBe(2);
	});

	it("is never held for a draft, whatever its derivation says", () => {
		const names = partAnswer(
			"module names of a draft",
			(modules: BlueprintDocShape["modules"]) =>
				Object.values(modules).map((module) => module.name),
			{ heldWhileDeriving: true },
		);
		const renamedInRecipe = documentAnswer("names around a recipe", (doc) => {
			const seen: (readonly string[])[] = [];
			produce(doc, (draft) => {
				seen.push(names(draft.modules));
				draft.modules[onlyModule(doc)].name = "Renamed";
				seen.push(names(draft.modules));
			});
			return seen;
		});
		expect(renamedInRecipe(clinic())).toEqual([["Visits"], ["Renamed"]]);
	});
});

describe("carryAnswer", () => {
	it("lets one settled document's answer stand for another's", () => {
		let derived = 0;
		const names = documentAnswer("carried module names", (doc) => {
			derived++;
			return moduleNames(doc);
		});
		const doc = clinic();
		const next = editDoc(doc, (draft) => {
			draft.appName = "Clinic two";
		});
		expect(carryAnswer(names, doc, next)).toBe(true);
		expect(names(next)).toBe(names(doc));
		expect(derived).toBe(1);
		// A document that already has its answer keeps it.
		expect(carryAnswer(names, next, doc)).toBe(false);
	});

	it("carries nothing to or from a document still open", () => {
		const names = documentAnswer("uncarried module names", moduleNames);
		const doc = clinic();
		const open = mistypedAsSettled(structuredClone(doc));
		expect(carryAnswer(names, doc, open)).toBe(false);
		const next = editDoc(doc, (draft) => {
			draft.appName = "Clinic two";
		});
		expect(carryAnswer(names, open, next)).toBe(false);
		expect(names(next)).not.toBe(names(doc));
	});

	it("refuses a function the table did not make", () => {
		const doc = clinic();
		expect(() => carryAnswer(moduleNames, doc, doc)).toThrow(
			/not one documentAnswer returned/,
		);
	});
});

it("walks an owned lookup catalog once across distinct slot answers", () => {
	let visits = 0;
	class Columns extends Map<string, string> {
		override values() {
			visits++;
			return super.values();
		}
	}
	const table = new Columns([["age", "number"]]);
	const index = ownedSnapshot(
		"lookup column types",
		new Map([["people", table]]),
	);
	const afterSnapshot = visits;
	expect(afterSnapshot).toBeGreaterThan(0);
	const context = documentAnswerBy(
		"slot with catalog",
		(key: string) => key,
		(_doc: BlueprintDoc, key: string) => ({ key, index }),
	);
	const doc = clinic();
	for (const key of ["a", "b", "c"])
		expect(context(doc, key).index).toBe(index);
	expect(visits).toBe(afterSnapshot);
	expect(() => table.delete("age")).toThrow();
});
