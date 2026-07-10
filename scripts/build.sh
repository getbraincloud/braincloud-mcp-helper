#!/usr/bin/env bash
#
# build.sh — build/test (and optionally publish) the braincloud-mcp-helper npm packages.
#
# Designed to be called from Jenkins (or any CI, or locally). It does NOT depend on the
# Jenkins version — it only needs a Node 18+ runtime on PATH (Node 20 recommended; that is
# what the GitHub Actions workflow uses). Provide Node via the Jenkins NodeJS tool installer,
# nvm, or a node:20 container.
#
# What it does:
#   1. Verifies Node >= 18.
#   2. npm ci                        (clean install of the workspace tree)
#   3. npm run build                 (tsc in both workspaces)
#   4. npm run test                  (vitest; skip with --skip-tests)
#   5. [--publish only] publishes @braincloud/cloudsync-core THEN @braincloud/mcp-helper
#      to npm, in that order (the helper depends on core at the pinned version).
#
# Publishing notes (differ from the GitHub Actions flow on purpose):
#   * NO `--provenance`. npm provenance needs OIDC from a provenance-supported CI
#     (GitHub Actions / GitLab). Jenkins can't produce it, so the flag is omitted.
#   * Auth is via an npm AUTOMATION token in $NODE_AUTH_TOKEN (automation tokens are exempt
#     from the 2FA/OTP prompt that human logins hit). The token is written to a temp npmrc
#     that is removed on exit — it never touches the repo or ~/.npmrc. If $NODE_AUTH_TOKEN is
#     unset, the script falls back to whatever npm auth is already configured.
#   * The dist-tag is derived from each package's own version string, mirroring the GH
#     workflow: a prerelease version (contains a hyphen, e.g. 0.4.1-dev.0) -> "dev",
#     a plain version (e.g. 0.4.0) -> "latest". Override with --tag <name> / $NPM_DIST_TAG.
#   * Publishing is idempotent: a version already on the registry is skipped, not failed,
#     so re-running the job is safe.
#
# Usage:
#   scripts/build.sh                     # ci + build + test  (no publish)
#   scripts/build.sh --skip-tests        # ci + build only
#   scripts/build.sh --publish           # ...then publish (tag auto-derived from version)
#   scripts/build.sh --publish --dry-run # rehearse the publish without uploading
#   scripts/build.sh --publish --tag dev # force the dist-tag
#
# Env equivalents: SKIP_TESTS=1  PUBLISH=1  DRY_RUN=1  NPM_DIST_TAG=<tag>  NODE_AUTH_TOKEN=<token>

set -euo pipefail

# --- locate repo root (this script lives in <root>/scripts) ---------------------------------
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

# --- publish order: core must precede helper (helper depends on core) -----------------------
PACKAGES=("@braincloud/cloudsync-core" "@braincloud/mcp-helper")
MIN_NODE_MAJOR=18

# --- options (flags override env; env overrides defaults) -----------------------------------
PUBLISH="${PUBLISH:-0}"
SKIP_TESTS="${SKIP_TESTS:-0}"
DRY_RUN="${DRY_RUN:-0}"
NPM_DIST_TAG="${NPM_DIST_TAG:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --publish)    PUBLISH=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --dry-run)    DRY_RUN=1 ;;
    --tag)        NPM_DIST_TAG="${2:?--tag needs a value}"; shift ;;
    -h|--help)    sed -n '2,40p' "$0"; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

log() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }

# --- Node version gate ----------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node not found on PATH. Provide Node ${MIN_NODE_MAJOR}+ (20 recommended)." >&2
  exit 1
fi
NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
if [ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]; then
  echo "ERROR: Node $(node -v) is too old. This build needs Node >= ${MIN_NODE_MAJOR} (20 recommended)." >&2
  exit 1
fi
log "Environment"
echo "node    $(node -v)"
echo "npm     $(npm -v)"
echo "root    $ROOT_DIR"

# --- automation-token auth (temp npmrc, cleaned up on exit) ---------------------------------
if [ -n "${NODE_AUTH_TOKEN:-}" ]; then
  TMP_NPMRC="$(mktemp)"
  # shellcheck disable=SC2064
  trap "rm -f '$TMP_NPMRC'" EXIT
  {
    echo "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}"
    echo "registry=https://registry.npmjs.org/"
  } > "$TMP_NPMRC"
  export NPM_CONFIG_USERCONFIG="$TMP_NPMRC"
  echo "auth    using NODE_AUTH_TOKEN (temp npmrc)"
else
  echo "auth    NODE_AUTH_TOKEN not set — relying on existing npm config"
fi

# --- install + build ------------------------------------------------------------------------
log "npm ci"
npm ci

log "build (tsc, all workspaces)"
npm run build

if [ "$SKIP_TESTS" = "1" ]; then
  log "tests SKIPPED (--skip-tests)"
else
  log "test (vitest, all workspaces)"
  npm run test
fi

# --- publish (opt-in) -----------------------------------------------------------------------
if [ "$PUBLISH" != "1" ]; then
  log "Done (build/test only — pass --publish to publish)"
  exit 0
fi

# read a package's version from its package.json (no jq dependency)
pkg_version() { # $1 = workspace name
  node -e "process.stdout.write(require('./node_modules/$1/package.json').version)" 2>/dev/null \
    || node -e "
      const fs=require('fs');
      for (const d of fs.readdirSync('packages')) {
        const p='packages/'+d+'/package.json';
        if (fs.existsSync(p) && require('./'+p).name==='$1') { process.stdout.write(require('./'+p).version); process.exit(0); }
      }
      process.exit(1);"
}

# dist-tag for a version: prerelease (has a hyphen) -> dev, otherwise latest.
tag_for_version() { case "$1" in *-*) echo dev ;; *) echo latest ;; esac; }

if [ -z "${NODE_AUTH_TOKEN:-}" ] && [ "$DRY_RUN" != "1" ]; then
  if ! npm whoami >/dev/null 2>&1; then
    echo "ERROR: publish requested but not authenticated. Set NODE_AUTH_TOKEN (npm automation token)." >&2
    exit 1
  fi
fi

log "publish"
for pkg in "${PACKAGES[@]}"; do
  ver="$(pkg_version "$pkg")"
  [ -n "$ver" ] || { echo "ERROR: could not resolve version for $pkg" >&2; exit 1; }
  tag="${NPM_DIST_TAG:-$(tag_for_version "$ver")}"

  if npm view "${pkg}@${ver}" version >/dev/null 2>&1; then
    echo "SKIP  ${pkg}@${ver} already published"
    continue
  fi

  echo "PUBLISH ${pkg}@${ver}  ->  dist-tag '${tag}'"
  args=(publish -w "$pkg" --access public --tag "$tag")
  [ "$DRY_RUN" = "1" ] && args+=(--dry-run)
  npm "${args[@]}"
done

log "Done"
