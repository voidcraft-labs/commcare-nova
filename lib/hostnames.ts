/**
 * Hostname routing contract.
 *
 * Three hostnames map to the same Cloud Run service; middleware enforces
 * a per-host path allowlist so the MCP subdomain only serves MCP routes
 * and the docs subdomain only serves docs. Everything off-allowlist 404s.
 *
 * Unknown hostnames are denied in production except for the exact startup
 * probe path. Development keeps its localhost affordances in `proxy.ts`.
 * Keeping the probe path here gives proxy policy and its structural tests one
 * spelling without widening any public hostname's allowlist.
 */

export const HOSTNAMES = {
	main: "commcare.app",
	mcp: "mcp.commcare.app",
	docs: "docs.commcare.app",
} as const;

export type Hostname = (typeof HOSTNAMES)[keyof typeof HOSTNAMES];

/** Exact path Cloud Run's instance-local startup probe may request. */
export const STARTUP_PROBE_PATH = "/warmup";

/**
 * Origin + URL constants OAuth and MCP URL construction reference:
 *
 *   - `AS_ORIGIN` — the authorization server origin. In prod this is
 *     the main host (`https://commcare.app`); it's where the bare AS
 *     metadata aliases live for clients that probe the origin directly.
 *   - `AS_ISSUER` — Better Auth's canonical issuer. The auth handler
 *     lives under `/api/auth`, and Better Auth signs OAuth access tokens
 *     with that pathful base URL as `iss`. Protected-resource metadata
 *     advertises this exact issuer, never just AS_ORIGIN.
 *   - `MCP_RESOURCE_URL` — the actual MCP endpoint URL. In prod this is
 *     `https://mcp.commcare.app/mcp`; in local dev it is the direct Next
 *     route `http://localhost:3000/api/mcp`. MCP clients send this as
 *     the OAuth `resource` value and it appears as `aud` on MCP-minted
 *     tokens.
 *
 * In dev all collapse to `BETTER_AUTH_URL` (typically
 * `http://localhost:3000`) for the origin half, while the MCP resource
 * path stays `/api/mcp` because local smoke tests hit the Next.js route
 * directly rather than the production `/mcp` rewrite.
 *
 * Derived from env + HOSTNAMES so every code path (the route handler's
 * protected-request handler, `oauthProvider`'s protected resources, the
 * protected-resource metadata route) reads a single source of truth
 * instead of constructing URL strings that drift from BETTER_AUTH_URL
 * or the externally reachable MCP path.
 */
const isDev = process.env.NODE_ENV === "development";
// Browser bundles also read the public hostname constants. In production
// they have no need for the development server's environment.
const devOrigin = isDev
	? (process.env.BETTER_AUTH_URL ?? "http://localhost:3000")
	: undefined;

export const AS_ORIGIN = devOrigin ?? `https://${HOSTNAMES.main}`;
/** Prefix of a Project-authorized submitted Preview attachment address. */
export function previewAttachmentPath(appId: string): string {
	return `/api/apps/${encodeURIComponent(appId)}/attachments/`;
}

export function previewAttachmentUrlPrefix(
	appId: string,
	origin = AS_ORIGIN,
): string {
	return origin + previewAttachmentPath(appId);
}

export const AS_ISSUER = `${AS_ORIGIN}/api/auth`;
export const MCP_RESOURCE_ORIGIN = devOrigin ?? `https://${HOSTNAMES.mcp}`;

/**
 * Path component of the MCP resource URL, extracted as a constant so
 * `MCP_RESOURCE_METADATA_URL` below can interpolate it directly rather
 * than parsing it back out of `MCP_RESOURCE_URL`. Manual URL surgery
 * (slice, regex strip) in an auth context is exactly the kind of code
 * that drifts wrong under refactor.
 *
 * The dev/prod split tracks the client-visible wire path:
 * `mcp.commcare.app/mcp` in production, `localhost:3000/api/mcp` in
 * dev (no proxy rewrite locally). This value flows into
 * `MCP_RESOURCE_URL` (the OAuth `resource` parameter clients send,
 * also the `aud` claim on AS-minted access tokens) and the
 * protected-resource metadata URL below; the route shim's internal
 * basePath plumbing is independent of this path.
 */
export const MCP_RESOURCE_PATH = isDev ? "/api/mcp" : "/mcp";

export const MCP_RESOURCE_URL = `${MCP_RESOURCE_ORIGIN}${MCP_RESOURCE_PATH}`;

/**
 * Build a URL to a docs page from app surfaces (settings cards,
 * error states, "Learn more" links). In production the docs live on
 * their own subdomain (`docs.commcare.app`); in dev they're served
 * by the same Next process under `/docs/...` since there's no
 * subdomain locally. The helper picks the right shape per
 * environment so links don't hardcode the production URL while
 * developers are running against localhost.
 *
 * Distinct from `DOCS_BASE_URL` in `lib/docs/source.ts`, which feeds
 * fumadocs's internal sidebar/nav generation — that constant is
 * relative-path-only and lives inside the docs subtree.
 *
 * `slug` should start with `/`, e.g. `/mcp/api-keys`.
 */
export function docsLink(slug: string): string {
	if (isDev) return `/docs${slug}`;
	return `https://${HOSTNAMES.docs}${slug}`;
}

/**
 * RFC 9728 protected-resource metadata URL — the value the MCP route's
 * `WWW-Authenticate` headers point at, so an OAuth client receiving a
 * 401 can follow it back to the AS metadata. Shape matches the upstream
 * `@better-auth/oauth-provider` so a revoked-consent 401 is
 * byte-identical to a signature-failure 401 and Claude Code's
 * auto-discovery flow doesn't have to branch on which path produced it.
 */
export const MCP_RESOURCE_METADATA_URL = `${MCP_RESOURCE_ORIGIN}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`;

/**
 * Path prefixes each hostname is allowed to serve. Matching is segment-anchored:
 * an entry `/foo` grants `/foo` exactly and any `/foo/...` subpath, but never
 * `/foobar`. The exception is `/`, which matches only the root page so it
 * doesn't act as a wildcard for an entire host.
 *
 * This is a security boundary — every entry widens the externally reachable
 * surface area on its host. Add with care.
 *
 * Declared with `satisfies` so each host's prefix tuple keeps its literal-string
 * element types — the `Record<Hostname, readonly string[]>` constraint is
 * enforced without widening the value type.
 */
export const HOSTNAME_ALLOWLIST = {
	[HOSTNAMES.main]: [
		"/",
		"/api/apps",
		"/api/android-preview",
		"/api/auth",
		"/api/chat",
		"/api/compile",
		"/api/commcare",
		"/api/design-sessions",
		"/api/log",
		"/api/media",
		/* Sentry browser-event tunnel (`tunnelRoute` in next.config.ts) — not a
		 * route handler; a Next rewrite forwards the POST to Sentry ingest. */
		"/api/monitoring",
		"/api/projects",
		"/api/user",
		"/api/admin",
		"/.well-known/assetlinks.json",
		"/.well-known/oauth-authorization-server",
		"/.well-known/openid-configuration",
		"/android-preview/open",
		"/android-preview/authorize",
		"/android-preview/start",
		"/android-preview/finish",
		"/accept-invitation",
		"/admin",
		"/build",
		/* Where a failed OAuth authorize request lands. Segment-anchored like
		 * every entry, so `/connection-issue/...` clears this gate too; no page
		 * lives there, and the proxy's signed-out exemption is exact-match. */
		"/connection-issue",
		"/consent",
		"/project",
		"/settings",
		"/sign-in",
		"/_next",
		"/favicon",
	],
	[HOSTNAMES.mcp]: [
		"/mcp",
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-protected-resource/mcp",
	],
	/* The docs host serves docs content at the root, so the proxy rewrites
	 * every wire path to the internal `/docs/[[...slug]]` route — the
	 * docs allowlist enumerates only the framework + search-API paths
	 * that bypass the rewrite. Page-path coverage is the proxy's job.
	 * `/api/monitoring` is the Sentry browser-event tunnel — docs pages
	 * load the client SDK too, and the tunnel POST is same-origin. */
	[HOSTNAMES.docs]: ["/api/search", "/api/monitoring", "/_next", "/favicon"],
} as const satisfies Record<Hostname, readonly string[]>;

/** Normalize the Host header: lowercase, strip trailing dot, strip :80 / :443. */
export function normalizeHost(raw: string | null): string {
	if (!raw) return "";
	let host = raw.toLowerCase().trim();
	host = host.replace(/:(80|443)$/, "");
	if (host.endsWith(".")) host = host.slice(0, -1);
	return host;
}

/**
 * All hostnames this service knows about, built from `HOSTNAMES` so the set
 * cannot drift from the typed source of truth. Declared as `Set<string>` —
 * `Set.prototype.has` requires its argument to match the element type, so a
 * narrow `Set<Hostname>` would refuse arbitrary string input from the wire.
 * The narrowing happens one level up, inside `isKnownHostname`.
 */
const KNOWN_HOSTNAMES: ReadonlySet<string> = new Set(Object.values(HOSTNAMES));

/** Type predicate: true iff `host` is one of the known hostnames. */
function isKnownHostname(host: string): host is Hostname {
	return KNOWN_HOSTNAMES.has(host);
}

/** A loopback origin enabled explicitly for a signed local proof run. */
export const ANDROID_PREVIEW_LOCAL_COOKIE = "novaAndroidPreview";
export const ANDROID_PREVIEW_COOKIE = `__Host-${ANDROID_PREVIEW_LOCAL_COOKIE}`;

export function isExplicitLocalHarnessHost(host: string): boolean {
	if (process.env.NOVA_ALLOW_LOCALHOST_HOSTS !== "1") return false;
	const match = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?$/.exec(
		host,
	);
	if (!match) return false;
	const port = match[1];
	if (port === undefined) return true;
	const numericPort = Number(port);
	return numericPort >= 1 && numericPort <= 65_535;
}

/** Classify a normalized host to a known hostname, or `null` if unknown. */
export function classifyHost(host: string): Hostname | null {
	return isKnownHostname(host) ? host : null;
}

/**
 * True if `path` is allowed on `host`. Matching is anchored at path-segment
 * boundaries — `/admin` allows `/admin` and `/admin/users` but NOT `/admins`,
 * because the allowlist is a security boundary and substring matches would
 * leak future routes that happen to share a prefix.
 */
export function isPathAllowedOnHost(host: Hostname, path: string): boolean {
	return HOSTNAME_ALLOWLIST[host].some((prefix) =>
		prefix === "/"
			? path === "/"
			: path === prefix || path.startsWith(`${prefix}/`),
	);
}

/**
 * Per-host pre-built set of exact-match allowlist entries used by hosts that
 * cannot use the prefix-based matcher (the MCP host: `/mcp/foo` would match
 * a `/mcp` prefix and fall through to a non-existent page, leaking past the
 * security-boundary 404 contract).
 */
const HOSTNAME_EXACT_ALLOWLIST: Record<Hostname, ReadonlySet<string>> = {
	[HOSTNAMES.main]: new Set(HOSTNAME_ALLOWLIST[HOSTNAMES.main]),
	[HOSTNAMES.mcp]: new Set(HOSTNAME_ALLOWLIST[HOSTNAMES.mcp]),
	[HOSTNAMES.docs]: new Set(HOSTNAME_ALLOWLIST[HOSTNAMES.docs]),
};

/**
 * True if `path` exactly equals an allowlist entry on `host`. Counterpart
 * to `isPathAllowedOnHost`'s prefix matcher — used where prefix matching
 * would over-match (e.g. the MCP host's `/mcp` entry must NOT grant
 * `/mcp/foo`).
 */
export function isPathAllowedExactOnHost(
	host: Hostname,
	path: string,
): boolean {
	return HOSTNAME_EXACT_ALLOWLIST[host].has(path);
}
