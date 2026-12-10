import { defineConfig, devices } from "@playwright/test";
import { SMOKE_RETRIES } from "./e2e/lib/config";
import { urlHost } from "./e2e/lib/url";

/**
 * Playwright smoke configuration.
 *
 * Two ways to run, switched by `SMOKE_BASE_URL`:
 *
 *   • LOCAL / CI (default) — `scripts/smoke.sh` boots a local Postgres, seeds
 *     data, and Playwright builds + serves the production server itself (the
 *     `webServer` block — `next build` plus Nova's standalone launcher, not
 *     dev, for prod fidelity). Both projects run. This is the full gate.
 *
 *   • AGAINST A LIVE URL — `SMOKE_BASE_URL=https://commcare.app npm run
 *     test:smoke:url` skips the local server and the seeded-session project,
 *     running only the credential-free `public` checks (home loads, sign-in
 *     button wired, /api/auth/* healthy). This is the post-deploy prod probe —
 *     the cheapest thing that would have caught every auth outage we've shipped.
 *
 * Auth is bypassed entirely — no Google account, no real OAuth. The `authed`
 * project resolves a per-attempt storageState carrying a
 * forged-but-valid session cookie minted by `e2e/seed.ts`.
 */
const BASE_URL = process.env.SMOKE_BASE_URL ?? "http://localhost:3000";
const isCI = !!process.env.CI;
const lane = process.env.SMOKE_LANE;
if (lane !== undefined && lane !== "browser" && lane !== "app")
	throw new Error("SMOKE_LANE must be browser or app");
const smokeWorkers = Number(process.env.SMOKE_WORKERS ?? 1);
if (![1, 2].includes(smokeWorkers))
	throw new Error("SMOKE_WORKERS must be 1 or 2");
/**
 * Watch-mode knobs for the two-user multiplayer suite (`npm run mp:watch`):
 * `MP_SLOWMO` inserts a pause (ms) between every Playwright action so a human
 * can follow the run; `MP_MANUAL=1` registers the open-ended manual
 * dual-session project (`npm run mp:manual`) — gated so a bare
 * `playwright test` (CI's full-suite run) can never sit in its forever-wait.
 */
const MP_SLOWMO = Number(process.env.MP_SLOWMO ?? 0) || 0;
const MP_MANUAL = process.env.MP_MANUAL === "1";
/**
 * Each test's budget. Generous headroom for a full page load + assertions. The
 * standalone server serves pre-compiled routes, so this isn't covering a cold
 * compile. Watch mode scales the budget with its action delay: slowMo pauses
 * every real action (not expect-polls), and the op-heaviest scenario
 * (revocation) runs ~40 of them — 60 × MP_SLOWMO is that with headroom. Zero
 * when MP_SLOWMO unset.
 */
const TEST_TIMEOUT_MS = 90_000 + 60 * MP_SLOWMO;
/** Open-ended single-user patient-workspace review harness (`npm run case:manual`). */
const CASE_WORKSPACE_MANUAL = process.env.CASE_WORKSPACE_MANUAL === "1";
const localHost = urlHost(BASE_URL);
const isLocalTarget =
	localHost === "localhost" || localHost === "127.0.0.1" || localHost === "::1";
// Only manage our own server when scripts/smoke.sh is driving (it exports this).
// Otherwise — e.g. `test:smoke:url` probing an already-running URL, even a
// localhost one — don't spin up a server (and don't require the smoke env).
const manageServer = process.env.SMOKE_MANAGE_SERVER === "1";

/**
 * Env handed to the production server the suite builds + runs, forwarded
 * explicitly so it wins over any `.env` the server would otherwise load.
 * `scripts/smoke.sh`
 * exports all of these; the REQUIRED ones must be present, or the seed and the
 * server silently disagree on the database / signing secret and the authed
 * tests fail with a confusing "no data" instead of a clear cause.
 */
const REQUIRED_SERVER_ENV = [
	"GOOGLE_CLOUD_PROJECT",
	"BETTER_AUTH_SECRET",
	"BETTER_AUTH_URL",
	"NOVA_DB_LOCAL_URL",
] as const;
const OPTIONAL_SERVER_ENV = [
	"GOOGLE_CLIENT_ID",
	"GOOGLE_CLIENT_SECRET",
	"NOVA_MEDIA_BUCKET",
	// `case:manual` uses :3100 so it can run beside an existing `npm run dev`
	// on :3000; Next's production server reads this standard env variable.
	"PORT",
	// Suppresses google-auth's GCE metadata probe (a noisy MetadataLookupWarning)
	// — the smoke env is not on GCP. See scripts/smoke.sh.
	"METADATA_SERVER_DETECTION",
] as const;

/** Build the managed-server env, failing loud if a required var is missing. */
function smokeWebServerEnv(): Record<string, string> {
	const missing = REQUIRED_SERVER_ENV.filter((k) => !process.env[k]);
	if (missing.length > 0) {
		throw new Error(
			`Smoke web server is missing required env: ${missing.join(", ")}. ` +
				"Run the suite via `npm run test:smoke` (scripts/smoke.sh sets these and boots the local Postgres), not `playwright test` directly.",
		);
	}
	const env: Record<string, string> = {};
	for (const key of [...REQUIRED_SERVER_ENV, ...OPTIONAL_SERVER_ENV]) {
		const value = process.env[key];
		if (value) env[key] = value;
	}
	// Bind the managed server to the same loopback interface smoke.sh publishes.
	// The launcher's general-purpose default remains 0.0.0.0 for `npm start`.
	env.HOSTNAME = localHost === "::1" ? "::1" : "127.0.0.1";
	// The managed server intentionally runs a production build on loopback.
	// Proxy accepts this flag only together with a loopback Host; Cloud Run never
	// receives it, so forged public Host headers stay fail-closed.
	env.NOVA_ALLOW_LOCALHOST_HOSTS = "1";
	// A test's own HTTP client (Playwright's `request`, `page.request`) keeps
	// its socket open between calls and, unlike a browser, does not resend a
	// read the server's idle close meets: Node closes an idle socket at
	// keepAliveTimeout + keepAliveTimeoutBuffer (5 s + 1 s by default), and a
	// call written at that instant is reset before any answer. No idle stretch
	// inside one test outlasts the test's budget, so the server keeps idle
	// sockets at least that long and never closes one under a test's call.
	// Next's standalone server reads this variable.
	env.KEEP_ALIVE_TIMEOUT = String(TEST_TIMEOUT_MS);
	return env;
}

export default defineConfig({
	testDir: "./e2e/tests",
	// Generated artifacts live under e2e/.auth and e2e/test-results — kept out of git.
	outputDir: "./e2e/test-results",
	fullyParallel: true,
	forbidOnly: isCI,
	// Native discovery records each selected test's actual retry budget.
	retries: SMOKE_RETRIES,
	// Data is scenario-owned. This limit controls machine load, not correctness.
	workers: smokeWorkers,
	timeout: TEST_TIMEOUT_MS,
	expect: { timeout: 15_000 },
	reporter: isCI
		? [
				["github"],
				["html", { open: "never", outputFolder: "e2e/playwright-report" }],
				["list"],
				["./scripts/ci/smoke-timings.ts"],
			]
		: [
				["list"],
				["html", { open: "never", outputFolder: "e2e/playwright-report" }],
			],
	use: {
		baseURL: BASE_URL,
		trace: "on-first-retry",
		screenshot: "only-on-failure",
		video: "retain-on-failure",
	},
	projects: [
		{
			name: "browser",
			testMatch: /browser\/.*\.spec\.ts/,
			use: { ...devices["Desktop Chrome"] },
		},
		{
			// The media formats every platform plays, played in WebKit too:
			// Safari is a Web Apps platform, and WebKit is the engine that
			// refuses the near misses Nova's upload gate refuses.
			name: "browser-webkit",
			testMatch: /browser\/media-play\.spec\.ts/,
			use: { ...devices["Desktop Safari"] },
		},
		{
			name: "public",
			testMatch: /app\/public\.spec\.ts/,
			use: { ...devices["Desktop Chrome"] },
		},
		{
			name: "authed",
			testMatch: /app\/(?!public\.spec\.ts$).*\.spec\.ts/,
			use: {
				...devices["Desktop Chrome"],
			},
		},
		{
			// Two-user real-time co-editing acceptance. NO project-level
			// storageState — the spec opens its own `browser.newContext({
			// storageState })` per user (Ada + Grace), each carrying that user's
			// seeded session cookie (`e2e/.auth/state-mp-{a,b}.json`).
			name: "multiplayer",
			testMatch: /multiplayer\/multiplayer\.spec\.ts/,
			use: {
				// The tiled watch mode (`mp:watch`) deliberately KEEPS this fixed
				// viewport: headed Chromium scales an emulated viewport down to fit
				// a smaller window, so a half-screen window shows the whole 1280×720
				// page shrunk — and every assertion runs against the exact geometry
				// CI runs. (A `viewport: null` variant both conflicts with the
				// preset's `deviceScaleFactor` and re-times the suite at whatever
				// width the user's screen halves to.)
				...devices["Desktop Chrome"],
				// slowMo is a browser-launch option, so it covers every context the
				// spec opens (both users). Zero (the default) leaves CI untouched.
				...(MP_SLOWMO > 0 && { launchOptions: { slowMo: MP_SLOWMO } }),
			},
		},
		// The open-ended manual dual-session harness — registered ONLY under
		// MP_MANUAL=1 (see `mp:manual`); its lone "test" waits until the human
		// closes both windows, which must never run in an unattended suite.
		...(MP_MANUAL
			? [{ name: "mp-manual", testMatch: /manual\/mp-manual\.spec\.ts/ }]
			: []),
		// Single-user case-workspace review, also opt-in so CI never waits for a
		// human to close the browser. It reuses the ordinary forged smoke session.
		...(CASE_WORKSPACE_MANUAL
			? [
					{
						name: "case-workspace-manual",
						testMatch: /manual\/case-workspace-manual\.spec\.ts/,
						use: {
							...devices["Desktop Chrome"],
							storageState: "e2e/.auth/state.json",
						},
					},
				]
			: []),
	],
	// Manage our own server only when smoke.sh is driving a localhost run.
	// Against a deployed URL (or any already-running server) we test what's there.
	webServer:
		manageServer && isLocalTarget && lane !== "browser"
			? {
					// Build + serve the PRODUCTION artifact, not `next dev`. Two reasons:
					// (1) fidelity — the smoke then exercises what actually deploys
					// (minified, prod React), so a build-only break is caught here; and
					// (2) `next dev` forwards SERVER console output into the BROWSER
					// console, where the error guard would catch benign server logs.
					// `fumadocs-mdx` first generates the `@/.source/server` import and
					// `build:xpath-worker` emits the isolated evaluator that `next build`
					// deliberately keeps outside its route graph. The repository launcher
					// prepares Next's generated standalone tree exactly like Docker:
					// public, static, then the dlopen-only sharp @img overlay. It then
					// runs the generated server.js; `next start` is unsupported when
					// `output: "standalone"` is configured.
					// SMOKE_REUSE_BUILD=1 skips straight to that launcher for a fast
					// relaunch of the watch/manual modes over an UNCHANGED build. Off
					// by default; a missing/non-standalone `.next` fails before spawn,
					// so it cannot silently serve a stale development artifact.
					command:
						process.env.SMOKE_REUSE_BUILD === "1"
							? "node scripts/start-standalone.mjs"
							: "npx fumadocs-mdx && npm run build:xpath-worker && npx next build && node scripts/start-standalone.mjs",
					url: BASE_URL,
					// Never reuse a stray server: a dev's own `npm run dev` on :3000
					// points at a different database with a different secret, so
					// reusing it would run the authed tests against the wrong backend
					// (the forged cookie fails to validate) — a confusing red. Always
					// start the suite's own Postgres-wired server.
					reuseExistingServer: false,
					// Covers the production build (~2 min) + boot. The standalone
					// server serves pre-compiled routes, so requests are fast after this.
					timeout: 300_000,
					stdout: "pipe",
					stderr: "pipe",
					env: smokeWebServerEnv(),
				}
			: undefined,
});
