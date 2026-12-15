#!/usr/bin/env bash
# 起宿主 + Chromium，跑指定 node 脚本（默认 ui-diag.mjs），全程写日志，最后清理。
set -u
SCRIPT="${1:-/d/tmp/e2e/ui-diag.mjs}"
cd /d/tmp/e2e || exit 1
LOG=/d/tmp/e2e/boot-ui.log
: > "$LOG"
rm -rf /d/tmp/e2e/chrome-profile 2>/dev/null || true

DSH_HOME=D:/tmp/e2e/home node "D:/tmp/dsh-full/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" \
  --profile e2e --no-open --host 127.0.0.1 --port 61778 >>"$LOG" 2>&1 &
HOST_PID=$!

URL=""
for _ in $(seq 1 90); do
  URL=$(grep -oE "http://127\.0\.0\.1:61778/\?token=[A-Za-z0-9_-]+" "$LOG" | head -1)
  [ -n "$URL" ] && break
  kill -0 "$HOST_PID" 2>/dev/null || { echo "HOST DIED"; break; }
  sleep 1
done
if [ -z "$URL" ]; then
  echo "no URL"; grep -vE "^\s+at " "$LOG" | tail -25
  kill -9 "$HOST_PID" 2>/dev/null; exit 1
fi
echo "host up on 61778"

"/c/Program Files/Google/Chrome/Application/chrome.exe" \
  --headless=new --remote-debugging-port=9333 \
  --user-data-dir=D:/tmp/e2e/chrome-profile \
  --no-first-run --no-default-browser-check --disable-gpu \
  --no-proxy-server --proxy-bypass-list='*' \
  --window-size=1440,1000 about:blank >/d/tmp/e2e/chrome.log 2>&1 &
CHROME_PID=$!

for _ in $(seq 1 60); do
  curl -s --max-time 2 http://127.0.0.1:9333/json/version >/dev/null 2>&1 && break
  sleep 1
done

timeout 180 node "$SCRIPT" "$URL"
PROBE_EXIT=$?

kill "$CHROME_PID" 2>/dev/null
kill "$HOST_PID" 2>/dev/null
sleep 2
kill -9 "$CHROME_PID" "$HOST_PID" 2>/dev/null
echo "probe exit=$PROBE_EXIT"
