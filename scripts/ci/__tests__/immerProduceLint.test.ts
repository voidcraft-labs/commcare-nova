import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { copyShippedBiomeConfig } from "./shippedBiomeConfig";

// The GritQL rule that keeps Immer's own `produce` out of production code
// (lib/lint/immerProduce.grit), run through the shipped configuration over
// files that each hold one violation, and over files holding the forms the
// rule must let through: the one module that types `produce`, test code,
// Immer's other imports, and a `produce` that comes from elsewhere.

const PRODUCE = "This imports produce from immer.";
const OTHER = "This imports one of Immer's other ways to produce a document.";

/** Files holding exactly one violation, with the diagnostic each must draw. */
const violations: Record<string, [source: string, message: string]> = {
	"lib/feature/bare.ts": ['import { produce } from "immer";\n', PRODUCE],
	"lib/feature/mixed.ts": [
		'import { type Draft, freeze, produce } from "immer";\n',
		PRODUCE,
	],
	"lib/feature/renamed.ts": [
		'import { produce as edit } from "immer";\n',
		PRODUCE,
	],
	"lib/feature/singleQuoted.ts": [
		"import { produce } from 'immer';\n",
		PRODUCE,
	],
	"components/feature/Edit.tsx": [
		'import { produce } from "immer";\n',
		PRODUCE,
	],
	"proof/feature/edit.ts": ['import { produce } from "immer";\n', PRODUCE],
	"scripts/lib/edit.ts": ['import { produce } from "immer";\n', PRODUCE],
	// Only the module that types it is exempt; its neighbours are not.
	"lib/domain/settled.ts": ['import { produce } from "immer";\n', PRODUCE],
	"lib/feature/patches.ts": [
		'import { produceWithPatches } from "immer";\n',
		OTHER,
	],
	"lib/feature/createDraft.ts": [
		'import { createDraft } from "immer";\n',
		OTHER,
	],
	"lib/feature/finishDraft.ts": [
		'import { finishDraft } from "immer";\n',
		OTHER,
	],
};

/** Files holding the forms the rule must let through. */
const allowed: Record<string, string> = {
	"lib/domain/produce.ts": 'import { produce as immerProduce } from "immer";\n',
	"lib/feature/local.ts": 'import { produce } from "@/lib/domain/produce";\n',
	"lib/feature/others.ts":
		'import { current, type Draft, freeze, isDraft, original } from "immer";\n',
	"lib/feature/__tests__/edit.ts": 'import { produce } from "immer";\n',
	"lib/feature/edit.test.ts": 'import { produce } from "immer";\n',
	"components/feature/Edit.test.tsx": 'import { produce } from "immer";\n',
	"e2e/lib/seed.ts": 'import { produce } from "immer";\n',
	"lib/feature/elsewhere.ts": 'import { produce } from "./immer";\n',
};

// One Biome process over every file, so the cost is one start, not one a file.
it("refuses Immer's own produce outside the module that types it, and nothing else", {
	timeout: 30_000,
}, () => {
	const directory = mkdtempSync(join(tmpdir(), "nova-produce-lint-"));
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
