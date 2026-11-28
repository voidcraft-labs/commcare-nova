import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { z } from "zod";

const script = resolve("scripts/build-app.mjs");
const stages = [
	"next-compile",
	"next-generate",
	"tsc",
	"release",
	"upload",
	"finalize",
];
// The Sentry CLI takes one directory per upload, so that stage runs twice.
const phases = [
	"next-compile",
	"next-generate",
	"tsc",
	"release",
	"upload",
	"upload",
	"finalize",
];
const directories = [
	".next/server",
	".next/static",
	".next/standalone/.next/server",
];
const eventSchema = z.object({
	stage: z.string(),
	args: z.array(z.string()),
	event: z.enum(["start", "finish"]),
	hasSentry: z.boolean(),
	hasActionKey: z.boolean(),
	mapsPresent: z.boolean(),
});

// Run the production CLI. Stand-in external executables require the prior
// process's completed artifact, so parallelizing phases cannot pass by luck.
function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "nova-build-application-"));
	const bin = join(directory, "bin");
	const log = join(directory, "phases.jsonl");
	mkdirSync(bin);
	for (const command of ["next", "tsc", "sentry"]) {
		writeFileSync(
			join(bin, command),
			`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const stage = name === 'next'
 ? args.includes('--experimental-build-mode=compile') ? 'next-compile' : args.includes('--experimental-build-mode=generate') ? 'next-generate' : 'invalid-next'
 : name !== 'sentry' ? name : args.includes('create') ? 'release' : args.includes('upload') ? 'upload' : 'finalize';
const stages = ['next-compile', 'next-generate', 'tsc', 'release', 'upload', 'finalize'];
const index = stages.indexOf(stage);
const append = (event) => fs.appendFileSync(process.env.NOVA_TEST_PHASE_LOG, JSON.stringify({stage, args, event, hasSentry: Boolean(process.env.SENTRY_AUTH_TOKEN), hasActionKey: Boolean(process.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY), mapsPresent: fs.existsSync('.next/static/entry.js.map')})+'\\n');
append('start');
if (index > 0 && !fs.existsSync(stages[index - 1] + '.complete')) process.exit(8);
if (stage === 'next-compile') {
 for (const directory of ['.next/server', '.next/static', '.next/standalone/.next/server', '.next/cache', '.next/standalone/node_modules/dependency']) {
  fs.mkdirSync(directory, {recursive: true});
  for (const extension of ['js', 'mjs', 'cjs', 'css']) {
   const content = extension === 'css' ? 'body { color: red; }' : 'globalThis.test = "sourceMappingURL=keep";';
   const marker = extension === 'css' ? '/*# sourceMappingURL=entry.css.map*/' : '//# sourceMappingURL=entry.' + extension + '.map';
   fs.writeFileSync(directory+'/entry.'+extension, content+'\\n'+marker+'\\n');
   fs.writeFileSync(directory+'/entry.'+extension+'.map', '{}');
  }
 }
}
if (stage === process.env.NOVA_TEST_FAIL_PHASE) process.exit(9);
fs.writeFileSync(stage + '.complete', 'complete');
append('finish');
`,
			{ mode: 0o700 },
		);
	}
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		NODE_OPTIONS: process.env.NODE_OPTIONS,
		NOVA_TEST_PHASE_LOG: log,
		NOVA_TEST_FAIL_PHASE: "",
		NOVA_BUILD_ID: "00000000-0000-0000-0000-000000000001",
		SENTRY_AUTH_TOKEN: "synthetic-token",
		NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: "synthetic-action-key",
	};
	return {
		directory,
		env,
		run: (overrides: Partial<typeof env> = {}) =>
			spawnSync(process.execPath, [script], {
				cwd: directory,
				env: { ...env, ...overrides },
				encoding: "utf8",
				timeout: 10_000,
			}),
		events: () =>
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => eventSchema.parse(JSON.parse(line))),
		close: () => rmSync(directory, { recursive: true, force: true }),
	};
}

test("builds and typechecks before uploading and finalizing; then removes only shipped maps", () => {
	const f = fixture();
	try {
		const result = f.run();
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr).toBe(0);
		const events = f.events();
		expect(events.map(({ stage, event }) => `${stage}:${event}`)).toEqual(
			phases.flatMap((stage) => [`${stage}:start`, `${stage}:finish`]),
		);
		for (const event of events) {
			expect(event.hasSentry).toBe(!phases.slice(0, 3).includes(event.stage));
			expect(event.hasActionKey).toBe(phases.slice(0, 2).includes(event.stage));
			if (event.stage !== "next-compile") expect(event.mapsPresent).toBe(true);
		}
		const started = events.filter((event) => event.event === "start");
		expect(started[0].args).toEqual([
			"build",
			"--experimental-build-mode=compile",
		]);
		expect(started[1].args).toEqual([
			"build",
			"--experimental-build-mode=generate",
		]);
		expect(started[2].args).toEqual([
			"--noEmit",
			"--project",
			"tsconfig.production.json",
		]);
		expect(started[3].args).toEqual([
			"release",
			"create",
			f.env.NOVA_BUILD_ID,
			"--project",
			"nova",
		]);
		for (const [index, directory] of [
			".next/server",
			".next/static",
		].entries()) {
			const args = started[4 + index].args;
			expect(args.slice(0, 5)).toEqual([
				"sourcemap",
				"upload",
				directory,
				"--release",
				f.env.NOVA_BUILD_ID,
			]);
			expect(args[5]).toBe("--ignore");
			expect(args[6].split(",")).toContain("**/server-reference-manifest.js");
			// `--no-rewrite` skips the debug-ID read that keys each map.
			expect(args).toHaveLength(7);
		}
		expect(started[6].args).toEqual([
			"release",
			"finalize",
			f.env.NOVA_BUILD_ID,
		]);
		for (const directory of directories) {
			for (const extension of ["js", "mjs", "cjs", "css"]) {
				expect(
					existsSync(join(f.directory, directory, `entry.${extension}.map`)),
				).toBe(false);
				expect(
					readFileSync(
						join(f.directory, directory, `entry.${extension}`),
						"utf8",
					).trim(),
				).toBe(
					extension === "css"
						? "body { color: red; }"
						: 'globalThis.test = "sourceMappingURL=keep";',
				);
			}
		}
		for (const directory of [
			".next/cache",
			".next/standalone/node_modules/dependency",
		]) {
			expect(existsSync(join(f.directory, directory, "entry.js.map"))).toBe(
				true,
			);
			expect(
				readFileSync(join(f.directory, directory, "entry.js"), "utf8"),
			).toContain("//# sourceMappingURL=entry.js.map");
		}
	} finally {
		f.close();
	}
});

test.each(stages)(
	"failure in %s stops subsequent phases and preserves maps",
	(stage) => {
		const f = fixture();
		try {
			const result = f.run({ NOVA_TEST_FAIL_PHASE: stage });
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr).toBe(1);
			const expected = phases
				.slice(0, phases.indexOf(stage))
				.flatMap((name) => [`${name}:start`, `${name}:finish`]);
			expect(f.events().map(({ stage, event }) => `${stage}:${event}`)).toEqual(
				[...expected, `${stage}:start`],
			);
			for (const directory of directories)
				expect(existsSync(join(f.directory, directory, "entry.js.map"))).toBe(
					true,
				);
		} finally {
			f.close();
		}
	},
);

test("a local build without Sentry credentials still checks types and removes shipped maps", () => {
	const f = fixture();
	try {
		const result = f.run({ SENTRY_AUTH_TOKEN: "", NOVA_BUILD_ID: "" });
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr).toBe(0);
		expect(
			f
				.events()
				.filter(({ event }) => event === "start")
				.map(({ stage }) => stage),
		).toEqual(["next-compile", "next-generate", "tsc"]);
		for (const directory of directories)
			expect(existsSync(join(f.directory, directory, "entry.js.map"))).toBe(
				false,
			);
	} finally {
		f.close();
	}
});

test.each([
	{
		version: "v2",
		counters: {
			"/proc/self/cgroup": "0::/parent/build",
			"/proc/self/mountinfo":
				"20 10 0:33 /parent /sys/fs/cgroup ro - cgroup2 cgroup rw",
			"/sys/fs/cgroup/build/cpu.stat": "usage_usec 2000",
			"/sys/fs/cgroup/build/memory.current": "251658240",
			"/sys/fs/cgroup/build/memory.peak": "268435456",
			"/sys/fs/cgroup/build/memory.max": "268435456",
			"/sys/fs/cgroup/build/memory.events": "oom 1\noom_kill 1",
		},
	},
	{
		version: "v1",
		counters: {
			"/proc/self/cgroup":
				"5:memory:/parent/build\n4:cpu,cpuacct:/cpu-parent/build",
			"/proc/self/mountinfo": [
				"20 10 0:33 /parent /sys/fs/cgroup/memory ro - cgroup cgroup rw,memory",
				"21 10 0:34 /cpu-parent /sys/fs/cgroup/cpu\\040acct ro - cgroup cgroup rw,cpu,cpuacct",
			].join("\n"),
			"/sys/fs/cgroup/cpu acct/build/cpuacct.usage": "2000000",
			"/sys/fs/cgroup/memory/build/memory.usage_in_bytes": "251658240",
			"/sys/fs/cgroup/memory/build/memory.max_usage_in_bytes": "268435456",
			"/sys/fs/cgroup/memory/build/memory.limit_in_bytes": "268435456",
			"/sys/fs/cgroup/memory/build/memory.oom_control":
				"under_oom 0\noom_kill 1",
		},
	},
])(
	"build telemetry reports the limited child cgroup $version visible in a host namespace",
	({ counters }) => {
		const f = fixture();
		try {
			const preload = join(f.directory, "cgroup.cjs");
			writeFileSync(
				preload,
				`const fs = require('node:fs/promises');
const { syncBuiltinESMExports } = require('node:module');
Object.defineProperty(process, 'platform', { value: 'linux' });
const realRead = fs.readFile;
const fixtures = ${JSON.stringify(counters)};
fs.readFile = (file, ...args) => Object.hasOwn(fixtures, file)
 ? Promise.resolve(fixtures[file])
 : realRead(file, ...args);
syncBuiltinESMExports();`,
			);
			const result = f.run({
				NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
			});
			expect(result.status, result.stderr).toBe(0);
			const reports = result.stdout
				.split("\n")
				.filter((line) => line.startsWith("NOVA_BUILD_PROGRESS "))
				.map((line) => JSON.parse(line.slice("NOVA_BUILD_PROGRESS ".length)));
			expect(reports).toContainEqual(
				expect.objectContaining({
					name: "next-generate",
					final: true,
					cpuSeconds: 0,
					memoryBytes: 251658240,
					peakMemoryBytes: 268435456,
					memoryLimitBytes: 268435456,
					oomKills: 1,
				}),
			);
		} finally {
			f.close();
		}
	},
);

test("upload without a release identity refuses before creating a release", () => {
	const f = fixture();
	try {
		const result = f.run({ NOVA_BUILD_ID: "" });
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Sentry upload requires NOVA_BUILD_ID");
		expect(
			f
				.events()
				.filter(({ event }) => event === "start")
				.map(({ stage }) => stage),
		).toEqual(["next-compile", "next-generate", "tsc"]);
		for (const directory of directories)
			expect(existsSync(join(f.directory, directory, "entry.js.map"))).toBe(
				true,
			);
	} finally {
		f.close();
	}
});

// Nova declares no Sentry CLI of its own: the build spawns `sentry` by name
// and reaches the copy the Sentry SDK depends on. A second copy in the tree
// would mean the build and the SDK no longer run the same CLI.
test("the dependency tree holds one sentry CLI, at the root", () => {
	const lock = z
		.object({ packages: z.record(z.string(), z.unknown()) })
		.parse(JSON.parse(readFileSync(resolve("package-lock.json"), "utf8")));
	expect(
		Object.keys(lock.packages).filter((name) =>
			name.endsWith("node_modules/sentry"),
		),
	).toEqual(["node_modules/sentry"]);
});

// The stand-in above accepts anything. The installed CLI moves with the SDK,
// so each command and flag the build sends is checked against the real one.
// The test starts the build and then the CLI once per command the build sends
// (four), each spawn bounded at 10 s, so its budget is the sum of those bounds
// rather than Vitest's default, which a busy runner's CLI starts cross.
test("the installed sentry CLI knows every command and flag the build sends", {
	timeout: 50_000,
}, () => {
	const f = fixture();
	try {
		expect(f.run().status).toBe(0);
		const sent = f
			.events()
			.filter(
				({ stage, event }) =>
					event === "start" && !phases.slice(0, 3).includes(stage),
			);
		expect(sent.map(({ stage }) => stage)).toEqual(phases.slice(3));
		for (const { args } of sent) {
			const command = args.slice(0, 2);
			const help = spawnSync(
				resolve("node_modules/.bin/sentry"),
				[...command, "--help"],
				{
					encoding: "utf8",
					timeout: 10_000,
					env: {
						...process.env,
						SENTRY_CLI_NO_TELEMETRY: "1",
						SENTRY_CLI_NO_UPDATE_CHECK: "1",
					},
				},
			);
			expect(help.error).toBeUndefined();
			expect(help.status, command.join(" ")).toBe(0);
			for (const flag of args.filter((arg) => arg.startsWith("--")))
				expect(help.stdout, `${command.join(" ")} ${flag}`).toContain(
					`[${flag}]`,
				);
		}
	} finally {
		f.close();
	}
});
