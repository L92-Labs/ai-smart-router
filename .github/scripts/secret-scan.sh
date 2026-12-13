#!/usr/bin/env bash
# Secret-pattern scan: fail when credential-shaped strings appear in
# tracked files. Runs in CI and locally via `pnpm scan:secrets`.
#
# Hard rules (Codex review, ADR-0007 corrections):
#  - Never reads .env files of any kind (.env, .env.infra, .env.example,
#    .dev.vars*). Configuration samples must not carry secret-shaped
#    values at all.
#  - The only suppression is an EXACT trimmed-line match against
#    .github/scripts/secret-scan-allowlist.txt. There is no substring
#    or canonical-id bypass, so a real secret on the same line as a
#    known fixture is still reported.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ALLOWLIST="$SCRIPT_DIR/secret-scan-allowlist.txt"
ROOT="${1:-$(cd "$SCRIPT_DIR/../.." && pwd)}"

patterns=(
  'sk-[A-Za-z0-9_-]{20,}'
  '(ghp|github_pat)_[A-Za-z0-9]{20,}'
  'AKIA[0-9A-Z]{16}'
  'OPENROUTER_API_KEY[[:space:]]*[:=][[:space:]]*["'"'"'][^"'"'"']{8,}'
  'CF_AIG_TOKEN[[:space:]]*[:=][[:space:]]*["'"'"'][^"'"'"']{8,}'
  'ZAI_CODING_PLAN_API_KEY[[:space:]]*[:=][[:space:]]*["'"'"'][^"'"'"']{8,}'
  'gateway\.ai\.cloudflare\.com/v1/[0-9a-f]{32}'
)

excludes=(
  -not -path '*/node_modules/*'
  -not -path '*/.git/*'
  -not -path '*/.wrangler/*'
  -not -path '*/.next/*'
  -not -name 'pnpm-lock.yaml'
  -not -name '.dev.vars*'
  # Never read .env files — this scanner must not be the thing that
  # surfaces (or mishandles) real local secrets.
  -not -name '.env*'
  # The allowlist itself contains the fixture lines by design.
  -not -name "$(basename "$ALLOWLIST")"
)

# A flagged line is allowed only if its trimmed text is byte-identical
# to one allowlist entry (no substring logic anywhere).
line_is_allowed() {
  local trimmed
  trimmed="$(printf '%s' "$1" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  [ -z "$trimmed" ] && return 1
  grep -Fxq -- "$trimmed" "$ALLOWLIST"
}

violations=0
for pattern in "${patterns[@]}"; do
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    file="${hit%%:*}"
    rest="${hit#*:}"
    line_no="${rest%%:*}"
    content="${rest#*:}"
    if line_is_allowed "$content"; then
      continue
    fi
    echo "secret-scan: $file:$line_no matches forbidden pattern" >&2
    violations=$((violations + 1))
  done < <(find "$ROOT" -type f "${excludes[@]}" -print0 \
    | xargs -0 -r grep -EIHn -- "$pattern" 2>/dev/null || true)
done

if [ "$violations" -gt 0 ]; then
  echo "secret-scan: $violations violation(s) found" >&2
  exit 1
fi
echo "secret-scan: OK"
