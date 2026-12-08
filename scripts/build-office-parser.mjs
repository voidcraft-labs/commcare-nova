import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const [flag, path, ...extra] = process.argv.slice(2);
if (flag !== undefined && (flag !== "--out" || !path || extra.length > 0))
	throw new Error(
		"Usage: node scripts/build-office-parser.mjs [--out DIRECTORY]",
	);
await build({
	entryPoints: {
		worker: `${root}lib/agent/office.worker.ts`,
		process: `${root}lib/agent/officeProcess.ts`,
	},
	outdir: path ? resolve(path) : `${root}runtime/office`,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node24",
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	tsconfig: `${root}tsconfig.json`,
	logLevel: "warning",
});
