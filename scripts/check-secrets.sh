#!/usr/bin/env bash
# Grep-based secret scan for CI. No new dependency and no third-party action
# licence needed. This catches common credential shapes; it is a backstop,
# not a substitute for keeping secrets in the host secret store and rotating
# anything that ever touched an infected machine (docs/polinrider-checklist.md).
set -euo pipefail
cd "$(dirname "$0")/.."

pattern='BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk_live_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}'
hits="$(git grep -InE "$pattern" -- . ':!package-lock.json' ':!scripts/check-secrets.sh' || true)"
# Allow documented example/placeholder values only.
hits="$(printf '%s\n' "$hits" | grep -vE 'EXAMPLE|example|placeholder' || true)"
hits="$(printf '%s' "$hits" | sed '/^$/d')"

if [ -n "$hits" ]; then
  echo "Possible secret committed:" >&2
  echo "$hits" >&2
  exit 1
fi

# A real .env must never be tracked (.env.example is the only exception).
if git ls-files | grep -E '(^|/)\.env($|\.)' | grep -v '^\.env\.example$' | grep -q .; then
  echo "A .env file is tracked by git. Remove it and rotate its secrets." >&2
  git ls-files | grep -E '(^|/)\.env($|\.)' | grep -v '^\.env\.example$' >&2
  exit 1
fi

echo "Secret scan clean."
