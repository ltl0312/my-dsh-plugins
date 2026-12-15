#!/usr/bin/env bash
# 把三个包的最新构建产物同步进隔离 profile（模拟安装后的字节），供真宿主验收。
set -eu
cd /d/Code/my-dsh-plugins || exit 1
PROFILE=/d/tmp/e2e/home/profiles/e2e/node_modules
for p in tlmemory tlsearch tlnotify; do
  dst="$PROFILE/dsh-plugin-$p"
  [ -d "$dst" ] || { echo "missing $dst"; exit 1; }
  rm -rf "$dst/dist"
  cp -r "packages/$p/dist" "$dst/dist"
  if [ -d "packages/$p/web" ]; then
    mkdir -p "$dst/web"
    cp "packages/$p/web/client.js" "$dst/web/client.js"
    [ -f "packages/$p/web/dist/client.js" ] && cp "packages/$p/web/dist/client.js" "$dst/web/dist/client.js" 2>/dev/null || true
  fi
  cp "packages/$p/package.json" "$dst/package.json"
  [ -f "packages/$p/cordis.patch.yml" ] && cp "packages/$p/cordis.patch.yml" "$dst/cordis.patch.yml"
  echo "synced dsh-plugin-$p"
done
