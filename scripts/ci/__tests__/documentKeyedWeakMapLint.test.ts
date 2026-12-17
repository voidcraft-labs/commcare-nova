import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { copyShippedBiomeConfig } from "./shippedBiomeConfig";

// The GritQL rule that keeps every answer derived from a document in the one
// table of answers (lib/lint/documentKeyedWeakMap.grit), run through the
// shipped configuration over files that each hold one WeakMap keyed by a
// document, and over files holding the forms the rule must let through.

const KEYED = "This keeps something in a WeakMap keyed by a document.";

/** Files holding exactly one violation. */
const violations: Record<string, string> = {
	"lib/feature/answers.ts":
		"export const answers = new WeakMap<BlueprintDoc, number>();\n",
	"lib/feature/shapes.ts":
		"export const shapes = new WeakMap<BlueprintDocShape, number>();\n",
	"lib/feature/persisted.ts":
		"export let stored: WeakMap<PersistableDoc, string> | undefined;\n",
	"lib/feature/declared.ts": [
		"export const declared: WeakMap<BlueprintDoc, number> = new WeakMap();",
		"",
	].join("\n"),
	"lib/feature/readonly.ts":
		"export const read = new WeakMap<Readonly<BlueprintDoc>, Map<string, number>>();\n",
	"lib/feature/qualified.ts":
		"export const qualified = new WeakMap<Domain.BlueprintDoc, number>();\n",
	"lib/feature/global.ts":
		"export const global = new globalThis.WeakMap<BlueprintDoc, number>();\n",
	"lib/feature/part.ts":
		'export const forms = new WeakMap<BlueprintDoc["forms"], number>();\n',
	"lib/feature/nested.ts":
		"export const nested = new WeakMap<object, WeakMap<BlueprintDoc, number>>();\n",
	"lib/feature/member.ts": [
		"export class Holder {",
		"\tprivate readonly held = new WeakMap<BlueprintDoc, number>();",
		"}",
		"",
	].join("\n"),
	"components/feature/Cache.tsx":
		"export const answers = new WeakMap<BlueprintDoc, number>();\n",
	"lib/feature/__tests__/cache.test.ts":
		"export const answers = new WeakMap<BlueprintDoc, number>();\n",
	// The register beside it is exempt by name; a sibling is not.
	"lib/doc/otherRegister.ts":
		"export const register = new WeakMap<BlueprintDoc, Set<string>>();\n",
};

/** Files holding the forms the rule lets through. */
const allowed: Record<string, string> = {
	"lib/domain/answers.ts":
		"export const answers = new WeakMap<BlueprintDoc, number>();\n",
	"lib/doc/mutationPrevalidation.ts":
		"export const proofs = new WeakMap<BlueprintDoc, Set<string>>();\n",
	"lib/feature/others.ts": [
		"export const byContext = new WeakMap<LookupValidationContext, WeakMap<object, number>>();",
		"export const toDoc = new WeakMap<Form, BlueprintDoc>();",
		"export const byObject = new WeakMap<object, number>();",
		"export const untyped = new WeakMap();",
		"export const strong = new Map<string, BlueprintDoc>();",
		"export const store = new WeakMap<BlueprintDocStore, number>();",
		"",
	].join("\n"),
};

// One Biome process over every file, so the cost is one start, not one a file.
it("refuses a WeakMap keyed by a document outside the table of answers, and nothing else", {
	timeout: 30_000,
}, () => {
	const directory = mkdtempSync(join(tmpdir(), "nova-answers-lint-"));
	try {
		copyShippedBiomeConfig(directory);
		const files = { ...violations, ...allowed };
		for (const [file, source] of Object.entries(files)) {
			mkdirSync(dirname(join(directory, file)), { recursive: true });
			writeFileSync(join(directory, file), source);
		}
		const result = spawnSync(
			process.execPath,
			[
				resolve("node_modules/@biomejs/biome/bin/biome"),
				"lint",
				"--max-diagnostics=none",
				...Object.keys(files),
			],
			{ cwd: directory, encoding: "utf8", timeout: 20_000 },
		);
		expect(result.error).toBeUndefined();
		// Each plugin diagnostic opens with `<file>:<line>:<column> plugin`
		// and states its message on the next line, after `×`.
		const found = new Map<string, string[]>();
		for (const match of result.stderr.matchAll(
			/^(\S+):\d+:\d+ plugin\b[^\n]*\n\s*× ([^\n]*)/gm,
		)) {
			const [, file, message] = match;
			found.set(file, [...(found.get(file) ?? []), message]);
		}
		for (const file of Object.keys(violations)) {
			const messages = (found.get(file) ?? []).filter((message) =>
				message.includes(KEYED),
			);
			expect(messages, `${file}\n${result.stderr}`).toHaveLength(1);
		}
		for (const file of Object.keys(allowed)) {
			const messages = (found.get(file) ?? []).filter((message) =>
				message.includes(KEYED),
			);
			expect(messages, `${file}\n${result.stderr}`).toEqual([]);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
