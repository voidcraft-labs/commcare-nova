/**
 * The function table against CommCare's surface: every row a Core function,
 * a handler a Core site installs, a lowering or a path initializer, each
 * Core function and handler with the arities Core accepts; the CSQL table
 * equal to the functions HQ's case search registers; and the generated
 * names equal to what the table and the surface derive.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import surface from "@/lib/commcare/surface/surface.json";
import { CSQL_FUNCTION_ROWS } from "../csqlFunctions";
import {
	FUNCTION_ROW_ENTRIES,
	type FunctionRow,
	functionNames,
} from "../functions";
import { CALL_FUNCTIONS, CORE_FUNCTION_NAMES } from "../names.generated";

type SurfaceItem = {
	readonly acceptedArgCounts?: readonly number[];
	readonly kind?: string;
	readonly registrations?: readonly { readonly prototypes: unknown[][] }[];
};
const items = surface.items as Record<string, SurfaceItem>;
const keyed = (prefix: string) =>
	Object.keys(items)
		.filter((key) => key.startsWith(prefix))
		.map((key) => key.slice(prefix.length));

/** The surface caps a variadic count at 12. */
const SURFACE_CAP = 12;
function acceptedCounts(row: FunctionRow): number[] {
	return Array.from({ length: SURFACE_CAP + 1 }, (_, count) => count).filter(
		(count) =>
			count >= row.minArgs &&
			(row.maxArgs === -1 || count <= row.maxArgs) &&
			(count - row.minArgs) % (row.argumentStep ?? 1) === 0,
	);
}

describe("the function table against CommCare's surface", () => {
	it("holds a row for each Core function and handler, and nothing else unexplained", () => {
		const bySurface = (kind: FunctionRow["surface"]["kind"]) =>
			functionNames((row) => row.surface.kind === kind).sort();
		expect(bySurface("core")).toEqual(keyed("jr-fn:").sort());
		expect(bySurface("handler")).toEqual(keyed("jr-handler:").sort());
		expect(bySurface("lowered")).toEqual([
			"device-datetime-default",
			"is-blank",
			"normalize-space",
		]);
		expect(bySurface("path-initializer")).toEqual(["current", "instance"]);
	});

	it("gives each Core function the arities Core accepts", () => {
		for (const [name, row] of FUNCTION_ROW_ENTRIES) {
			if (row.surface.kind !== "core") continue;
			expect(acceptedCounts(row), name).toEqual(
				items[`jr-fn:${name}`]?.acceptedArgCounts,
			);
		}
	});

	it("gives each handler the arity of every prototype it registers", () => {
		for (const [name, row] of FUNCTION_ROW_ENTRIES) {
			if (row.surface.kind !== "handler") continue;
			const counts = new Set(
				(items[`jr-handler:${name}`]?.registrations ?? []).flatMap(
					(registration) =>
						registration.prototypes.map((prototype) => prototype.length),
				),
			);
			expect([...counts].sort(), name).toEqual(acceptedCounts(row));
		}
	});

	it("holds HQ's case-search functions, without the fail-closed name", () => {
		expect(
			Object.entries(CSQL_FUNCTION_ROWS)
				.map(([name, kind]) => `${name}:${kind}`)
				.sort(),
		).toEqual(
			keyed("csql-fn:")
				.filter((name) => items[`csql-fn:${name}`]?.kind !== "nova-fail-closed")
				.map((name) => `${name}:${items[`csql-fn:${name}`]?.kind}`)
				.sort(),
		);
	});

	it("generates the names the table and the surface derive", () => {
		const generated = join(import.meta.dirname, "..", "names.generated.ts");
		const core = keyed("jr-fn:");
		const calls = functionNames((row) => row.call === true).sort();
		if (process.env.NOVA_WRITE_FUNCTION_NAMES === "1") {
			const list = (names: readonly string[]) =>
				names.map((name) => `\t"${name}",`).join("\n");
			const source = readFileSync(generated, "utf8")
				.replace(
					/(CORE_FUNCTION_NAMES = \[\n)[^\]]*(\] as const)/,
					`$1${list(core)}\n$2`,
				)
				.replace(
					/(CALL_FUNCTIONS = \[\n)[^\]]*(\] as const)/,
					`$1${list(calls)}\n$2`,
				);
			writeFileSync(generated, source);
			return;
		}
		expect([...CORE_FUNCTION_NAMES]).toEqual(core);
		expect([...CALL_FUNCTIONS]).toEqual(calls);
	});
});
