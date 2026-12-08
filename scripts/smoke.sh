#!/usr/bin/env bash
#
# Local + CI smoke runner.
#
# Stands up the hermetic stack the Playwright smoke suite needs and runs it:
#   1. local Postgres (the case store) via docker compose + Kysely migrations,
#   2. seeds a user/session/apps into that Postgres,
#   3. runs Playwright, which builds + starts the production server pointed at it.
#
# No real GCP project, no prod credentials, no LLM spend. Extra args are passed
# through to Playwright, e.g.:
#   scripts/smoke.sh --project=public          # public checks only
#   scripts/smoke.sh e2e/tests/app/authed.spec.ts  # one file
#
# Requires: docker.
set -euo pipefail
cd "$(dirname "$0")/.."

# ── Smoke env ────────────────────────────────────────────────────────
# A throwaway secret — the seed signs the session cookie with it and the server
# verifies with the same value. NEVER reuse the production secret here.
export GOOGLE_CLOUD_PROJECT="${GOOGLE_CLOUD_PROJECT:-demo-test}"
export BETTER_AUTH_SECRET="${BETTER_AUTH_SECRET:-smoke-test-secret-do-not-use-in-prod}"
export BETTER_AUTH_URL="${BETTER_AUTH_URL:-http://localhost:3000}"
export SMOKE_BASE_URL="${SMOKE_BASE_URL:-http://localhost:3000}"
# Tell playwright.config to manage its own server (vs `test:smoke:url`, which
# probes an already-running server and sets no flag).
export SMOKE_MANAGE_SERVER=1
# Dummy OAuth creds: the suite never calls Google. sign-in/social only needs a
# non-empty client id to build the consent URL.
export GOOGLE_CLIENT_ID="${GOOGLE_CLIENT_ID:-smoke-dummy.apps.googleusercontent.com}"
export GOOGLE_CLIENT_SECRET="${GOOGLE_CLIENT_SECRET:-smoke-dummy-secret}"
export NOVA_MEDIA_BUCKET="${NOVA_MEDIA_BUCKET:-demo-test-multimedia}"
# Don't probe the GCE metadata server: the credential-free smoke env isn't on
# GCP, so google-auth (pulled in by the KMS / GCS clients) would emit a noisy
# MetadataLookupWarning. `none` skips the probe entirely (keeps the logs clean).
export METADATA_SERVER_DETECTION="${METADATA_SERVER_DETECTION:-none}"
# Keep the smoke logs clean: opt out of Next.js's anonymous CLI telemetry so the
# webServer's `next build` doesn't print its telemetry notice. Playwright merges
# this process env into the server it spawns (playwright.config.ts `webServer`).
export NEXT_TELEMETRY_DISABLED="${NEXT_TELEMETRY_DISABLED:-1}"
# Pin 127.0.0.1, not `localhost`: on Linux CI runners `localhost` resolves to
# ::1 first, where the compose-published port (IPv4 only) isn't reachable —
# the migrate runner / the app get "connection reset by peer" on [::1]:5432.
# The suite owns `nova_smoke`, NOT the `nova_cases` database `npm run dev` uses.
# Two reasons, both load-bearing: a smoke run would otherwise delete a
# developer's local apps, and it can no longer clean up after itself anyway —
# `app_change_fold_baselines` rows are immutable by design and RESTRICT their
# Project's delete, so once any seeded app has folded, a reused database can
# never be returned to a seedable state. Recreating it each run is what CI's
# fresh volume already gives us.
export NOVA_DB_LOCAL_URL="${NOVA_DB_LOCAL_URL:-postgres://nova:nova@127.0.0.1:5432/nova_smoke?sslmode=disable}"

# Explicit lanes have useful defaults while preserving an explicit project filter.
if [ -n "${SMOKE_LANE:-}" ]; then
  smoke_has_project=0
  for smoke_arg in "$@"; do
    case "$smoke_arg" in --project|--project=*) smoke_has_project=1 ;; esac
  done
  if [ "$smoke_has_project" = 0 ]; then
    if [ "$SMOKE_LANE" = browser ]; then
      set -- "$@" --project=browser
    else
      set -- "$@" --project=public --project=authed --project=multiplayer
    fi
  fi
fi

# Discover and validate the exact selection before starting any database.
# Playwright's JSON reporter writes a load failure (a spec that throws on import,
# such as one reaching a `server-only` module) into the report on stdout, which
# the manifest captures, so print the report's errors before failing.
smoke_list() {
  local smoke_list_out="$1"
  shift
  if ! node_modules/.bin/playwright test ${@+"$@"} --list --reporter=json,./scripts/ci/smoke-discovery-reporter.ts > "$smoke_list_out"; then
    echo "[smoke] Playwright could not list the selected tests:" >&2
    node -e '
      const fs = require("node:fs");
      let report;
      try { report = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
      catch { process.stderr.write(fs.readFileSync(process.argv[1], "utf8")); process.exit(0); }
      for (const error of report.errors ?? []) {
        const at = error.location ? `${error.location.file}:${error.location.line}\n` : "";
        process.stderr.write(`${at}${error.stack ?? error.message}\n\n`);
      }
    ' "$smoke_list_out"
    return 1
  fi
}
smoke_discovery_dir="$(mktemp -d "${TMPDIR:-/tmp}/nova-smoke-discovery.XXXXXX")"
trap 'rm -rf "$smoke_discovery_dir"' EXIT
export NOVA_E2E_DISCOVERY_MANIFEST="$smoke_discovery_dir/tests.json"
smoke_discovery_args=("$@")
if [ -z "${SMOKE_LANE:-}" ]; then
  # Native sharding applies once within each lane. The parent discovers the
  # complete filtered selection so its lane list cannot apply the shard twice.
  smoke_discovery_args=()
  smoke_skip_arg=0
  for smoke_arg in "$@"; do
    if [ "$smoke_skip_arg" = 1 ]; then smoke_skip_arg=0; continue; fi
    case "$smoke_arg" in
      --shard) smoke_skip_arg=1 ;;
      --shard=*) ;;
      *) smoke_discovery_args+=("$smoke_arg") ;;
    esac
  done
fi
# The guarded array expansion also supports macOS Bash 3 with nounset and no args.
smoke_list "$NOVA_E2E_DISCOVERY_MANIFEST" ${smoke_discovery_args[@]+"${smoke_discovery_args[@]}"}
if [ -n "${SMOKE_PARTITION:-}" ]; then
  for smoke_arg in "$@"; do
    case "$smoke_arg" in
      --shard*|--test-list*)
        echo "[smoke] SMOKE_PARTITION cannot be combined with another partition filter." >&2
        exit 1
        ;;
    esac
  done
  smoke_complete_manifest="$smoke_discovery_dir/complete.json"
  cp "$NOVA_E2E_DISCOVERY_MANIFEST" "$smoke_complete_manifest"
  smoke_test_list="$smoke_discovery_dir/partition.txt"
  node_modules/.bin/tsx scripts/ci/smoke-partition.ts write "$smoke_complete_manifest" "$SMOKE_PARTITION" "$smoke_test_list"
  set -- "$@" --test-list "$smoke_test_list"
  smoke_list "$NOVA_E2E_DISCOVERY_MANIFEST" "$@"
  node_modules/.bin/tsx scripts/ci/smoke-partition.ts verify "$smoke_complete_manifest" "$SMOKE_PARTITION" "$NOVA_E2E_DISCOVERY_MANIFEST"
fi

node_modules/.bin/tsx scripts/ci/smoke-discovery.ts "$NOVA_E2E_DISCOVERY_MANIFEST" "$smoke_discovery_dir"
if [ ! -f "$smoke_discovery_dir/browser.txt" ] && [ ! -f "$smoke_discovery_dir/app.txt" ]; then
  echo "[smoke] native selection is empty; no fixtures or services needed."
  exit 0
fi

# Mixed local runs use the same explicit lanes as CI, one at a time on the
# developer's machine. They share only the unchanged production build.
if [ -z "${SMOKE_LANE:-}" ]; then
  smoke_reuse="${SMOKE_REUSE_BUILD:-0}"
  for smoke_lane in browser app; do
    if [ -f "$smoke_discovery_dir/$smoke_lane.txt" ]; then
      env -u SMOKE_PARTITION SMOKE_LANE="$smoke_lane" SMOKE_REUSE_BUILD="$smoke_reuse" \
        bash scripts/smoke.sh "$@" --test-list "$smoke_discovery_dir/$smoke_lane.txt"
      smoke_reuse=1
    fi
  done
  exit 0
fi

if [ "$SMOKE_LANE" = browser ]; then
  # The peers consume real production CSS, Next's emitted browser config and
  # the XPath worker. No Nova server, database or auth fixture is needed.
  if [ "${SMOKE_REUSE_BUILD:-0}" != 1 ]; then
    node_modules/.bin/fumadocs-mdx
    npm run build:xpath-worker
    node_modules/.bin/next build
  fi
  node_modules/.bin/playwright test "$@"
  exit 0
fi

# ── 1+2. Case-store Postgres (compose) + migrations ──────────────────
# Not `npm run db:dev` — that script hardcodes a `localhost` URL for the migrate
# step, which hits the ::1 trap above. Boot the container and migrate over the
# pinned IPv4 URL (already exported as NOVA_DB_LOCAL_URL, which the migrate
# runner reads) instead.
echo "[smoke] booting case-store Postgres…"
docker compose up -d --wait

# Recreate the suite's own database from scratch. The extensions come from the
# same init SQL compose runs for `nova_cases`; they are created by the
# superuser, since the migrate runner (a non-superuser) cannot CREATE EXTENSION.
case "$NOVA_DB_LOCAL_URL" in
  */nova_smoke*)
    echo "[smoke] recreating nova_smoke…"
    docker compose exec -T postgres psql -U nova -d postgres \
      -c "DROP DATABASE IF EXISTS nova_smoke WITH (FORCE);" \
      -c "CREATE DATABASE nova_smoke;" >/dev/null
    docker compose exec -T postgres psql -U nova -d nova_smoke \
      < lib/case-store/dev/init-extensions.sql >/dev/null
    ;;
  *)
    # An explicit NOVA_DB_LOCAL_URL means the caller chose the database; never
    # drop one this script did not create.
    echo "[smoke] using the caller's database; not recreating it."
    ;;
esac

# compose.yaml's healthcheck now probes over TCP, so the `--wait` above already
# guarantees Postgres accepts TCP queries. Keep a short retry as cheap insurance
# against any docker-proxy port-forward warmup; the migrate is idempotent.
echo "[smoke] applying case-store migrations…"
for attempt in $(seq 1 8); do
  if npm run db:migrate; then
    break
  fi
  if [ "$attempt" -eq 8 ]; then
    echo "[smoke] Postgres never became ready for TCP queries — giving up." >&2
    exit 1
  fi
  echo "[smoke] Postgres not ready yet (attempt $attempt/8); retrying in 2s…"
  sleep 2
done


node_modules/.bin/tsx --conditions=react-server e2e/seed.ts
node_modules/.bin/playwright test "$@"
