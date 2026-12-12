# Dependency audit, 2026-12-11

One install covers four Dependabot patches based on `97979c17`. Main at
`caaa7ad2` had identical manifests. The two majors both affect HQ media and
the grouped update changes the build and browser checks that exercise them.

| Proposal | Reviewed head | Scope |
| --- | --- | --- |
| [#986](https://github.com/voidcraft-labs/commcare-nova/pull/986) | `ab916fe8d637d0151be910b4224be087e0bbad6c` | Cloud Storage 8.4.0 → 9.0.0 |
| [#987](https://github.com/voidcraft-labs/commcare-nova/pull/987) | `99b434d10dd5b9693f5f9c88b40da8e1689e75fb` | music-metadata 12.8.0 → 13.1.0 |
| [#990](https://github.com/voidcraft-labs/commcare-nova/pull/990) | `20ecea53b20471481d2c3999cee3245401aee0bd` | cross-spawn 7.0.6 → 7.1.2 |
| [#991](https://github.com/voidcraft-labs/commcare-nova/pull/991) | `fb4eac3947ef8c51ab377bf6b947edaa91d43ea3` | Weekly minor and patch group |

## Media and storage

[Storage 9](https://github.com/googleapis/google-cloud-node/blob/storage-v9.0.0/handwritten/storage/MIGRATION.md)
uses Gaxios (8.3.3 in this lock). Nova consumes object metadata and streams,
with no low-level header indexing or custom request field names to port.
Reads, create-only writes, recovery and the legacy source scan use the HTTP
status on errors. A transport code alone cannot establish absence or a
precondition conflict. File deletion still uses the SDK's `ignoreNotFound`.

Two issues appeared only with the real client.

- [StorageTransport](https://unpkg.com/@google-cloud/storage@9.0.0/build/esm/src/storage-transport.js)
  supplies `shouldRetry`, replacing the [Gaxios attempt check](https://unpkg.com/gaxios@8.3.3/build/esm/src/retry.js).
  A loopback server returning 503 received over 600 requests before the
  experiment was stopped. Nova now checks attempt count and elapsed time
  before delegating to the SDK's idempotency and transient-error decision.
  The outer upload budget stays in seconds and the Gaxios backoff uses
  milliseconds. The regression requires exactly four requests including the first.
- Multipart collects all chunks before sending. A file from HQ can reach
  1 GiB. Large-file staging uses [resumable uploads](https://unpkg.com/@google-cloud/storage@9.0.0/build/esm/src/resumable-upload.js)
  with 1 MiB chunks to bound the retry cache. Nova owns the upload timer
  because the resumable path in [File](https://unpkg.com/@google-cloud/storage@9.0.0/build/esm/src/file.js)
  omits the per-write timeout. Keep generation zero on creation, CRC32C,
  size and generation readback, and cleanup. Small in-memory uploads keep
  their single request. The local HTTP tests exercise a 308 continuation,
  404 versus 403 and a 412 replay that must match the reserved bytes.

The browser failures on #986 were separate. The trace showed that the
Project scope query on an icon bypassed the fixture. Match the seeded asset's
pathname in all three Results tests. The browser still uses the real library
and the suite still fails on any unexpected server error.

[Music metadata 13](https://github.com/Borewit/music-metadata/releases/tag/v13.0.0)
changes common tags and artist credits. Nova reads container, codec, tracks
and duration. [13.1](https://github.com/Borewit/music-metadata/releases/tag/v13.1.0)
improves Ogg duration lookup. Keep the bounded tokenizer and skip covers.
The six MP3 and MP4 files in the HQ media example passed directly and failed
in an esbuild bundle with `ParserFactory is not a constructor`. The package
marks all modules side-effect free. The proof build now retains the public
Node entry so [core](https://unpkg.com/music-metadata@13.1.0/lib/core.js)
and the parser factory initialize together. Next already loads this package
externally. The rebuilt reader accepted hq-media, hq-large-media and
starter-health without changing any expected verdict.

## Runtime, editor and tools

| Package and version | Consumer and decision |
| --- | --- |
| [ai](https://github.com/vercel/ai/blob/ai%407.1.1/packages/ai/CHANGELOG.md) 7.0.181 → 7.1.1, [@ai-sdk/react](https://unpkg.com/@ai-sdk/react@4.0.196/package.json) 4.0.186 → 4.0.196, [@ai-sdk/openai](https://unpkg.com/@ai-sdk/openai@4.0.130/CHANGELOG.md) 4.0.122 → 4.0.130 | #991 installed React's exact 7.1.1 under the adapter and left the architect on 7.0.181. The provider tool's input schema failed type checking. Promote the Dec 4 release already in the patch, with its gateway 4.0.163, provider 4.0.40 and provider-utils 5.0.88. This clears the five-day cooldown and shares one ai with workflow 1.0.70 under the existing override. Keep Responses, deferred tools, persisted step limits and Postgres resume. Larger Responses events and synchronous regenerate status come through the adapters. No speech aliases, generic MCP client tool dispatch, automatic stream replay or new experimental transports are needed. No prompt or tool schema changes. |
| [Better Auth](https://github.com/better-auth/better-auth/releases/tag/v1.7.29), @better-auth/{api-key,cimd,core,mcp,oauth-provider} 1.7.28 → [1.7.30](https://github.com/better-auth/better-auth/releases/tag/v1.7.30) | Align plugin peers for auth and migrations. No Nova code consumes either newly nullable verification write result. The Node metadata connection failure fix and stricter OAuth key checks apply through the existing discovery and MCP adapters. Keep Google sign-in and static Project roles. |
| [@google-cloud/cloud-sql-connector](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/releases/tag/v1.13.1) 1.13.0 → 1.13.1 | Published fetcher changes its version identifier. The IAM pool's connector options and cleanup stay the same. |
| [Next](https://github.com/vercel/next.js/releases/tag/v16.5.0) 16.4.6 → 16.5.0, [@types/react](https://www.npmjs.com/package/@types/react/v/19.3.3) 19.3.1 → 19.3.3 | App Router's compiled React moves from 278794d7 to 89d7b2b4. Vitest and component peers still use 19.3.1. Align the types override. No directory-input workaround to remove. Keep the Node proxy, standalone packaging, external media parsers and streaming routes. Exercise the image, auth, SSE and browser lanes. |
| [Fumadocs core](https://github.com/fuma-nama/fumadocs/blob/main/packages/core/CHANGELOG.md) and [UI](https://github.com/fuma-nama/fumadocs/blob/main/packages/radix-ui/CHANGELOG.md) 16.19.7 → 16.19.11, [MDX](https://github.com/fuma-nama/fumadocs/blob/main/packages/mdx/CHANGELOG.md) 15.6.4 → 15.6.6 | Postinstall regenerates deterministic collections. Relative links retain queries and fragments. Docs search gets the viewport fixes. Nova uses neither the removed zoom CSS export nor the deprecated rmiz prop. Changed viewer translation keys do not overlap our overrides. |
| [@lezer/common](https://github.com/lezer-parser/common/compare/1.5.6...1.5.7) 1.5.6 → 1.5.7, [lr](https://github.com/lezer-parser/lr/compare/1.4.12...1.4.13) 1.4.12 → 1.4.13, [@uiw/react-codemirror and themes](https://github.com/uiwjs/react-codemirror/releases/tag/v4.25.14) 4.25.13 → 4.25.14 | Balanced repeat contexts and input resets change inside the parser. Keep generated XPath grammar and editor extensions. The UIW module entry points consumed by Nova retain their APIs. |
| [@radix-ui/react-dropdown-menu](https://github.com/radix-ui/primitives/blob/main/packages/react/dropdown-menu/CHANGELOG.md) 2.2.1 → 2.2.4, [popover](https://github.com/radix-ui/primitives/blob/main/packages/react/popover/CHANGELOG.md) 1.3.1 → 1.3.4, [use-controllable-state](https://github.com/radix-ui/primitives/blob/main/packages/react/use-controllable-state/CHANGELOG.md) 1.3.0 → 1.3.3 | Tiptap menus inherit flipped submenu click and modal hiding fixes. The reasoning panel still uses controlled state. Warning plumbing moved to Radix utilities. |
| [@tanstack/react-virtual](https://github.com/TanStack/virtual/releases/tag/%40tanstack%2Freact-virtual%403.14.32) 3.14.28 → 3.14.32, virtual-core 3.19.13 → 3.19.17 | Preview and list measurement inherit WebKit wheel correction and recycled element tracking. Keep stable keys and measureElement. No custom initial offset calculation needed. |
| [@iconify/react](https://www.npmjs.com/package/@iconify/react/v/6.0.5) 6.0.4 → 6.0.5, [@iconify-icons/tabler](https://www.npmjs.com/package/@iconify-icons/tabler/v/2.0.12) 2.0.9 → 2.0.12 | Check icon alias resolution and per-icon subpath exports. Keep local icon objects and existing names. |
| [shadcn](https://github.com/shadcn-ui/ui/releases/tag/shadcn%404.24.1) 4.23.1 → 4.24.1, [tailwind-merge](https://github.com/dcastil/tailwind-merge/compare/v3.7.1...v3.7.3) 3.7.1 → 3.7.3 | globals.css consumes the CSS entry. CLI rewriting changes need no component regeneration. The shared cn helper inherits numeric grid and containment conflict handling. |
| [Immer](https://github.com/immerjs/immer/releases/tag/v11.2.14) 11.2.10 → 11.2.14 | Draft updates on large frozen arrays benefit in the document reducer. Keep current freezing, patches and undo semantics. |
| [domutils](https://github.com/fb55/domutils/releases/tag/v4.1.2) 4.0.2 → 4.1.2 | Replace the deprecated getText assertion with textContent for a form namespace. Nova walks XML nodes and writes its own wire spellings. The underlying HTML serializer's entity changes do not define those spellings. |
| [Mammoth](https://github.com/mwilliamson/mammoth.js/blob/master/NEWS) 1.13.0 → 1.13.1, [markdown-to-jsx](https://github.com/quantizor/markdown-to-jsx/releases/tag/markdown-to-jsx%409.11.0) 9.10.6 → 9.11.0 | Office extraction uses the isolated HTML conversion path, so the XML diagnostic applies and Mammoth's Markdown writer is unused. Keep Nova's raw HTML restrictions alongside the renderer's stricter parsing and URL handling. |
| [Undici](https://github.com/nodejs/undici/releases/tag/v8.14.1) 8.13.1 → 8.14.1 | Use the transport fixes through the dedicated OpenAI Agent and proof dispatchers. Keep signal and header/body deadlines. Nova adds no cache, redirect or proxy interceptors. Workflow's 7.30.2 and Node's built-in 7.29.1 remain separate. |
| [Biome](https://github.com/biomejs/biome/releases/tag/%40biomejs%2Fbiome%402.6.10) 2.6.9 → 2.6.10, [Lefthook](https://github.com/evilmartians/lefthook/releases/tag/v2.3.0) 2.2.2 → 2.3.1 | Remove four obsolete React hook suppressions on keyboard handlers and accept the selector indentation change. The 81 informational useTemplate suggestions are unsafe style rewrites outside this update. Retain all lint and hook gates. |
| [Playwright](https://github.com/microsoft/playwright/releases/tag/v1.65.2) 1.65.1 → 1.65.2, [Vitest](https://github.com/vitest-dev/vitest/releases/tag/v5.1.2) 5.1.1 → 5.1.2 | Playwright bundles security updates with the same browser revisions. Vitest improves setup errors and project diagnostics. Keep the unit and Postgres split, native browser checks and resource teardown. |

## Security and scope

- [cross-spawn](https://github.com/moxystudio/node-cross-spawn/releases/tag/v7.1.2)
  reaches the MCP clients and execa via shadcn. The one resolution covers the
  Windows quoting fixes and batch path correction. Nova runs no direct spawn
  calls through this package.
- Beyond the bot patches and SDK alignment, three lock entries use the first
  compatible security fixes. [minimatch](https://github.com/advisories/GHSA-3924-r96c-gp9w)
  11.0.9 → 11.0.10 (Nov 30) fixes cache accounting for glob under Sentry
  and Testcontainers and for shadcn via ts-morph. readdir-glob's 5.1.9 is
  outside the affected range. [ws](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)
  8.21.3 → 8.23.0 and 7.5.13 → 7.5.14 (Nov 12) cap pending automatic
  pong replies for happy-dom and both profiler paths. All three fit the
  parents' ranges, engines and peers. No new override or install script.
- Strict npm ci on Node 24.21.0 and npm 12.0.2 ran the profiler hash checks
  and MDX generation. The production audit returned zero findings. The full
  audit reports two entries for [one Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
  under agent-react-devtools 0.4.0. Its range ^3.24.0 admits the nested
  3.25.76 and excludes the 4.6.6 fix. Nova's own Zod is already on 4.6.7.
  Keep both audited profiler pins and their hardening intact.
