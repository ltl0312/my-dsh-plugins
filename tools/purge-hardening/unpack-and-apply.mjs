#!/usr/bin/env node
// 在"官方宿主只存在于 app.asar 里"的状态下，替 purge 完成它自己在纯 node 里做不到的第一步：
//   resources/app.asar → 解包成 resources/app → 立刻按补丁表清洗 → 建基线
// 不做的事（故意）：不改名 app.asar、不杀宿主、不重启。改名与重启会让 Electron 从解包目录加载，
// 那一步必须由桌面端自己做（插件「应用」按钮走 ensureHostClean + restartSealedDesktopIfNeeded）。
//
// 为什么需要它：purge_apply 工具从 enumeratePatchAiBases() 起手，而这个函数只"发现"已存在的
// 插件根；sealed 状态下它是空的，于是 apply 只会打印 missingAiBaseMessage()。
// 解包能力在 openSealedDesktopHost({forApply:true}) 里，可达路径只有 ensureHostClean（重启前）
// 与 reapply.js 的安装同步——两者在纯 node 工具面都够不到。
//
// 用法：node tools/purge-hardening/unpack-and-apply.mjs [--dry-run] [--purge <dir>] [--resources <dir>]
import fs from "node:fs";
import path from "node:path";
import {
  dshHomeDir,
  guessResourcesDir,
  hostLayout,
  loadPurgeCore,
  purgeVersion,
  resolvePurgePackage,
} from "./lib/purge-host.mjs";

const argv = process.argv.slice(2);
const DRY = argv.includes("--dry-run");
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
console.log(`dsh-purge 解包并清洗  插件 v${pkg.version}`);
console.log(`  resources  ${lay.resourcesDir}`);
console.log(`  app.asar   ${lay.hasAsar ? `${fs.statSync(lay.asar).size} B` : "缺失"}`);
console.log(`  app 目录   ${lay.hasAppDir ? lay.appDir : "不存在"}${lay.hasAsarBak ? "（app.asar.bak 在）" : ""}`);

if (!lay.hasAsar) {
  console.error("没有 app.asar，无法解包；这台机器不是 sealed 布局。");
  process.exit(2);
}

// 载入 core：桌面面 + 把 DSH_BASE 指向"即将存在的" aiBase，让 detectSurface/findAiBase 一致
const { mod } = await loadPurgeCore({ pkgDir, aiBase: lay.aiBase });
console.log(`  补丁表     ${mod.ALL_PATCHES.length} 条原始补丁`);

if (DRY) {
  const handoff = mod.sealedAsarHandoff ? mod.sealedAsarHandoff({ discover: true }) : null;
  console.log("\n[dry-run] 不做任何写操作。");
  console.log(`  sealedAsarHandoff: ${handoff && handoff.exe ? handoff.exe : "null（宿主 exe 未识别，解包会失败）"}`);
  console.log(`  目标 appDir: ${lay.appDir}`);
  console.log("  去掉 --dry-run 即解包 + 清洗。");
  process.exit(handoff && handoff.exe ? 0 : 1);
}

// 1) 解包（openSealedDesktopHost 内部用 side.next + commitExtractedDir，失败会清半成品）
console.log("\n[1] 解包 app.asar → resources/app");
let opened;
try {
  opened = await mod.openSealedDesktopHost({ forApply: true, upgrade: false });
} catch (e) {
  console.error(`  解包失败：${e && e.message ? e.message : e}`);
  process.exit(3);
}
console.log(`  aiBase=${opened.aiBase || "null"}  extracted=${opened.extracted}  swapAsar=${opened.swapAsar}`);
if (!opened.aiBase) {
  console.error("  解包后仍没有 @deepseek-ai，停止（不写任何补丁）。");
  process.exit(3);
}

// 2) 清洗（走 applyPatchesAllHosts，含 backupAll —— 此刻目标是刚解出来的原始文件，基线必然干净）
console.log("\n[2] 按补丁表清洗");
const rep = await mod.applyPatchesAllHosts(mod.ALL_PATCHES, { forApply: true, preserveClientBundles: false });
const hosts = rep.hosts || [];
for (const h of hosts) {
  const b = h.backup || {};
  console.log(
    `  ${h.aiBase}\n    applied=${h.summary?.applied ?? "?"} already=${h.summary?.already ?? "?"}` +
      ` failed=${h.summary?.failed ?? "?"}  hostWritten=${h.hostWritten}  flash=${h.flash?.ok ?? "?"}` +
      `\n    backup made=${(b.made || []).length} errors=${(b.errors || []).length}` +
      ` skippedMarked=${(b.skippedMarked || []).length}`,
  );
  for (const [p, e] of (b.errors || []).slice(0, 5)) console.log(`      ! ${p} — ${e}`);
}
if (rep.backups) {
  const tot = rep.backups.reduce((n, b) => n + (b.made || []).length, 0);
  const err = rep.backups.reduce((n, b) => n + (b.errors || []).length, 0);
  console.log(`  基线合计：made=${tot} errors=${err}`);
}
const failed = rep.failed ?? rep.summary?.failed ?? 0;
console.log(`\n[3] 下一步（改名 asar 与重启交给桌面端，避免本进程把宿主杀在无 relaunch 的窗口里）`);
console.log(`  · 现在删掉任何不干净的基线：node tools/purge-hardening/doctor.mjs`);
console.log(`  · 然后在桌面端点 purge 的「应用」按钮（等价 ensureHostClean + 重启），或重启宿主后再跑`);
console.log(`    node tools/purge-hardening/recover.mjs --apply`);
process.exit(failed ? 1 : 0);
