import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { copyShippedBiomeConfig } from "./shippedBiomeConfig";

// The two GritQL rules that keep an open document from passing for a settled
// `BlueprintDoc` (lib/lint/settledDocumentCast.grit and
// lib/lint/immerAutoFreeze.grit), run through the shipped configuration over
// files that each hold one violation, and over files holding the forms the
// rules must let through.

const CAST = "This casts a value to BlueprintDoc.";
const FREEZE_OPTION = "This gives Immer an autoFreeze option other than true.";
const FREEZE_CALL = "This changes whether Immer freezes what it writes";

/** Files holding exactly one violation, with the diagnostic each must draw. */
const violations: Record<string, [source: string, message: string]> = {
	"lib/feature/asCast.ts": [
		"export const settle = (value: unknown) => value as BlueprintDoc;\n",
		CAST,
	],
	"lib/feature/doubleCast.ts": [
		"export const settle = (value: object) => value as unknown as BlueprintDoc;\n",
		CAST,
	],
	"lib/feature/angleCast.ts": [
		"export const settle = (value: unknown) => <BlueprintDoc>value;\n",
		CAST,
	],
	"lib/feature/unionCast.ts": [
		"export const settle = (value: unknown) => value as BlueprintDoc | undefined;\n",
		CAST,
	],
	"lib/feature/listCast.ts": [
		"export const settle = (value: unknown) => value as readonly BlueprintDoc[];\n",
		CAST,
	],
	"lib/feature/factoryCast.ts": [
		"export const make = (factory: unknown) => (factory as () => BlueprintDoc)();\n",
		CAST,
	],
	"lib/feature/qualifiedCast.ts": [
		"export const settle = (value: unknown) => value as Domain.BlueprintDoc;\n",
		CAST,
	],
	"components/feature/Cast.tsx": [
		"export const settle = (value: unknown) => value as BlueprintDoc;\n",
		CAST,
	],
	"lib/feature/__tests__/cast.test.ts": [
		"export const settle = (value: unknown) => value as BlueprintDoc;\n",
		CAST,
	],
	"lib/feature/privateImmer.ts": [
		"export const loose = new Immer({ autoFreeze: false });\n",
		FREEZE_OPTION,
	],
	"lib/feature/privateImmerShorthand.ts": [
		"export const loose = (autoFreeze: boolean) => new Immer({ autoFreeze });\n",
		FREEZE_OPTION,
	],
	"lib/feature/immerOptions.ts": [
		"export const options = { useStrictShallowCopy: false, autoFreeze: false };\n",
		FREEZE_OPTION,
	],
	"lib/feature/__tests__/privateImmer.test.ts": [
		"export const loose = new Immer({ autoFreeze: false });\n",
		FREEZE_OPTION,
	],
	"lib/feature/globalFreeze.ts": ["setAutoFreeze(false);\n", FREEZE_CALL],
	"lib/feature/instanceFreeze.ts": [
		"export const loosen = (immer: Immer) => immer.setAutoFreeze(false);\n",
		FREEZE_CALL,
	],
	// The cast rule leaves this one file alone; the freezing rule does not.
	"lib/domain/settled.ts": [
		"export const loose = new Immer({ autoFreeze: false });\nexport const mark = (value: object) => value as BlueprintDoc;\n",
		FREEZE_OPTION,
	],
	// The one test helper that mistypes an open document on purpose is exempt;
	// a sibling helper holding the same cast is not.
	"lib/__tests__/castingHelper.ts": [
		"export const mark = (value: object) => value as BlueprintDoc;\n",
		CAST,
	],
};

/** Files holding the forms the rules must let through. */
const allowed: Record<string, string> = {
	"lib/feature/shapes.ts": [
		"export const shape = (value: unknown) => value as BlueprintDocShape;",
		'export const fields = (value: unknown) => value as BlueprintDoc["fields"];',
		'export const picked = (value: unknown) => value as Pick<BlueprintDoc, "fields">;',
		"export const readable = (value: unknown) => value as Readonly<BlueprintDoc>;",
		"export const writable = (value: unknown) => value as Draft<BlueprintDocShape>;",
		"export const keys = (doc: BlueprintDoc) => Object.keys(doc) as (keyof BlueprintDoc)[];",
		"export const edit = (loaded: unknown) => loaded as (doc: BlueprintDoc) => readonly Mutation[];",
		"export const checked = (doc: BlueprintDoc) => doc satisfies BlueprintDoc;",
		"export const settled: BlueprintDoc = settledCopyOf(shape);",
		"",
	].join("\n"),
	"lib/feature/immers.ts": [
		"export const strict = new Immer();",
		"export const frozen = new Immer({ autoFreeze: true });",
		"export const shallow = new Immer({ useStrictShallowCopy: false });",
		'export const next = produce(doc, (draft) => { draft.appName = "Renamed"; });',
		"",
	].join("\n"),
	"lib/__tests__/mistypedAsSettled.ts":
		"export const mistypedAsSettled = (open: BlueprintDocShape) => open as BlueprintDoc;\n",
};

// One Biome process over every file, so the cost is one start, not one a file.
it("refuses every way of passing an open document off as a settled one, and nothing else", {
	timeout: 30_000,
}, () => {
	const directory = mkdtempSync(join(tmpdir(), "nova-settled-lint-"));
	try {
		copyShippedBiomeConfig(directory);
		const files = {
			...Object.fromEntries(
				Object.entries(violations).map(([file, [source]]) => [file, source]),
			),
			...allowed,
		};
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
		for (const [file, [, message]] of Object.entries(violations)) {
			const messages = found.get(file) ?? [];
			expect(messages, `${file}\n${result.stderr}`).toHaveLength(1);
			expect(messages[0]).toContain(message);
		}
		for (const file of Object.keys(allowed)) {
			expect(found.get(file), `${file}\n${result.stderr}`).toBeUndefined();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
