// Builds the lookup workbook tools the HQ lookup proofs run on what HQ made:
//
//   node proof/native/producers/build-lookup-workbook-tools.mjs DIR
//
// writes into DIR:
//
// - assignment-workbook.mjs: `emit-assignment-workbook.ts`, Nova's
//   owner-only assignment workbook for the rows HQ holds;
// - selected-lookup-workbook.mjs: `read-selected-lookup-workbook.ts`, Nova's
//   two readings of a workbook HQ's selected-table download wrote;
// - runtime/office/: the Office parser `scripts/build-office-parser.mjs`
//   builds, which the selected reading starts as a process of its own from
//   `runtime/office/worker.mjs` under the directory it is handed.
//
// Each tool is one ESM file with everything it imports, for the image's Node,
// so a lane shard, which mounts no node_modules, runs them on HQ's answers
// (`proof/hq/test_assigned_lookup_runtime.py`). It is a native family
// (`proof/native/families.py`), so CI's proof-corpus job builds it where
// Nova's node_modules are and the corpus carries it as
// `native/lookup-workbooks/`.

import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const [out, ...rest] = process.argv.slice(2);
if (out === undefined || rest.length > 0)
	throw new Error(
		"build-lookup-workbook-tools.mjs takes DIR, the directory the tools are written into.",
	);
const directory = resolve(out);

await build({
	entryPoints: {
		"assignment-workbook": "proof/native/producers/emit-assignment-workbook.ts",
		"selected-lookup-workbook":
			"proof/native/producers/read-selected-lookup-workbook.ts",
	},
	outdir: directory,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	// `server-only` resolves to its empty module, as a server-side script needs.
	conditions: ["react-server"],
	tsconfig: "tsconfig.json",
	legalComments: "none",
	sourcemap: false,
	minify: false,
	charset: "utf8",
	absWorkingDir: ROOT,
	// An ESM bundle has no `require`, `__filename` or `__dirname`; the CommonJS
	// modules it carries read them while they load.
	banner: {
		js: [
			'import { createRequire as __toolCreateRequire } from "node:module";',
			'import { dirname as __toolDirname } from "node:path";',
			'import { fileURLToPath as __toolFileURLToPath } from "node:url";',
			"const require = __toolCreateRequire(import.meta.url);",
			"const __filename = __toolFileURLToPath(import.meta.url);",
			"const __dirname = __toolDirname(__filename);",
		].join("\n"),
	},
	logLevel: "warning",
});

execFileSync(
	process.execPath,
	[
		"scripts/build-office-parser.mjs",
		"--out",
		join(directory, "runtime", "office"),
	],
	{ cwd: ROOT, stdio: "inherit" },
);
