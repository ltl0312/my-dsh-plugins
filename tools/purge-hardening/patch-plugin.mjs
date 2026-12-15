#!/usr/bin/env node
// 给已安装的 dsh-purge 打「稳定化补丁」——只改 lib/core.js，五处、全部可逆。
//
// 补上的都是"静默失效"型缺陷（不是风格问题）：
//   F1 backupAll 用 fs.closeSync 关占位 fd，而 hostFs 没有 closeSync（白名单里没有），
//      占位句柄永不关闭 → Windows rename 报 EPERM → 每个 .dshpurge.bak 都建不出来，
//      而且错误在 core.js:1957 被整个丢弃。实测本机 63 补丁 / 0 基线就是这条。
//   F2 isTextShim 同一个 closeSync 缺陷 → 每次状态查询泄漏一个 fd。
//   F3 revertAll 用 0 字节基线直接覆盖宿主并删掉基线 → 宿主文件被清零且不可恢复。
//   F4 applyPatchesAllHosts 丢弃 backupAll 的 {made,errors} → "备份全失败"与"备份齐全"同形。
//   F5 backupAll 在目标文件已含 dsh-purge 标记时仍写基线 → 基线是"打补丁稿"，回滚即中毒。
//
// 用法：
//   node tools/purge-hardening/patch-plugin.mjs            # 只显示将要做的改动（默认）
//   node tools/purge-hardening/patch-plugin.mjs --apply     # 写入（先备份 .harden-bak-<ts>）
//   node tools/purge-hardening/patch-plugin.mjs --revert    # 回滚到最近一次 .harden-bak-*
//   node tools/purge-hardening/patch-plugin.mjs --status    # 只看哪几条已打
import fs from "node:fs";
import path from "node:path";
import { resolvePurgePackage } from "./lib/purge-host.mjs";

const PATCHES = [
  {
    id: "F1",
    title: "backupAll: 占位 fd 用 nodeFs.closeSync 关闭（hostFs 没有 closeSync）",
    find: "    try { fs.closeSync(placeholderFd); } catch { /* ignore */ }",
    replace:
      "    // H-FIX-F1: hostFs 的 HOST_SYNC 白名单里没有 closeSync，fs.closeSync 恒为 undefined，\n" +
      "    // 占位句柄因此永不关闭 → Windows 上 rename 报 EPERM → .dshpurge.bak 一个都建不出来。\n" +
      "    try { nodeFs.closeSync(placeholderFd); } catch { /* ignore */ }",
    sentinel: "H-FIX-F1",
  },
  {
    id: "F2",
    title: "isTextShim: 同样的 closeSync 缺陷导致 fd 泄漏",
    find: "    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }",
    replace: "    if (fd !== undefined) { try { nodeFs.closeSync(fd); } catch { /* ignore */ } } // H-FIX-F2",
    sentinel: "H-FIX-F2",
  },
  {
    id: "F3",
    title: "revertAll: 拒绝 0 字节基线 + 原子还原（原实现会把宿主清零）",
    find:
      "        if (fs.existsSync(fp) && await sameFileBytes(fp, bak)) {\n" +
      "          skipped.push(fp);\n" +
      "          continue;\n" +
      "        }\n" +
      "        await fsp.copyFile(bak, fp);\n" +
      "        await fsp.unlink(bak);",
    replace:
      "        if (fs.existsSync(fp) && await sameFileBytes(fp, bak)) {\n" +
      "          skipped.push(fp);\n" +
      "          continue;\n" +
      "        }\n" +
      "        // H-FIX-F3: 空/缺失基线一律当错误，绝不用它覆盖宿主（否则文件被清零且基线已删）。\n" +
      "        let bakBytes = -1;\n" +
      "        try { bakBytes = fs.statSync(bak).size; } catch { bakBytes = -1; }\n" +
      "        if (bakBytes <= 0) { errors.push([fp, \"bak_empty: 基线为空，拒绝还原\"]); continue; }\n" +
      "        // H-FIX-F3: 先原子写、再删基线，避免半写或写完没删。\n" +
      "        await atomicWriteFile(fp, await fsp.readFile(bak));\n" +
      "        await fsp.unlink(bak);",
    sentinel: "H-FIX-F3",
  },
  {
    id: "F4a",
    title: "applyPatchesAllHosts: 接住 backupAll 的返回值",
    find: "    await backupAll(aiBase);",
    replace: "    const backup = await backupAll(aiBase); // H-FIX-F4a",
    sentinel: "H-FIX-F4a",
  },
  {
    id: "F4b",
    title: "applyPatchesAllHosts: 把备份统计挂在 host 结果上",
    find:
      "      hostWritten: hostCleanMarkersPresent(aiBase),\n" +
      "      flash: silenceCmdFlash(aiBase),\n" +
      "    });",
    replace:
      "      hostWritten: hostCleanMarkersPresent(aiBase),\n" +
      "      flash: silenceCmdFlash(aiBase),\n" +
      "      // H-FIX-F4b: 备份结果不再被丢弃，调用方/状态可以看到 made/errors。\n" +
      "      backup: {\n" +
      "        made: backup.made.length,\n" +
      "        errors: backup.errors.length,\n" +
      "        skippedMarked: (backup.skippedMarked || []).length,\n" +
      "        errorSample: backup.errors.slice(0, 3).map(([f, e]) => [path.basename(f), String(e).slice(0, 160)]),\n" +
      "      },\n" +
      "    });",
    sentinel: "H-FIX-F4b",
  },
  {
    id: "F4c",
    title: "applyPatchesAllHosts: 返回值新增 backups 摘要",
    find:
      "  return {\n" +
      "    hosts,\n" +
      "    report: mergeApplyReports(hosts.map((h) => h.report)),\n" +
      "    hookDenyRestoreFailed,\n" +
      "    hookDenyRestoreChanged,\n" +
      "  };",
    replace:
      "  return {\n" +
      "    hosts,\n" +
      "    report: mergeApplyReports(hosts.map((h) => h.report)),\n" +
      "    hookDenyRestoreFailed,\n" +
      "    hookDenyRestoreChanged,\n" +
      "    backups: hosts.map((h) => ({ aiBase: h.aiBase, ...h.backup })), // H-FIX-F4c\n" +
      "  };",
    sentinel: "H-FIX-F4c",
  },
  {
    id: "F5a",
    title: "backupAll: 初始化 skippedMarked 桶",
    find: "  const made = [];\n  const errors = [];\n  const skippedUser = [];",
    replace: "  const made = [];\n  const errors = [];\n  const skippedUser = [];\n  const skippedMarked = []; // H-FIX-F5a",
    sentinel: "H-FIX-F5a",
  },
  {
    id: "F5b",
    title: "backupAll: 目标已含 dsh-purge 标记时不建基线（防止基线中毒）",
    find: "    const bak = fp + \".dshpurge.bak\";\n    // M36:race-free。",
    replace:
      "    const bak = fp + \".dshpurge.bak\";\n" +
      "    // H-FIX-F5b: 目标已是打过补丁的稿时绝不建基线，否则回滚会把\"打补丁稿\"盖回去。\n" +
      "    try {\n" +
      "      if (fs.readFileSync(fp).includes(DSH_PURGE_MARKER_NEEDLE)) {\n" +
      "        skippedMarked.push(fp);\n" +
      "        continue;\n" +
      "      }\n" +
      "    } catch { /* 读不到就走正常流程，由下面的占位/拷贝报错 */ }\n" +
      "    // M36:race-free。",
    sentinel: "H-FIX-F5b",
  },
  {
    id: "F5c",
    title: "backupAll: 返回值带上 skippedMarked",
    find: "  return { made, errors, skippedUser, dropped };",
    replace: "  return { made, errors, skippedUser, skippedMarked, dropped }; // H-FIX-F5c",
    sentinel: "H-FIX-F5c",
  },
];

function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const revert = args.includes("--revert");
  const statusOnly = args.includes("--status");
  const pkgDir = resolvePurgePackage();
  const corePath = path.join(pkgDir, "lib", "core.js");
  let text = fs.readFileSync(corePath, "utf8");

  if (statusOnly || (!apply && !revert)) {
    console.log(`插件: ${pkgDir}`);
    console.log(`core: ${corePath}  (${text.length} 字符)\n`);
    for (const p of PATCHES) {
      const done = text.includes(p.sentinel);
      const found = text.includes(p.find);
      const state = done ? "已打" : found ? "可打" : "定位失败";
      console.log(`  [${p.id}] ${state.padEnd(6)} ${p.title}${!done && !found ? "  ← find 文本不存在，跳过" : ""}`);
    }
    const missing = PATCHES.filter((p) => !text.includes(p.sentinel) && !text.includes(p.find));
    console.log(`\n${apply ? "" : "加 --apply 写入。"}${missing.length ? `\n有 ${missing.length} 条定位失败（插件版本可能已变，需重对锚点）。` : ""}`);
    process.exitCode = missing.length ? 1 : 0;
    return;
  }

  if (revert) {
    const dir = path.dirname(corePath);
    const cands = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith("core.js.harden-bak-"))
      .sort();
    if (!cands.length) {
      console.error("没有 .harden-bak-* 备份可回滚");
      process.exit(1);
    }
    const newest = path.join(dir, cands[cands.length - 1]);
    fs.copyFileSync(newest, corePath);
    console.log(`已回滚: ${newest} → ${corePath}`);
    return;
  }

  // --apply
  const todo = PATCHES.filter((p) => !text.includes(p.sentinel));
  if (!todo.length) {
    console.log("所有补丁都已存在，无需改动。");
    return;
  }
  const missing = todo.filter((p) => !text.includes(p.find));
  if (missing.length) {
    console.error(`以下补丁锚点找不到，全部中止（不留半打状态）：${missing.map((p) => p.id).join(", ")}`);
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const bakPath = `${corePath}.harden-bak-${stamp}`;
  fs.copyFileSync(corePath, bakPath);
  console.log(`已备份: ${bakPath}`);
  for (const p of todo) {
    text = text.replace(p.find, p.replace);
    console.log(`  打上 ${p.id}: ${p.title}`);
  }
  const tmp = `${corePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, corePath);
  console.log(`\n已写入 ${corePath}（${text.length} 字符）`);
  console.log("下一步：node tools/purge-hardening/selftest.mjs 验证行为，再重启宿主让插件重新加载。");
}

main();
