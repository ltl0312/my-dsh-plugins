#!/usr/bin/env bash
set -u
cd /d/tmp/e2e || exit 1
rm -f t.log
DSH_HOME=D:/tmp/e2e/home node "D:/tmp/dsh-full/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" \
  --profile e2e --no-open --host 127.0.0.1 --port 61779 >t.log 2>&1 &
PID=$!
for _ in $(seq 1 60); do
  grep -q "61779/?token=" t.log 2>/dev/null && break
  sleep 1
done
URL=$(grep -oE "http://127\.0\.0\.1:61779/\?token=[A-Za-z0-9_-]+" t.log | head -1)
echo "url_len=${#URL}"
echo "page_code=$(curl -s -o D:/tmp/e2e/p.html -w '%{http_code}' --max-time 5 "$URL")"
echo "page_bytes=$(wc -c < D:/tmp/e2e/p.html)"
echo "bare_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:61779/)"
head -c 300 D:/tmp/e2e/p.html; echo
echo "=== log tail ==="; grep -vE "^\s+at " t.log | tail -5
kill "$PID" 2>/dev/null; sleep 1; kill -9 "$PID" 2>/dev/null
