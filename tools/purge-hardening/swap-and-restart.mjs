#!/usr/bin/env node
// 把"已经解包并清洗好、但宿主还在读 app.asar"的状态收尾：
//   1) ensureHostClean()   —— 复核清洗确实写进了宿主（没写全就拒绝，不动进程）
//   2) restartSealedDesktopIfNeeded() —— 把 app.asar 改名挪开、重启 exe，让 Electron 改从 resources/app 加载
//
// 这一步等价于点插件面板的「应用」按钮，也是唯一会让宿主重启的动作。
// 默认 dry-run：只复核 + 打印将要发生什么；加 --yes 才真的改名并重启（本会话会被切断）。
//
// 用法：node tools/purge-hardening/swap-and-restart.mjs [--yes] [--purge <dir>] [--resources <dir>]
import fs from "node:fs";
import { guessResourcesDir, hostLayout, loadPurgeCore, purgeVersion, resolvePurgePackage } from "./lib/purge-host.mjs";

const argv = process.argv.slice(2);
const YES = argv.includes("--yes");
const flag = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] || "" : "";
};

const pkgDir = resolvePurgePackage(flag("--purge"));
const pkg = purgeVersion(pkgDir);
const resDir = flag("--resources") || guessResourcesDir();
if (!resDir) {
  console.error("找不到 resources 目录（用 --resources 指定）");
  process.exit(2);
}
const lay = hostLayout(resDir);
console.log(`dsh-purge 收尾（改名 asar + 重启）  插件 v${pkg.version}`);
console.log(`  app.asar  ${lay.hasAsar ? `${fs.statSync(lay.asar).size} B` : "已挪走/不存在"}`);
console.log(`  app 目录  ${lay.hasAppDir ? lay.appDir : "不存在"}`);

if (!lay.hasAppDir) {
  console.error("\n还没有解包目录：先跑 unpack-and-apply.mjs。");
  process.exit(3);
}
if (!lay.hasAsar) {
  console.log("\napp.asar 已经不在了 —— 说明改名早已完成，只差重启宿主。");
}

const { mod } = await loadPurgeCore({ pkgDir, aiBase: lay.aiBase });

// 1) 复核清洗
const clean = await mod.ensureHostClean();
if (!clean.ok) {
  console.error(`\n[拒绝] ${clean.error}`);
  if (clean.pending && clean.pending.length) console.error(`  仍 pending：${clean.pending.join(", ")}`);
  if (clean.hosts) console.error(`  宿主：${clean.hosts.join(" ; ")}`);
  console.error("  先跑 doctor.mjs 看是哪条补丁没写进去，别在这个状态下重启。");
  process.exit(4);
}
console.log(`\n[1] 清洗复核通过  aiBase=${clean.aiBase}`);

// 2) 改名 + 重启
if (!YES) {
  console.log("\n[2] 将要执行（未执行）：把 app.asar 改名挪开 → 结束当前 exe → 重新启动 exe");
  console.log("    加 --yes 才会真的做。执行后本会话会断开，桌面端会自己回来。");
  process.exit(0);
}
console.log("\n[2] 正在改名并重启（本会话即将断开）…");
const r = mod.restartSealedDesktopIfNeeded();
console.log(`    ${JSON.stringify(r)}`);
