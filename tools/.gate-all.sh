#!/usr/bin/env bash
# Lead integration gate: every per-package check in sequence, compact matrix.
set -u
cd /d/Code/my-dsh-plugins || exit 1

FAIL=0
run() { # run <pkg> <label> <script...>
  local dir="$1" label="$2"; shift 2
  local out code
  out=$(pnpm --filter "$dir" run "$@" 2>&1); code=$?
  if [ $code -eq 0 ]; then
    printf '  ✅ %-14s %s\n' "$label" "$(printf '%s' "$out" | grep -E "Tests|Test Files|bytes|通过|PASS" | tail -2 | tr '\n' ' ' | cut -c1-140)"
  else
    printf '  ❌ %-14s exit=%s\n%s\n' "$label" "$code" "$(printf '%s' "$out" | tail -20)"
    FAIL=1
  fi
}

runraw() { # runraw <label> <cmd...>
  local label="$1"; shift
  local out code
  out=$("$@" 2>&1); code=$?
  if [ $code -eq 0 ]; then printf '  ✅ %-14s %s\n' "$label" "$(printf '%s' "$out" | tail -2 | tr '\n' ' ' | cut -c1-140)"
  else printf '  ❌ %-14s exit=%s\n%s\n' "$label" "$code" "$(printf '%s' "$out" | tail -20)"; FAIL=1; fi
}

for p in dsh-plugin-tlsearch dsh-plugin-tlmemory dsh-plugin-tlnotify; do
  echo "=== $p ==="
  run "$p" typecheck typecheck
  run "$p" build build
  run "$p" test test
  run "$p" smoke:client 'smoke:client'
done
run dsh-plugin-tlsearch assert:build 'assert:build'
runraw "tlnotify-contract" node packages/tlnotify/scripts/assert-client-contract.mjs

echo "=== workspace-wide ==="
if pnpm -r typecheck >/tmp/ws-tc.log 2>&1; then echo "  ✅ pnpm -r typecheck"; else echo "  ❌ pnpm -r typecheck"; tail -25 /tmp/ws-tc.log; FAIL=1; fi
[ $FAIL -eq 1 ] && { echo "GATE: FAIL"; exit 1; }
echo "GATE: PASS"
