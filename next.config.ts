import { fileURLToPath } from "node:url";
import { withSentryConfig } from "@sentry/nextjs/config";
import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";
import { docsRedirects } from "./config/docsRedirects";
import { readReactProfilerConfig } from "./config/reactProfiler";

const withMDX = createMDX();
const reactProfiler = readReactProfilerConfig();
/* Anchor tracing to THIS checkout, not a parent directory Next infers from
 * another lockfile. In a local worktree this is that worktree's root; in the
 * Docker builder it is `/app`. Keeping the root explicit also keeps the
 * generated standalone entrypoint canonical at `.next/standalone/server.js`. */
const buildRoot = fileURLToPath(new URL(".", import.meta.url));

const nextConfig: NextConfig = {
	/* Keep the retired docs URL working while clients and bookmarks move to the
	 * semantic project-space guidance. Config redirects run before proxy host
	 * routing, so constrain this one to the docs hostname. */
	redirects: docsRedirects,
	/* React DevTools must install its hook before React initializes. The audited
	 * package's generated App Router wrapper runs too late, so the local harness
	 * opts into Next's pre-hydration injection point instead. Build-time omission
	 * is the production boundary: normal development and every production build
	 * contain no profiler bridge or react-devtools-core client chunk. */
	instrumentationClientInject: reactProfiler.enabled
		? ["./react-profile-client.ts"]
		: [],

	/* Standalone output for containerized deployments (Cloud Run, Docker). */
	/* Produces a self-contained build with only necessary node_modules. */
	output: "standalone",
	outputFileTracingRoot: buildRoot,

	/* typescript@7 is the native compiler and ships no JS compiler API, which
	 * is how `next build` drives its type-check step — pointing Next at the
	 * package crashes the build worker. Skip Next's checker and gate instead on
	 * the native `tsc --noEmit` the `build` script runs after `next build`
	 * (after, so the check sees the `.next/types` route types the build
	 * generates). Retire this once Next can drive the TS 7.1+ API itself. */
	typescript: { ignoreBuildErrors: true },

	/* Version-skew protection. Stamps the build with a per-build id (the Cloud
	 * Build `$BUILD_ID`) so a client still holding an OLD build hard-reloads onto
	 * the new one (rather than erroring) when it requests a JS chunk or a Server
	 * Action ID the new deploy changed or removed. Injected as a build arg in
	 * cloudbuild.yaml — see there for why $BUILD_ID and not the commit SHA; absent
	 * locally (`next dev` / a bare `docker build`) it is `undefined`, so skew
	 * protection is simply off: the client never force-reloads on a version
	 * mismatch.
	 *
	 * This is the second half of the fix. The first half is the
	 * `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` build-env var (set in the Dockerfile,
	 * read by `next build` automatically — it needs NO config entry here): it
	 * pins the key Next derives Server Action IDs from, so every UNCHANGED action
	 * keeps the same ID build-over-build and an already-open builder tab keeps
	 * calling the new server's actions. With both in place, the common deploy is
	 * invisible to open tabs and only a genuinely-removed/renamed action triggers
	 * the reload above. Without the key, Next re-rolls every action ID per build,
	 * so EVERY deploy 500s every open tab's next Server Action call. */
	deploymentId: process.env.NEXT_DEPLOYMENT_ID,

	/* Run the Google Cloud KMS SDK from node_modules instead of bundling it
	 * into the minified server chunk.
	 *
	 * `proto3-json-serializer` (used by `@google-cloud/kms` via `google-gax` on
	 * the REST transport) detects 64-bit integer values solely by
	 * `value.constructor.name === "Long"`. When the SDK is bundled, the minifier
	 * renames the `long` package's `Long` class to a short identifier, so the
	 * name check fails and every request carrying an int64 value throws
	 * `toProto3JSON: don't know how to convert value <n>`. Loading the SDK
	 * externally keeps it unminified, so the class name — and the check —
	 * survive. */
	serverExternalPackages: [
		// Keep the server SDK native. Its entrypoint also imports build tooling;
		// compiling it expands both the module graph and private source maps.
		// The image check exercises the generated instrumentation with a local
		// transport, including release and request metadata.
		"@sentry/nextjs",
		"@google-cloud/kms",
		// These Node SDKs include generated API clients. Loading their published
		// packages avoids compiling and duplicating them into server source maps.
		// The complete standalone image verifies the native imports.
		"@google-cloud/cloud-sql-connector",
		"@google-cloud/storage",
		"music-metadata",
	],

	/* Built-in icon bytes (public/nova-icons/*.png) are read at runtime via `fs`
	 * by the export pipeline (`lib/media/builtinIconAssets.ts` → the .ccz compile,
	 * HQ upload, and MCP compile paths). The standalone tracer only bundles files
	 * it detects as statically imported, so a runtime `fs.readFile` of public/ is
	 * NOT traced — without this the icon bytes would be absent from the Cloud Run
	 * image and every built-in-icon export would fail in prod, while localhost
	 * (which serves public/ directly) masks it. The browser path needs nothing —
	 * Next's static handler serves /nova-icons/* as-is. Single-server standalone,
	 * so the global key is the robust choice; the cost is one ~1.2MB copy. */
	outputFileTracingIncludes: {
		"/*": ["./public/nova-icons/**", "./runtime/office/**"],
	},

	/* Silence the dev-mode "ƒ serverAction(args)" trace — its safe-stable-stringify
	   truncation renders large args (e.g. saveThread's ThreadDoc) as [Object] /
	   "N items not stringified", which is noise rather than signal. */
	logging: {
		serverFunctions: false,
	},

	/* Allow next/image optimization for Google OAuth profile avatars. */
	images: {
		remotePatterns: [
			{ protocol: "https", hostname: "lh3.googleusercontent.com" },
		],
	},

	async headers() {
		return [
			{
				source: "/:path*",
				headers: [
					/* HTTPS only, for two years, on every host under commcare.app.
					   Browsers already refuse plain HTTP to any `.app` name (the whole
					   TLD is on their preload list); the header states it for clients
					   that go by the header alone. A browser ignores it over plain
					   HTTP, so local development is unaffected. */
					{
						key: "Strict-Transport-Security",
						value: "max-age=63072000; includeSubDomains",
					},
					/* Prevent MIME-sniffing — forces the browser to trust Content-Type */
					{ key: "X-Content-Type-Options", value: "nosniff" },
					/* Legacy framing block — CSP frame-ancestors 'none' in proxy.ts is
             the primary control; this covers browsers without CSP level 2. */
					{ key: "X-Frame-Options", value: "DENY" },
					/* Send full URL as referrer to same-origin; origin-only cross-origin */
					{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
					/* Restrict browser features. `geolocation=(self)` lets the GPS
					   location picker's "use my location" read the device position;
					   camera/microphone stay fully disabled. */
					{
						key: "Permissions-Policy",
						value: "camera=(), microphone=(), geolocation=(self)",
					},
				],
			},
		];
	},
};

export default withSentryConfig(withMDX(nextConfig), {
	org: "dimagi-1l",
	project: "nova",

	/* Match source-map upload to the same immutable Cloud Build UUID stamped
	 * into browser/server events. A local build has no release and uploads no
	 * maps because it also has no SENTRY_AUTH_TOKEN. */
	...(process.env.NOVA_BUILD_ID
		? { release: { name: process.env.NOVA_BUILD_ID } }
		: {}),

	/* Opt out of the Sentry build plugin's own anonymous usage telemetry (the
	 * "Sending telemetry data on issues and performance to Sentry" build log).
	 * This is the plugin reporting on itself — unrelated to our error/trace
	 * reporting via Sentry.init, which stays on. */
	telemetry: false,

	/* Only print source-map upload logs in CI. */
	silent: !process.env.CI,

	/* Upload the widened source-map set so stack traces symbolicate beyond
	 * the app's own frames. Uploading happens inside `next build` when
	 * SENTRY_AUTH_TOKEN is set (Cloud Build passes it from Secret Manager
	 * as a Docker build arg); without a token the plugin skips the upload
	 * and the build still succeeds. */
	widenClientFileUpload: true,

	/* The production build uploads native-debug-ID maps after the type check,
	 * then removes them before the image is assembled. */
	sourcemaps: {
		deleteSourcemapsAfterUpload:
			process.env.NOVA_DEFER_SENTRY_UPLOAD !== "true",
	},

	/* Browser events POST to this same-origin path and the server forwards
	 * them to Sentry ingest, so ad-blockers can't drop them and the CSP
	 * `connect-src 'self'` already covers it. Lives under `/api` so the
	 * proxy's API short-circuit applies (no CSP assembly, no auth
	 * redirect); the path is allowlisted per-host in `lib/hostnames.ts`. */
	tunnelRoute: "/api/monitoring",
});
