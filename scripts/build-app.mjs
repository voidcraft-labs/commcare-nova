import { spawn } from "node:child_process";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";

async function readBuildCounter(file) {
	try {
		return (await readFile(file, "utf8")).trim();
	} catch {
		// Some kernels and build environments omit individual counters.
		return "";
	}
}

async function readBuildCgroups() {
	const [membership, mounts] = await Promise.all([
		readBuildCounter("/proc/self/cgroup"),
		readBuildCounter("/proc/self/mountinfo"),
	]);
	const groups = new Map();
	for (const line of membership.split("\n")) {
		const match = line.match(/^\d+:([^:]*):(\/.*)$/);
		if (!match) continue;
		for (const controller of match[1].split(","))
			groups.set(controller, match[2]);
	}

	// Mountinfo uses octal escapes for spaces, tabs, newlines and backslashes.
	const decodeMountPath = (field) =>
		field.replace(/\\([0-7]{3})/g, (_, code) =>
			String.fromCharCode(Number.parseInt(code, 8)),
		);
	const directories = {};
	for (const line of mounts.split("\n")) {
		const [filesystem, details] = line.split(" - ");
		if (!details) continue;
		const [type, , options] = details.split(" ");
		if (type !== "cgroup" && type !== "cgroup2") continue;
		const [, , , root, mount] = filesystem.split(" ");
		for (const controller of ["cpuacct", "memory"]) {
			const unified = type === "cgroup2";
			if (
				unified
					? groups.has(controller)
					: !options.split(",").includes(controller)
			)
				continue;
			const group = groups.get(unified ? "" : controller);
			if (!group) continue;
			const relative = path.posix.relative(decodeMountPath(root), group);
			if (relative === ".." || relative.startsWith("../")) continue;
			directories[controller] = {
				directory: path.posix.join(decodeMountPath(mount), relative),
				unified,
			};
		}
	}
	return directories;
}

const cgroups = process.platform === "linux" ? await readBuildCgroups() : {};

async function cpuMicroseconds() {
	const cpu = cgroups.cpuacct;
	if (!cpu) return null;
	if (cpu.unified) {
		const stats = await readBuildCounter(`${cpu.directory}/cpu.stat`);
		return numericCounter(stats.match(/^usage_usec (\d+)$/m)?.[1]) ?? null;
	}
	const value = numericCounter(
		await readBuildCounter(`${cpu.directory}/cpuacct.usage`),
	);
	return value === undefined ? null : value / 1000;
}

function numericCounter(value) {
	const number = /^\d+$/.test(value ?? "") ? Number(value) : undefined;
	return Number.isSafeInteger(number) ? number : undefined;
}

async function logNextProgress(name, started, cpuStarted, signal) {
	const memory = cgroups.memory;
	const files = memory?.unified
		? ["memory.current", "memory.peak", "memory.max", "memory.events"]
		: [
				"memory.usage_in_bytes",
				"memory.max_usage_in_bytes",
				"memory.limit_in_bytes",
				"memory.oom_control",
			];
	async function sample(final) {
		const [cpu, hostMemory, current, peak, limit, memoryEvents = ""] =
			await Promise.all([
				cpuMicroseconds(),
				readBuildCounter("/proc/meminfo"),
				...(memory
					? files.map((file) => readBuildCounter(`${memory.directory}/${file}`))
					: []),
			]);
		console.log(
			`NOVA_BUILD_PROGRESS ${JSON.stringify({
				name,
				final: final || undefined,
				seconds: Math.round((performance.now() - started) / 1000),
				cpuSeconds:
					cpu === null || cpuStarted === null
						? undefined
						: Math.round((cpu - cpuStarted) / 1_000_000),
				memoryBytes: numericCounter(current),
				peakMemoryBytes: numericCounter(peak),
				memoryLimitBytes: numericCounter(limit),
				hostMemoryAvailableKiB: numericCounter(
					hostMemory.match(/^MemAvailable:\s+(\d+) kB$/m)?.[1],
				),
				oomEvents: numericCounter(memoryEvents.match(/^oom (\d+)$/m)?.[1]),
				oomKills: numericCounter(memoryEvents.match(/^oom_kill (\d+)$/m)?.[1]),
			})}`,
		);
	}
	while (!signal.aborted) {
		await sample(false);
		try {
			await wait(30_000, undefined, { signal, ref: false });
		} catch (error) {
			if (error.name !== "AbortError") throw error;
		}
	}
	await sample(true);
}

async function runPhase(name, command, args, env = process.env) {
	const started = performance.now();
	const cpuStarted = await cpuMicroseconds();
	const child = spawn(command, args, { env, stdio: "inherit" });
	const exit = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	const progress = new AbortController();
	const observations =
		(name === "next-compile" || name === "next-generate") &&
		process.platform === "linux"
			? logNextProgress(name, started, cpuStarted, progress.signal)
			: undefined;
	let outcome;
	try {
		outcome = await exit;
	} finally {
		progress.abort();
		await observations;
	}
	const { code, signal } = outcome;
	const cpuFinished = await cpuMicroseconds();
	const cpuSeconds =
		cpuStarted === null || cpuFinished === null
			? undefined
			: Number(((cpuFinished - cpuStarted) / 1_000_000).toFixed(3));
	console.log(
		`NOVA_BUILD_PHASE ${JSON.stringify({ name, seconds: Number(((performance.now() - started) / 1000).toFixed(3)), cpuSeconds, code, signal })}`,
	);
	if (code !== 0) throw new Error(`${name} failed (${signal || code})`);
}

async function removeSourceMaps(directory) {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const filename = path.join(directory, entry.name);
		if (entry.isDirectory()) await removeSourceMaps(filename);
		else if (entry.isFile() && entry.name.endsWith(".map")) await rm(filename);
		else if (entry.isFile() && /\.(?:js|mjs|cjs|css)$/.test(entry.name)) {
			const source = await readFile(filename, "utf8");
			const stripped = source.replace(
				/\n?(?:\/\/[#@] sourceMappingURL=[^\n]+|\/\*[#@] sourceMappingURL=[^\n]+\*\/)[\r\n]*$/,
				"",
			);
			if (stripped !== source) await writeFile(filename, stripped);
		}
	}
}

const hasSentryToken = Boolean(process.env.SENTRY_AUTH_TOKEN);
const release = process.env.NOVA_BUILD_ID;
const sentryEnvironment = {
	...process.env,
	NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: "",
	SENTRY_ORG: "dimagi-1l",
	SENTRY_PROJECT: "nova",
	SENTRY_LOG_LEVEL: "warn",
	// A build reports to Sentry only what it uploads on purpose.
	SENTRY_CLI_NO_TELEMETRY: "1",
	SENTRY_CLI_NO_UPDATE_CHECK: "1",
};
// Match the Next SDK's manifest exclusions. These files have no source maps;
// the server-action manifest also carries private runtime configuration.
const sourceMapIgnores = [
	"**/page_client-reference-manifest.js",
	"**/server-reference-manifest.js",
	"**/next-font-manifest.js",
	"**/middleware-build-manifest.js",
	"**/interception-route-rewrite-manifest.js",
	"**/route_client-reference-manifest.js",
	"**/middleware-react-loadable-manifest.js",
];
// `sentry` is the CLI the Sentry SDK depends on, reached by name from the
// package scripts' path. Nova declares no copy of its own, so the CLI moves
// with the SDK.
const sentry = (name, args) =>
	runPhase(name, "sentry", args, sentryEnvironment);

const nextEnvironment = {
	...process.env,
	NEXT_TELEMETRY_DISABLED: "1",
	NOVA_DEFER_SENTRY_UPLOAD: "true",
	SENTRY_AUTH_TOKEN: "",
};
// A single Next process can start page-data workers while Turbopack still
// holds its compiler graph. End the compiler process before loading routes
// so their memory peaks do not overlap on the standard Cloud Build worker.
await runPhase(
	"next-compile",
	"next",
	["build", "--experimental-build-mode=compile"],
	nextEnvironment,
);
await runPhase(
	"next-generate",
	"next",
	["build", "--experimental-build-mode=generate"],
	nextEnvironment,
);
// The native checker reuses the private compiler cache. Source maps retain
// their native debug IDs and upload only after all three phases succeed.
await runPhase(
	"typecheck",
	"tsc",
	["--noEmit", "--project", "tsconfig.production.json"],
	{
		...process.env,
		SENTRY_AUTH_TOKEN: "",
		NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: "",
	},
);
if (hasSentryToken) {
	if (!release) throw new Error("Sentry upload requires NOVA_BUILD_ID");
	// The command reads the project from its own flag, not the environment.
	await sentry("sentry-release", [
		"release",
		"create",
		release,
		"--project",
		sentryEnvironment.SENTRY_PROJECT,
	]);
	// Native Turbopack maps already embed source content and debug IDs. The
	// upload reads each file's ID to key its map, and leaves a file that has
	// one untouched; `--no-rewrite` would skip that read and upload maps no
	// event can be matched to. The command takes one directory per upload.
	for (const directory of [".next/server", ".next/static"]) {
		await sentry("sentry-maps", [
			"sourcemap",
			"upload",
			directory,
			"--release",
			release,
			"--ignore",
			sourceMapIgnores.join(","),
		]);
	}
	await sentry("sentry-finalize", ["release", "finalize", release]);
}
// Never ship public source maps, including the standalone server copy made by
// Next before the upload. Keep compiler cache and dependency packages intact.
for (const directory of [
	".next/server",
	".next/static",
	".next/standalone/.next/server",
]) {
	await removeSourceMaps(directory);
}
