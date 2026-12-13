#!/usr/bin/env bash
# Enforce Cloudflare-only dependencies: reject AWS/GCP/Azure/other-cloud SDKs.
# Runs in CI (`.github/workflows/check.yml`) and in the script self-tests
# (`.github/scripts/self-tests.sh`). Exit non-zero on a violation.
set -euo pipefail

# Deny list of off-platform dependency name prefixes (POSIX ERE — no
# lookaheads; exceptions are handled separately below).
deny='^(aws-sdk|@aws-sdk/|@google-cloud/|firebase-admin|@azure|azure-|aliyun|@opentelemetry.*aws|datadog|@elastic|stripe|@sentry/)'
# Explicitly permitted despite matching the deny pattern.
exceptions='^@sentry/node$'

shopt -s globstar nullglob
violations=()
for f in **/package.json; do
  # skip node_modules
  case "$f" in *node_modules*) continue;; esac
  # extract dependency names (keys of dependencies / devDependencies blocks)
  names=$(jq -r '(.dependencies // {}) + (.devDependencies // {}) | keys[]?' "$f" 2>/dev/null || true)
  for dep in $names; do
    if printf '%s\n' "$dep" | grep -Eq "$deny" \
      && ! printf '%s\n' "$dep" | grep -Eq "$exceptions"; then
      violations+=("$f -> $dep")
    fi
  done
done

if [ ${#violations[@]} -gt 0 ]; then
  echo "Cloudflare-only violation(s) — off-platform dependency found:" >&2
  printf '  %s\n' "${violations[@]}" >&2
  echo "This project runs on Cloudflare Workers. Use R2/KV/D1/Queues/AI instead." >&2
  exit 1
fi
echo "Cloudflare-only: OK"
