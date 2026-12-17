# Dependency audit, 2026-12-16

The four proposals share base a53a919e. The manifests on 3970515a were
identical. One build exercises the docs compiler, Motion, Next and Sentry
together. The Android workflow also installs this same lock for emulator runs.

| PR | Reviewed head | Scope |
| --- | --- | --- |
| [#1013](https://github.com/voidcraft-labs/commcare-nova/pull/1013) | 377f0c2ce9687bde6ab5c0ff878374273a03ac56 | Android setup actions |
| [#1014](https://github.com/voidcraft-labs/commcare-nova/pull/1014) | 9f400f311c82aa317dfb6d5cb7e05aed299b0a0b | 33 routine updates |
| [#1015](https://github.com/voidcraft-labs/commcare-nova/pull/1015) | a6fe794341ae18146d04e28f1150eb16fb3eb0b0 | Motion 14.14.0 → 15.0.2 |
| [#1016](https://github.com/voidcraft-labs/commcare-nova/pull/1016) | d20bf124506e30e6034843cc3f906869777619b5 | Fumadocs MDX 15.6.6 → 16.0.1 |

Compared the installed old and new code, declarations, exports, engine and
peer changes against Nova's consumers. Node 24.21.0, npm 12.0.2, the install
policy, overrides, React and profiler pins stay fixed. The only proposed
resolutions omitted are four nested Motion 14 entries under fumadocs-ui.
That dependency disappeared in the grouped update. npm finds no consumer
for them. Additional resolutions for two advisories are listed below.

## Documentation and production build

- [Fumadocs MDX 16](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs-mdx@16.0.0)
  removes the CLI. Reproduced the exit 127 on a clean install. Its Next
  plugin compiles the macro in lib/docs/source.ts with the default TS match.
  Global options keep the component map and code themes. Removed generation
  from install and both Playwright build paths. The server awaits each
  page's body and contents together. Metadata remains immediately available.
  Processed Markdown is on by default. Exercise the same page through the
  search index, rendered table and served Markdown. Keep dynamic HTML for
  per-request nonces. [Core and UI 16.19.11 → 16.20.1](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs@16.20.0)
  support lazy structured data and smaller search exports. Keep staticGET
  paired with useStaticSearch and the existing explicit page titles.
- [Next 16.5.0 → 16.5.1](https://github.com/vercel/next.js/releases/tag/v16.5.1)
  backports tracing installation and Go route packaging fixes. Nova ships
  standalone Node, with its existing proxy and no Go handlers. Vendored
  React code is unchanged. CI checks the image and browser bundle separately
  from the installed React used by component peers.
- [Sentry 11.11.0 → 11.24.0](https://github.com/getsentry/sentry-javascript/releases/tag/11.24.0)
  and [CLI 0.45.0 → 0.50.0](https://github.com/getsentry/toolkit/releases).
  The [map decision](https://unpkg.com/@sentry/nextjs@11.24.0/build/cjs/config/sourceMapOptions.js)
  checks delete === false to generate maps without credentials. The old
  deletion flag alone misses that branch. Explicitly defer upload and
  deletion for scripts/build-app.mjs. Verified productionBrowserSourceMaps
  and Turbopack debugIds together on the resolved deferred config. The CLI
  still takes release create with project, a directory and comma-separated
  ignore patterns per upload, then release finalize. Preserve the manifest
  exclusions, frame rewrite and removal from the standalone tree.
- The [new tunnel](https://unpkg.com/@sentry/nextjs@11.24.0/build/cjs/server/serveTunnel.js)
  can answer before the application. Replace deprecated tunnelRoute with
  the shared browser path, serveTunnelIntegration with intercept off, and
  the SDK's [POST handler](https://unpkg.com/@sentry/nextjs@11.24.0/build/cjs/tunnel/index.js).
  The proxy owns host routing and the SDK uses the existing server DSN.
  Local smoke sends a destination-free envelope, which the SDK rejects on
  app and docs. The MCP host must return 404. No Sentry delivery is needed.

## Builder and Preview

- [Motion 15](https://github.com/motiondivision/motion/blob/v15.0.2/CHANGELOG.md)
  brings adaptive acceleration, lazy drag and layout, initial opacity
  rounding and inert exiting nodes. Nova uses motion/react HTML components,
  presence, motion values and motion.create. No animated SVG geometry,
  path spacing or Reorder migration. Keep ModuleActions' presence check
  because the focus lookup must identify the new row even while an inert
  copy remains. No synchronous feature preload required for Atlaskit drag.
- [Pragmatic drag and drop 4.0.0 → 4.0.1](https://unpkg.com/@atlaskit/pragmatic-drag-and-drop@4.0.1/CHANGELOG.md)
  also recognizes testing alongside test. No change to native element
  adapters. [React Virtual 3.14.32 → 3.14.34](https://github.com/TanStack/virtual/releases/tag/@tanstack/react-virtual@3.14.34)
  brings [core 3.19.17 → 3.20.0](https://github.com/TanStack/virtual/releases/tag/@tanstack/virtual-core@3.20.0).
  VirtualFormList benefits from size corrections for remounted rows and
  clamped scroll positions via measureElement. Its vertical element scroller
  needs neither RTL window offsets nor command completion callbacks.
- [Tiptap 3.32.3 → 3.35.2](https://github.com/ueberdosis/tiptap/compare/v3.32.3...v3.35.2)
  aligns core, React, PM, starter kit, image, link, list, mention, subscript,
  superscript, table, cell, header, row and suggestion. Mention's exact
  suggestion peer resolves within the existing root range. Core input rules,
  whole-selection mark clearing, Android deletion, blockquote backspace and
  ordered-list handling improve through the existing editors. React, link,
  suggestion and table implementations are unchanged. Keep the prose codec
  and existing Markdown adapter. No Yjs collaboration provider is in use.
- [Tabler 2.0.12 → 2.0.13](https://www.npmjs.com/package/@iconify-icons/tabler/v/2.0.13)
  expands the icon exports. Keep named imports and current artwork.
  [Maps declarations 3.66.9 → 3.67.1](https://unpkg.com/@types/google.maps@3.67.1/index.d.ts)
  refine marker and center accessors and add Places and analytics types.
  Map pickers still type-check. The script loader is unchanged.
  [Noble hashes 2.4.0 → 2.5.0](https://github.com/paulmillr/noble-hashes/releases/tag/2.5.0)
  optimizes SHA-256 behind the same byte and hex APIs used for lookup uploads.
  TypeScript 7 exceeds the new 5.7 minimum.

## Chat, integrations and tooling

- [AI 7.1.1 → 7.1.4](https://github.com/vercel/ai/releases/tag/ai@7.1.3),
  [React SDK 4.0.196 → 4.0.200](https://unpkg.com/@ai-sdk/react@4.0.200/CHANGELOG.md)
  and [OpenAI 4.0.130 → 4.0.133](https://unpkg.com/@ai-sdk/openai@4.0.133/CHANGELOG.md)
  share one AI version including the workflow transport override.
  Firefox disconnect recognition benefits chat. The OpenAI Responses changes
  remove assertions without changing serialization. Summary and exchange
  helpers don't replace the provider's compaction item, durable history or
  per-request ledger. Gateway and the SDK's MCP client are separate from
  Nova's direct provider and server. Keep the schemas and model context.
  Test the actual adapter against a loopback peer without paid calls.
- [MCP server](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/@modelcontextprotocol/server@2.5.0),
  core and [client](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/@modelcontextprotocol/client@2.5.0)
  2.4.0 → 2.5.0. Nova supplies explicit text content so the new fallback for
  structured-only results does not duplicate output. No x-mcp-header
  arguments. Keep tracing extensions off to avoid additional propagation
  and spans. Exercise served schemas with the in-memory client.
- [KMS 6.3.0 → 6.5.0](https://github.com/googleapis/google-cloud-node/compare/kms-v6.3.0...kms-v6.5.0)
  regenerates protos and lowers request logging to debug. Encryption and the
  seed use unchanged encrypt and decrypt contracts.
  [Google Auth 11.3.4 → 11.4.0](https://github.com/googleapis/google-cloud-node/releases/tag/google-auth-library-v11.4.0)
  clarifies API key universe selection in declarations. The auth probe uses
  GoogleAuth and the storage HTTP test uses PassThroughClient.
- [music-metadata 13.1.0 → 13.2.1](https://github.com/Borewit/music-metadata/releases/tag/v13.2.0)
  changes tag mapping and writing, adds AVI reads and removes content-type.
  Nova reads format information through parseFromTokenizer on the public
  Node entry. Keep the admitted file types and bundled reader boundary.
- [Node types 24.19.4 → 24.19.5](https://unpkg.com/@types/node@24.19.5/module.d.ts)
  allow null in source map arrays. Nova delegates decoding to Sentry.
  [Lefthook 2.3.1 → 2.3.2](https://github.com/evilmartians/lefthook/releases/tag/v2.3.2)
  improves path matching and output. Keep the same staged and push checks.
- [setup-java 5 → 6](https://github.com/actions/setup-java/releases/tag/v6.0.0)
  keeps Temurin 17 and explicitly enables compiler annotations now that
  matching is opt-in. [setup-android 3 → 4](https://github.com/android-actions/setup-android/releases/tag/v4.0.0)
  uses Node 24 and command-line tools 22. Both package lists already name
  current platforms, without the retired tools package. The manual Android
  workflow is separate from pull request CI.

## Lockfile and checks

- [Vite 8.3.5 → 8.3.7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
  (November 9) is the first fixed patch for Vitest's peer. Use its minimum
  Rolldown 1.2.14 → 1.2.18 (November 9) with matching native bindings and
  exact OXC types 0.154.0 → 0.156.0 (October 27), and PostCSS 8.5.28 →
  8.5.32 (October 26) with Nano ID 3.3.18 → 3.3.20 (October 5).
  All fit existing overrides and peer ranges.
- [semver 7.8.5 → 7.8.6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
  (November 2) fixes range parsing in Sharp's nested copy under its existing
  caret range. The root stays on 6.3.2. No new overrides or install scripts.
- Strict npm ci, npm ls --all and production audit passed. Full audit reports
  [Zod](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) 3.25.76 and its
  parent agent-react-devtools 0.4.0. Its ^3.24.0 cannot take the fixed 4.x.
  The audited development pin and hardening stay intact. Nova uses 4.6.7.
- The earlier grouped, Motion and actions jobs timed out reviewing HQ changes
  near the byte cap on a53a919e. The latter two also saw a corpus setup or
  Postgres journey timeout. Main has since landed large-app improvements
  starting with [#1017](https://github.com/voidcraft-labs/commcare-nova/pull/1017).
  The focused run including the cap and corpus passed without changing a
  timeout. The Postgres journey, production image, browser and PR proof lane
  remain part of the hosted gate.
