#!/usr/bin/env bash
# Boot the isolated 0.2.1-rc.2 host with the three packed plugins and probe it end to end.
set -u
cd /d/tmp/e2e || exit 1
LOG=/d/tmp/e2e/boot.log
: > "$LOG"

DSH_HOME=D:/tmp/e2e/home node "D:/tmp/dsh-full/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" \
  --profile e2e --no-open --host 127.0.0.1 --port 61777 >>"$LOG" 2>&1 &
PID=$!
echo "pid=$PID"

for i in $(seq 1 60); do
  if grep -qE "http://127.0.0.1:61777|listen|Listening" "$LOG" 2>/dev/null; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then echo "PROCESS EXITED EARLY"; break; fi
  sleep 1
done

echo "=== boot log (first 60 lines) ==="
head -60 "$LOG"
echo "=== errors/fatals ==="
grep -nE "fatal|Error:|error:|skipping|failed" "$LOG" | head -30
echo "=== our plugins in log ==="
grep -niE "tlsearch|tlmemory|tlnotify" "$LOG" | head -30

echo "=== HTTP probe ==="
for path in / /api/health /api/settings/describe /client-modules.json; do
  code=$(curl -s -o /tmp/probe.out -w '%{http_code}' --max-time 5 "http://127.0.0.1:61777$path")
  echo "  $path -> $code ($(wc -c </tmp/probe.out) bytes)"
  head -c 400 /tmp/probe.out; echo
done

echo "=== stopping host ==="
kill "$PID" 2>/dev/null
sleep 2
kill -9 "$PID" 2>/dev/null
echo done
