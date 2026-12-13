#!/usr/bin/env bash
# Self-tests for the CI guard scripts (cloudflare-only.sh, secret-scan.sh)
# plus `bash -n` syntax checks for every shell script we ship.
# Runs in CI (check.yml) and locally via `pnpm test:scripts`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

pass=0
fail=0

check() { # check <name> <expected-exit> <command...>
  local name="$1" expected="$2"
  shift 2
  local actual=0
  "$@" >/dev/null 2>&1 || actual=$?
  if [ "$actual" -eq "$expected" ]; then
    echo "ok   $name"
    pass=$((pass + 1))
  else
    echo "FAIL $name (expected exit $expected, got $actual)" >&2
    fail=$((fail + 1))
  fi
}

echo "== bash -n syntax checks =="
for sh in "$REPO"/.github/scripts/*.sh; do
  [ -f "$sh" ] || continue
  check "bash -n $(basename "$sh")" 0 bash -n "$sh"
done

echo "== node syntax checks =="
for js in "$REPO"/.github/scripts/*.mjs; do
  [ -f "$js" ] || continue
  check "node --check $(basename "$js")" 0 node --check "$js"
done

echo "== cloudflare-only.sh self-tests =="
CO="$SCRIPT_DIR/cloudflare-only.sh"

mkdir -p "$WORK/cf-clean"
cat >"$WORK/cf-clean/package.json" <<'EOF'
{ "name": "clean", "dependencies": { "hono": "4.12.31" },
  "devDependencies": { "wrangler": "4.113.0", "@sentry/node": "9.0.0" } }
EOF
( cd "$WORK/cf-clean" && check "clean deps pass (incl. @sentry/node exception)" 0 bash "$CO" )

mkdir -p "$WORK/cf-aws"
cat >"$WORK/cf-aws/package.json" <<'EOF'
{ "name": "bad", "dependencies": { "@aws-sdk/client-s3": "^3.0.0" } }
EOF
( cd "$WORK/cf-aws" && check "aws-sdk dependency fails" 1 bash "$CO" )

mkdir -p "$WORK/cf-gcp"
cat >"$WORK/cf-gcp/package.json" <<'EOF'
{ "name": "bad", "devDependencies": { "@google-cloud/storage": "^7.0.0" } }
EOF
( cd "$WORK/cf-gcp" && check "google-cloud dependency fails" 1 bash "$CO" )

mkdir -p "$WORK/cf-sentry"
cat >"$WORK/cf-sentry/package.json" <<'EOF'
{ "name": "bad", "dependencies": { "@sentry/browser": "9.0.0" } }
EOF
( cd "$WORK/cf-sentry" && check "non-node @sentry dependency fails" 1 bash "$CO" )

echo "== secret-scan.sh self-tests =="
SS="$SCRIPT_DIR/secret-scan.sh"

mkdir -p "$WORK/ss-fixture"
printf 'const env = {\n  OPENROUTER_API%s: "test-only-openrouter-key",\n};\n' \
  _KEY >"$WORK/ss-fixture/helpers.ts"
check "exact fixture line passes" 0 bash "$SS" "$WORK/ss-fixture"

mkdir -p "$WORK/ss-same-line"
# The old scanner hid this via a substring "test-only" bypass; it must fail.
# (The fake secret is assembled from fragments so this script itself never
# contains a credential-shaped literal for the scanner to flag.)
printf 'OPENROUTER_API%s: "test-only-openrouter-key", leak = "sk-abcdefghij%s"\n' \
  _KEY klmnopqrstuvwx >"$WORK/ss-same-line/leak.ts"
check "real secret on the same line as a fixture is reported" 1 bash "$SS" "$WORK/ss-same-line"

mkdir -p "$WORK/ss-canonical-id"
# The old scanner hid any line containing the canonical fake account id.
printf '// 0123456789abcdef0123456789abcdef sk-abcdefghij%s\n' \
  "klmnopqrstuvwx" >"$WORK/ss-canonical-id/leak.ts"
check "canonical-id substring no longer suppresses secrets" 1 bash "$SS" "$WORK/ss-canonical-id"

mkdir -p "$WORK/ss-real"
printf 'const OPENROUTER_API%s = "sk-real-provider%s";\n' \
  _KEY -secret-123456 >"$WORK/ss-real/config.ts"
check "bare credential-shaped secret fails" 1 bash "$SS" "$WORK/ss-real"

mkdir -p "$WORK/ss-env"
printf 'OPENROUTER_API%s="sk-realsecret%s"\n' _KEY 123456789012345 >"$WORK/ss-env/.env"
check ".env files are never read" 0 bash "$SS" "$WORK/ss-env"

mkdir -p "$WORK/ss-devvars"
printf 'OPENROUTER_API%s="sk-realsecret%s"\n' _KEY 123456789012345 >"$WORK/ss-devvars/.dev.vars"
check ".dev.vars files are never read" 0 bash "$SS" "$WORK/ss-devvars"

echo
echo "self-tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
