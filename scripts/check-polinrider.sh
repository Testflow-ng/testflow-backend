#!/usr/bin/env bash
# Fail if a PolinRider-style injected payload reappears in executable code.
# Docs/HANDOVER mention the marker historically, so only code/config is scanned.
# See docs/polinrider-checklist.md. Never run a commit this check flags.
set -euo pipefail
cd "$(dirname "$0")/.."

pattern="global\.o[[:space:]]*=[[:space:]]*['\"]5-[0-9]+-du|var _\\\$_[0-9a-fA-F]+[[:space:]]*="
if grep -RInE "$pattern" src scripts tests package.json eslint.config.js docker-compose.test.yml .github 2>/dev/null; then
  echo "POLINRIDER SIGNATURE FOUND. Do not run this code. See docs/polinrider-checklist.md" >&2
  exit 1
fi

# The payload was appended as one enormous line. No legitimate source line
# in this repo comes close to this length (package-lock.json excluded).
long_lines="$(git ls-files '*.js' '*.mjs' | grep -v package-lock | xargs awk 'length > 2000 { print FILENAME ":" FNR ":" length }' || true)"
if [ -n "$long_lines" ]; then
  echo "Suspiciously long source lines (possible appended payload):" >&2
  echo "$long_lines" >&2
  exit 1
fi

echo "PolinRider check clean."
