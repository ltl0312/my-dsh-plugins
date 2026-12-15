#!/usr/bin/env node
// 从 resources/app.asar.bak（DSH 官方原始 asar 备份）重建 dsh-purge 的回滚基线
// `<目标文件>.dshpurge.bak`。
//
// 为什么需要它：purge 只在「首次 backupAll」时写基线，且 EEXIST 就跳过。一旦 asar
// 交换 / 重装 / 手工 revert 把基线弄丢，它永远不会重建，purge_status 只显示
// "备份: 无"，purge_revert 退化成"只剥注释、不回原文"——补丁不可逆。而官方原版
// 字节一直在 app.asar.bak 里，可以直接取回来。
//
// 用法：
//   node tools/purge-hardening/rebuild-baseline.mjs            # 只体检（默认 dry-run）
//   node tools/purge-hardening/rebuild-baseline.mjs --write     # 真正写基线
//   node tools/purge-hardening/rebuild-baseline.mjs --write --force   # 覆盖已存在基线
// 选项：--app <解包app目录> --asar <asar文件> --purge <插件包目录> --json
import fs from "node:fs";
import path from "node:path";
import { openAsar } from "./lib/asar-read.mjs";
import {
  guessAiBase,
  loadPurgeCore,
  resolveHostPaths,
  resolvePurgePackage,
  targetPathList,
  toAsarPath,
} from "./lib/purge-host.mjs";

const MARKER = "dsh-purge";
const BAK_SUFFIX = ".dshpurge.bak";

function parseArgs(argv) {
  const opts = { write: false, force: false, json: false, app: "", asar: "", purge: "", aiBase: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i] || "";
    if (a === "--write") opts.write = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--app") opts.app = next();
    else if (a === "--asar") opts.asar = next();
    else if (a === "--purge") opts.purge = next();
    else if (a === "--ai-base") opts.aiBase = next();
    else if (a === "-h" || a === "--help") {
      console.log("用法: rebuild-baseline.mjs [--write] [--force] [--app <dir>] [--asar <file>] [--purge <dir>] [--json]");
      process.exit(0);
    } else if (a.startsWith("-")) {
      console.error(`未知参数: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function atomicWrite(filePath, buf) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, buf);
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkgDir = resolvePurgePackage(opts.purge);
  const aiBase = opts.aiBase || process.env.DSH_BASE || guessAiBase();
  if (!aiBase) {
    console.error("找不到 DSH 插件根（可用 --ai-base 或 DSH_BASE 指定）");
    process.exit(2);
  }
  const host = resolveHostPaths(aiBase);
  const appDir = opts.app ? path.resolve(opts.app) : host.appDir;
  // 原始字节来源：显式 --asar > app.asar.bak > app.asar（官方封装件；两者都不含 dsh-purge 标记时等价）
  const asarPath = opts.asar
    ? path.resolve(opts.asar)
    : [host.asarBak, host.asar].find((p) => {
        try {
          return fs.existsSync(p);
        } catch {
          return false;
        }
      }) || host.asarBak;

  const { mod } = await loadPurgeCore({ pkgDir, aiBase });
  const { paths } = targetPathList(mod, aiBase);

  let asar = null;
  try {
    asar = openAsar(asarPath);
  } catch (e) {
    console.error(`打不开原始 asar: ${asarPath}\n  ${String(e && e.message ? e.message : e)}`);
  }

  const rows = [];
  for (const fp of paths) {
    const bak = fp + BAK_SUFFIX;
    const row = { file: fp, bak, state: "", note: "", write: false };
    let currentBuf = null;
    try {
      currentBuf = fs.readFileSync(fp);
    } catch {
      row.state = "missing_target";
      rows.push(row);
      continue;
    }
    let bakBuf = null;
    try {
      bakBuf = fs.readFileSync(bak);
    } catch {
      bakBuf = null;
    }
    if (bakBuf && bakBuf.length > 0) {
      const poisoned = bakBuf.includes(Buffer.from(MARKER));
      if (poisoned) {
        row.state = "bak_poisoned";
        row.note = "基线里含 dsh-purge 标记（等于把已打补丁的稿当原版）";
        row.write = opts.force;
      } else {
        row.state = "bak_ok";
        row.note = currentBuf.equals(bakBuf) ? "当前文件与基线一致" : "当前文件已偏离基线";
      }
      if (!row.write) {
        rows.push(row);
        continue;
      }
    } else if (bakBuf && bakBuf.length === 0) {
      row.state = "bak_zero";
      row.write = true;
    } else {
      row.state = "bak_missing";
      row.write = true;
    }

    if (row.state === "bak_ok") {
      rows.push(row);
      continue;
    }
    if (!asar) {
      row.note = (row.note ? row.note + "；" : "") + "没有可用的原始 asar";
      rows.push(row);
      continue;
    }
    const rel = toAsarPath(appDir, fp);
    if (!rel || !asar.has(rel)) {
      row.state = asar ? "no_asar_entry" : row.state;
      row.note = (row.note ? row.note + "；" : "") + `asar 内无 ${rel || "(路径不在 app 目录下)"}`;
      rows.push(row);
      continue;
    }
    let pristine;
    try {
      pristine = asar.readFile(rel);
    } catch (e) {
      row.state = "asar_read_failed";
      row.note = String(e && e.message ? e.message : e);
      rows.push(row);
      continue;
    }
    if (pristine.length === 0) {
      row.state = "asar_empty";
      rows.push(row);
      continue;
    }
    if (pristine.includes(Buffer.from(MARKER))) {
      row.state = "asar_poisoned";
      row.note = "官方备份里已有 dsh-purge 标记，不能当基线";
      rows.push(row);
      continue;
    }
    row.pristineBytes = pristine.length;
    row.currentBytes = currentBuf.length;
    if (opts.write) {
      try {
        atomicWrite(bak, pristine);
        row.state = "rebuilt";
        row.written = true;
      } catch (e) {
        row.state = "write_failed";
        row.note = String(e && e.message ? e.message : e);
      }
    } else {
      row.state = "rebuildable";
    }
    rows.push(row);
  }

  const tally = {};
  for (const r of rows) tally[r.state] = (tally[r.state] || 0) + 1;

  if (opts.json) {
    console.log(JSON.stringify({ aiBase, appDir, asarPath, dryRun: !opts.write, tally, rows }, null, 2));
    return;
  }

  console.log(`插件:      ${pkgDir}`);
  console.log(`宿主 aiBase: ${aiBase}`);
  console.log(`app 目录:   ${appDir}`);
  console.log(`原始 asar:  ${asarPath}${asar ? "" : "  (不可用)"}`);
  console.log(`目标文件:   ${rows.length}   模式: ${opts.write ? "写入" : "只体检(dry-run)"}`);
  console.log("");
  const need = rows.filter((r) => r.write || r.state === "rebuildable");
  if (need.length === 0) {
    console.log("基线齐全，无需重建。");
  } else {
    console.log("需要重建基线（宿主原文件已被改写、旁边却没有正确基线）：");
    for (const r of need) {
      const size = r.pristineBytes ? `原版 ${r.pristineBytes}B / 当前 ${r.currentBytes}B` : r.note || r.state;
      console.log(`  [${r.state}] ${path.relative(appDir, r.file) || r.file}  (${size})`);
    }
  }
  const bad = rows.filter((r) => /poison|failed|no_asar|empty/.test(r.state));
  if (bad.length) {
    console.log("\n无法自动重建（需人工处理）：");
    for (const r of bad) console.log(`  [${r.state}] ${r.file}  ${r.note}`);
  }
  console.log(`\n统计: ${Object.entries(tally).map(([k, v]) => `${k}=${v}`).join("  ")}`);
  if (!opts.write && need.length) console.log("\n加 --write 执行重建。");
  if (bad.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(String(e && e.stack ? e.stack : e));
  process.exit(1);
});
