#!/usr/bin/env bash
# Bundle+redeploy ceremony: SDEP stages mapped onto Workers Versions.
#
#   stage     wrangler versions upload   (new version, NOT deployed)
#   practice  curl the version preview URL (health/list/create checks)
#   promote   wrangler versions deploy <version-id>@100%
#   big-hook  wrangler rollback [version-id]
#   status    wrangler versions list / deployments list
#
# Dry-run by default: prints the exact commands. Pass --execute to run
# them. Wrangler is unverified in the build environment and no live
# run has happened: live bundle+redeploy is pending truth 30
# (docs/dynamic-worker-loader.design.md). The programmatic alternative
# to wrangler is the Cloudflare Workers Scripts/Versions API with an
# API token (upload version, deploy version, rollback) — same mapping.
set -euo pipefail
cd "$(dirname "$0")"

CONFIG="${WRANGLER_CONFIG:-wrangler.bundled.toml}"
EXECUTE=0
ARGS=()
for arg in "$@"; do
  if [ "$arg" = "--execute" ]; then EXECUTE=1; else ARGS+=("$arg"); fi
done
CMD="${ARGS[0]:-help}"

run() {
  echo "+ $*"
  if [ "$EXECUTE" = "1" ]; then "$@"; else echo "  (dry-run; pass --execute to run)"; fi
}

case "$CMD" in
  stage)
    # Uploads a new version without deploying it; wrangler prints the
    # version ID and a preview URL for the practice performance.
    run npx wrangler versions upload -c "$CONFIG"
    ;;
  practice)
    PREVIEW="${ARGS[1]:-}"
    if [ -z "$PREVIEW" ]; then
      echo "usage: $0 practice <preview-url> [--execute]" >&2; exit 2
    fi
    run curl -sf "$PREVIEW/api/health"
    run curl -sf "$PREVIEW/api/notes"
    run curl -sf -X POST "$PREVIEW/api/notes" \
      -H 'content-type: application/json' \
      -d '{"title":"[practice] rehearsal note"}'
    echo "Practice criteria (shipped defaults, ratify your own): all"
    echo "checks 2xx, error rate 0 — promote only on a passing practice."
    ;;
  promote)
    VERSION="${ARGS[1]:-}"
    if [ -z "$VERSION" ]; then
      echo "usage: $0 promote <version-id> [--execute]" >&2; exit 2
    fi
    run npx wrangler versions deploy "$VERSION@100%" -c "$CONFIG"
    ;;
  big-hook)
    # Roll back to the previous deployed version, or a named one.
    if [ -n "${ARGS[1]:-}" ]; then
      run npx wrangler rollback "${ARGS[1]}" -c "$CONFIG"
    else
      run npx wrangler rollback -c "$CONFIG"
    fi
    ;;
  status)
    run npx wrangler versions list -c "$CONFIG"
    run npx wrangler deployments list -c "$CONFIG"
    ;;
  *)
    echo "usage: $0 {stage|practice <preview-url>|promote <version-id>|big-hook [version-id]|status} [--execute]"
    ;;
esac
