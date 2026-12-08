// Preview's evaluator held to CommCare Core's answers to the function vectors
// (`lib/domain/expression/vocabulary/vectors.ts`), recorded by
// `proof/native/core/FunctionVectorRuntimeTest.java` in each zone it names
// (`proof/native/core/resources/function-vectors/<zone>.json`). Each vector
// runs over a real form instance whose repeats hold its nodes, in the
// golden's zone, synchronously and through the asynchronous evaluator.
//
// Plausible failures: a function that coerces an argument class differently
// from Core (a blank, NaN, a numeric-looking text, a date at a daylight
// saving change), that reads two nodes or an empty set where Core refuses
// them, that counts text in UTF-16 units where Core does too or not, a bracket
// that keeps a row Core drops, and a golden recorded for other vectors.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { type Field, fieldSchema, type Uuid } from "@/lib/domain";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import {
	FUNCTION_VECTORS,
	functionVectorSource,
	NODE_TEST_VECTORS,
	nodeTestVectorSource,
	vectorRepeats,
} from "@/lib/domain/expression/vocabulary/vectors";
import { proseText } from "@/lib/domain/prose";
import { DataInstance } from "../../engine/dataInstance";
import { buildFieldTree } from "../../engine/fieldTree";
import { evaluateRuntimeAsync } from "../asyncEvaluator";
import { toDouble, toNumber, xpathToString } from "../coerce";
import { evaluateRuntime } from "../evaluator";
import {
	isXPathCoreNull,
	isXPathNodeSet,
	isXPathSequence,
	type XPathRuntimeValue,
} from "../runtimeValues";
import { type EvalContext, isXPathDate } from "../types";

const GOLDEN_DIRECTORY = join(
	process.cwd(),
	"proof/native/core/resources/function-vectors",
);

interface Answer {
	readonly id: string;
	readonly kind: string;
	readonly text?: string;
	readonly days?: string;
	readonly fraction?: string;
	readonly values?: readonly string[];
	readonly error?: string;
}

interface Golden {
	readonly zone: string;
	readonly jvm: string;
	readonly locale: string;
	readonly vectors: readonly Answer[];
}

const GOLDENS: readonly Golden[] = readdirSync(GOLDEN_DIRECTORY)
	.filter((name) => name.endsWith(".json"))
	.sort()
	.map(
		(name) =>
			JSON.parse(readFileSync(join(GOLDEN_DIRECTORY, name), "utf8")) as Golden,
	);

const VECTORS = [
	...FUNCTION_VECTORS.map((vector) => ({
		id: vector.id,
		fn: vector.function as string,
		source: functionVectorSource(vector),
		repeats: vectorRepeats(vector.args),
	})),
	...NODE_TEST_VECTORS.map((vector) => ({
		id: vector.id,
		fn: "node test",
		source: nodeTestVectorSource(vector),
		repeats: new Map([["row", vector.rows]]),
	})),
];

/** A form whose repeat `name` holds one row per value, each with a text
 *  question `v` answered with the value, as Core's instance holds them. */
function contextFor(
	repeats: ReadonlyMap<string, readonly string[]>,
): EvalContext {
	const root = testUuid("function-vectors-form");
	const fields: Record<string, Field> = {};
	const order: Record<string, Uuid[]> = { [root]: [] };
	for (const name of [...repeats.keys()].sort()) {
		const repeat = testUuid(`function-vectors-${name}`);
		const value = testUuid(`function-vectors-${name}-v`);
		fields[repeat] = fieldSchema.parse({
			uuid: repeat,
			id: name,
			kind: "repeat",
			label: proseText(name),
			repeat_mode: "user_controlled",
		});
		fields[value] = fieldSchema.parse({
			uuid: value,
			id: "v",
			kind: "text",
			label: proseText("Value"),
		});
		order[root]?.push(repeat);
		order[repeat] = [value];
	}
	const data = new DataInstance();
	data.initFromFields(buildFieldTree(root, fields, order));
	for (const [name, values] of repeats) {
		data.ensureRepeat(`/data/${name}`);
		values.forEach((value, index) => {
			data.addRepeatInstance(`/data/${name}`);
			data.set(`/data/${name}[${index}]/v`, value);
		});
	}
	// Core evaluates each vector at the instance's root reference, above
	// `/data`, where no node is the context.
	return {
		mainInstance: data.asXPathInstance(),
		contextPath: "/",
		position: undefined,
		getValue: (path) => data.get(path),
	};
}

/** Preview's answer in the golden's shape. */
function answerOf(id: string, value: XPathRuntimeValue): Answer {
	if (isXPathNodeSet(value))
		return {
			id,
			kind: "nodeset",
			values: value.nodes.map((node) => xpathToString(node.value())),
		};
	if (isXPathSequence(value))
		return { id, kind: "sequence", values: value.values.map(xpathToString) };
	if (isXPathCoreNull(value)) return { id, kind: "null" };
	if (isXPathDate(value))
		return {
			id,
			kind: "date",
			text: xpathToString(value),
			days: xpathToString(toNumber(value, "device-zone")),
			fraction: openJdk17DoubleToString(toDouble(value, "device-zone")),
		};
	return {
		id,
		kind:
			typeof value === "boolean"
				? "boolean"
				: typeof value === "number"
					? "number"
					: "string",
		text: xpathToString(value),
	};
}

/** What the comparison holds: an error's class is Core's own and no
 *  JavaScript error names it, so a failure is held as a failure. */
function held(answer: Answer): Omit<Answer, "error"> {
	const { error: _error, ...rest } = answer;
	return rest;
}

const LANES: Readonly<Record<string, string>> = {
	regex: "S2: Java's Pattern semantics for regex()",
	replace: "S2: Java's Pattern semantics for replace()",
	distance: "S3: Core's geodesic distance",
	"format-date-for-calendar": "S4: format-date-for-calendar",
	"encrypt-string": "S5: encrypt-string in synchronous evaluation",
	"decrypt-string": "S5: decrypt-string in synchronous evaluation",
	sleep: "S6: sleep in synchronous evaluation",
	pow: "Decision: Core's Math.pow answers the JVM's intrinsic, not fdlibm",
	tan: "Decision: Core's Math.tan answers the JVM's intrinsic, not the host's",
};

/** Fidelity the vectors show Nova lacks, each owned by the lane that fixes
 *  it. A function named here must still differ from Core somewhere, so the
 *  fix that closes it removes its line; every other function must not. */
function heldToLanes(
	differences: readonly { fn: string; line: string }[],
	lanes: Readonly<Record<string, string>>,
): { readonly unexpected: string; readonly closed: readonly string[] } {
	const differing = new Set(differences.map(({ fn }) => fn));
	return {
		unexpected: summary(differences.filter(({ fn }) => !(fn in lanes))),
		closed: Object.keys(lanes).filter((fn) => !differing.has(fn)),
	};
}

/** The differences by function: each function's count and first few, so
 *  one report names every function that disagrees. */
function summary(differences: readonly { fn: string; line: string }[]): string {
	const byFunction = new Map<string, string[]>();
	for (const { fn, line } of differences)
		byFunction.set(fn, [...(byFunction.get(fn) ?? []), line]);
	return [...byFunction]
		.map(
			([fn, lines]) =>
				`${fn} (${lines.length}):\n${lines.slice(0, 3).join("\n")}`,
		)
		.join("\n");
}

describe("Preview's evaluator against Core's function vectors", () => {
	it("has a golden recorded for exactly the vectors", () => {
		expect(GOLDENS.length).toBeGreaterThan(0);
		for (const golden of GOLDENS)
			expect(
				golden.vectors.map((answer) => answer.id),
				`The ${golden.zone} golden was recorded for other vectors. Run FunctionVectorRuntimeTest in the proof lane and copy its core-${golden.zone}.json over the golden.`,
			).toEqual(VECTORS.map((vector) => vector.id));
	});

	it("answers every vector as Core does in each zone", async () => {
		const originalTimeZone = process.env.TZ;
		try {
			const differences: { fn: string; line: string }[] = [];
			for (const golden of GOLDENS) {
				// Node re-reads the zone on assignment.
				process.env.TZ = golden.jvm;
				const expected = new Map(
					golden.vectors.map((answer) => [answer.id, held(answer)]),
				);
				for (const vector of VECTORS) {
					const want = expected.get(vector.id);
					const read = (run: () => XPathRuntimeValue): Answer => {
						try {
							return held(answerOf(vector.id, run()));
						} catch {
							return { id: vector.id, kind: "error" };
						}
					};
					const sync = read(() =>
						evaluateRuntime(vector.source, contextFor(vector.repeats)),
					);
					let worker: Answer;
					try {
						worker = held(
							answerOf(
								vector.id,
								await evaluateRuntimeAsync(
									vector.source,
									contextFor(vector.repeats),
								),
							),
						);
					} catch {
						worker = { id: vector.id, kind: "error" };
					}
					for (const [how, got] of [
						["evaluate", sync],
						["evaluateRuntimeAsync", worker],
					] as const)
						if (JSON.stringify(got) !== JSON.stringify(want))
							differences.push({
								fn: vector.fn,
								line: `  ${golden.zone} ${how} ${vector.source}\n    core:    ${JSON.stringify(want)}\n    preview: ${JSON.stringify(got)}`,
							});
				}
			}
			const { unexpected, closed } = heldToLanes(differences, LANES);
			expect(unexpected, unexpected).toBe("");
			expect(
				closed,
				"These functions now answer as Core does; remove their lane lines.",
			).toEqual([]);
		} finally {
			if (originalTimeZone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimeZone;
		}
	});
});
