#!/usr/bin/env node
// dsh-purge 体检器（只读）：把插件自己"说不清"的三类事实摊开——
//   1) 回滚基线是否真的存在且干净（.dshpurge.bak 的存在性 / 0 字节 / 被污染）
//   2) 补丁状态是否真的一致（applied 与 pending 双口径、skipped 里混着锚点失配）
//   3) 版本是否已经漂移（插件 dshTarget vs 本机 DSH 版本）与注入/覆盖/shim 现状
// 不写任何文件；退出码 1 表示存在红旗。
//
// 用法：node tools/purge-hardening/doctor.mjs [--json] [--ai-base <dir>] [--purge <dir>]
import fs from "node:fs";
import path from "node:path";
import { openAsar } from "./lib/asar-read.mjs";
import {
  dshHomeDir,
  guessAiBase,
  guessResourcesDir,
  hostLayout,
  loadPurgeCore,
  purgeVersion,
  resolveHostPaths,
  resolvePurgePackage,
  targetPathList,
  toAsarPath,
} from "./lib/purge-host.mjs";

const BAK_SUFFIX = ".dshpurge.bak";
const MARKER = "dsh-purge";

function parseArgs(argv) {
  const o = { json: false, aiBase: "", purge: "", resources: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--ai-base") o.aiBase = argv[++i] || "";
    else if (a === "--purge") o.purge = argv[++i] || "";
    else if (a === "--resources") o.resources = argv[++i] || "";
    else if (a === "-h" || a === "--help") {
      console.log("用法: doctor.mjs [--json] [--ai-base <dir>] [--purge <dir>]");
      process.exit(0);
    }
  }
  return o;
}

function readJson(fp) {
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return null;
  }
}

function baselineAudit(paths, appDir, asar) {
  const rows = [];
  for (const fp of paths) {
    const bak = fp + BAK_SUFFIX;
    const row = { file: fp, state: "ok" };
    let cur = null;
    try {
      cur = fs.readFileSync(fp);
    } catch {
      row.state = "target_missing";
      rows.push(row);
      continue;
    }
    let bakBuf = null;
    try {
      bakBuf = fs.readFileSync(bak);
    } catch {
      bakBuf = null;
    }
    if (!bakBuf) {
      row.state = "bak_missing";
      const rel = toAsarPath(appDir, fp);
      row.rebuildable = Boolean(asar && rel && asar.has(rel));
    } else if (bakBuf.length === 0) {
      row.state = "bak_zero";
      row.rebuildable = true;
    } else if (bakBuf.includes(Buffer.from(MARKER))) {
      row.state = "bak_poisoned";
      row.rebuildable = true;
    } else {
      row.drift = !cur.equals(bakBuf);
      row.bakBytes = bakBuf.length;
      row.curBytes = cur.length;
    }
    rows.push(row);
  }
  return rows;
}

function summarize(rows) {
  const t = {};
  for (const r of rows) t[r.state] = (t[r.state] || 0) + 1;
  return t;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkgDir = resolvePurgePackage(opts.purge);
  const pkg = purgeVersion(pkgDir);
  const aiBase = opts.aiBase || process.env.DSH_BASE || guessAiBase();
  if (!aiBase) {
    // 宿主可能是"装了但没解包"（跑在 sealed app.asar 里）。这不是装错，是清洗无处落地，
    // 必须单独判一次，否则只会甩一句"找不到插件根"让人以为环境坏了。
    const resDir = guessResourcesDir(opts.resources);
    const lay = resDir ? hostLayout(resDir) : null;
    if (lay && lay.sealed) {
      const sz = (p) => {
        try {
          return `${fs.statSync(p).size} B`;
        } catch {
          return "缺失";
        }
      };
      console.log("dsh-purge 体检（只读）\n");
      console.log(`  插件       ${pkgDir}  v${pkg.version}  dshTarget=${pkg.dshTarget}`);
      console.log(`  宿主布局   sealed（只有 app.asar，没有 resources/app 解包目录）`);
      console.log(`             ${lay.resourcesDir}`);
      console.log(`  app.asar   ${sz(lay.asar)}${lay.hasAsarBak ? `   bak=${sz(lay.asarBak)}` : "   bak=无"}`);
      console.log("\n[判定] 清洗当前未生效：宿主直接从归档加载代码，补丁没有落脚点，也读不到任何 .dshpurge.bak。");
      console.log("       这不是「补丁丢了」，而是宿主被重新封成 asar（重启/换版都会这样）。");
      console.log("       恢复顺序：先让 purge 解包（purge_apply，会解 app.asar 并重启一次），");
      console.log("       再重建基线 node tools/purge-hardening/rebuild-baseline.mjs（源用官方 pristine asar）。");
      process.exit(3);
    }
    console.error("找不到 DSH 插件根（--ai-base / DSH_BASE / --resources 均未命中）");
    process.exit(2);
  }
  const host = resolveHostPaths(aiBase);
  const { mod } = await loadPurgeCore({ pkgDir, aiBase });
  const { paths } = targetPathList(mod, aiBase);

  const appPkg = readJson(host.appPkg) || {};
  const dshPkg = readJson(path.join(host.dshDir, "package.json")) || {};
  const desktopPkg = readJson(path.join(host.dshDir, "node_modules", "@deepseek-ai", "dsh-desktop", "package.json")) || {};

  // 原始字节的来源：优先 app.asar.bak，其次 app.asar（官方封装、不含 dsh-purge 标记时同样可信）。
  let asar = null;
  const asarState = { bakExists: fs.existsSync(host.asarBak), asarExists: fs.existsSync(host.asar), source: "" };
  for (const [label, fp] of [
    ["app.asar.bak", host.asarBak],
    ["app.asar", host.asar],
  ]) {
    if (!fs.existsSync(fp)) continue;
    try {
      asar = openAsar(fp);
      asarState.source = label;
      break;
    } catch {
      asar = null;
    }
  }
  asarState.bakReadable = Boolean(asar);


  const rows = baselineAudit(paths, host.appDir, asar);
  const tally = summarize(rows);
  const drift = rows.filter((r) => r.drift);

  const status = await mod.patchStatus(aiBase, mod.ALL_PATCHES);
  const byId = new Map(mod.ALL_PATCHES.map((p) => [p.id, p]));
  const statusTally = {};
  const problems = [];
  for (const [id, st] of Object.entries(status)) {
    statusTally[st] = (statusTally[st] || 0) + 1;
    if (st === "pending" || st === "unmatched" || st === "missing_file") {
      const p = byId.get(Number(id)) || {};
      problems.push({ id: Number(id), name: p.name || "", status: st, optional: Boolean(p.optional), strictFiles: Boolean(p.strictFiles) });
    }
  }
  const softSkipped = [];
  for (const [id, st] of Object.entries(status)) {
    if (st !== "skipped") continue;
    const p = byId.get(Number(id)) || {};
    softSkipped.push({ id: Number(id), name: p.name || "", status: st, optional: Boolean(p.optional) });
  }

  const displayRows = (() => {
    try {
      return mod.groupPatchesForDisplay(mod.ALL_PATCHES, status, "desktop");
    } catch {
      return null;
    }
  })();
  const displayTally = (() => {
    try {
      return mod.tallyDisplayPatches(displayRows || []);
    } catch {
      return null;
    }
  })();

  // 锚点漂移探测：skipped/unmatched 到底是"设计跳过"还是"上游改了文案，补丁已失效"。
  const anchors = [];
  for (const row of [...problems, ...softSkipped]) {
    const p = byId.get(row.id);
    if (!p) continue;
    const reps = Array.isArray(p.replacements) ? p.replacements : (p.patterns || []).map((pat) => ({ pattern: pat }));
    const files = mod.targetFiles(aiBase);
    const keys = Array.isArray(p.file) ? p.file : [p.file];
    const fp = keys.map((k) => (Array.isArray(files[k]) ? files[k][0] : files[k])).filter(Boolean)[0];
    let text = "";
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      text = "";
    }
    const lf = text.replace(/\r\n/g, "\n");
    let hit = 0;
    for (const r of reps) {
      const pat = r.pattern;
      let ok = false;
      try {
        if (pat instanceof RegExp) {
          const re = new RegExp(pat.source, pat.flags.replace(/g/g, ""));
          ok = re.test(text) || re.test(lf);
        } else if (typeof pat === "string") {
          ok = text.includes(pat) || lf.includes(pat);
        }
      } catch {
        ok = false;
      }
      if (ok) hit += 1;
    }
    anchors.push({ id: row.id, name: row.name, status: row.status, anchorsHit: hit, anchorsTotal: reps.length, drift: reps.length > 0 && hit === 0 });
  }


  const applied = readJson(path.join(dshHomeDir(), "dsh-purge", "applied.json"));
  const overrideState = readJson(path.join(dshHomeDir(), "dsh-purge", "override-state.json"));
  const injectFile = path.join(dshHomeDir(), "prompt-inject.md");
  let injectBytes = null;
  try {
    injectBytes = fs.statSync(injectFile).size;
  } catch {
    injectBytes = null;
  }
  const shimBackups = path.join(dshHomeDir(), "dsh-purge", "shim-backups");
  const shimInfo = { dir: mod.findShimDir?.() || "", files: {}, shimBackupsExists: fs.existsSync(shimBackups) };
  for (const name of ["dsh.cmd", "dsh.ps1", "dsh"]) {
    const fp = shimInfo.dir ? path.join(shimInfo.dir, name) : "";
    shimInfo.files[name] = fp ? mod.shimFileStatus(fp) : "unknown";
  }

  const flags = [];
  const bakNeed = (tally.bak_missing || 0) + (tally.bak_zero || 0) + (tally.bak_poisoned || 0);
  const rebuildable = rows.filter((r) => (r.state === "bak_missing" || r.state === "bak_zero" || r.state === "bak_poisoned") && r.rebuildable).length;
  if (bakNeed > 0) {
    flags.push(
      `回滚基线不完整：${bakNeed}/${rows.length} 个目标没有可用基线` +
        `（其中 ${rebuildable} 个可从 app.asar.bak 重建，${bakNeed - rebuildable} 个在宿主目录外、官方 asar 里没有原版）` +
        `——purge_revert 对这些文件等于空转`
    );
  }
  if ((tally.bak_poisoned || 0) > 0) flags.push(`基线被污染：${tally.bak_poisoned} 份 .dshpurge.bak 里含 dsh-purge 标记，revert 会把"已打补丁稿"盖回去`);
  const hardProblems = problems.filter((p) => !p.optional);
  if (problems.length) flags.push(`非 applied 补丁：${problems.length} 条（其中非 optional ${hardProblems.length} 条）——skipped 里混着锚点失配，UI 不会区分`);
  const drifted = anchors.filter((a) => a.drift);
  if (drifted.length) flags.push(`锚点漂移：${drifted.map((a) => `#${a.id}`).join(" ")} 的 pattern 在宿主里一条都不命中，补丁已实际失效但只报 ${drifted[0].status}`);
  if (applied && typeof applied.sha === "string" && applied.sha.startsWith("apply:")) {
    flags.push(`applied.json 是占位戳 "${applied.sha}"：reapply.js 把占位戳永久判为"已对齐"，与宿主内容无关`);
  }
  const installedVersion = desktopPkg.version || dshPkg.version || appPkg.version || "";
  const target = String(pkg.dshTarget || "");
  if (target && installedVersion && !installedVersion.startsWith(target.replace(/^[^0-9]*/, "").split("-")[0])) {
    flags.push(`版本漂移：插件 dshTarget=${target}，本机 DSH=${installedVersion}`);
  }
  if (displayTally && displayTally.total !== mod.ALL_PATCHES.length) {
    flags.push(`同一屏两个分母：原始补丁 ${mod.ALL_PATCHES.length} 条 / 展示分组 ${displayTally.total} 条（描述与正文分母不一致）`);
  }

  const report = {
    purge: { pkgDir, version: pkg.version, dshTarget: pkg.dshTarget },
    host: { aiBase, appDir: host.appDir, dshVersion: installedVersion, surface: process.env.DSH_SURFACE },
    asar: asarState,
    baseline: { total: rows.length, tally, rows: rows.filter((r) => r.state !== "ok" || r.drift) },
    patches: { raw: mod.ALL_PATCHES.length, displayTally, statusTally, problems, softSkipped, anchors },
    state: {
      appliedStamp: applied,
      placeholderStamp: Boolean(applied && String(applied.sha || "").startsWith("apply:")),
      overrideCustomized: overrideState ? overrideState.customized : null,
      injectFile,
      injectBytes,
      shim: shimInfo,
    },
    flags,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = flags.length ? 1 : 0;
    return;
  }

  const line = (k, v) => console.log(`  ${k.padEnd(14)} ${v}`);
  console.log("dsh-purge 体检（只读）");
  line("插件", `${pkgDir}  v${pkg.version}  dshTarget=${pkg.dshTarget || "?"}`);
  line("宿主", `${aiBase}`);
  line("DSH 版本", `${installedVersion || "?"}   surface=${process.env.DSH_SURFACE}`);
  line("原始 asar", `bak=${asarState.bakExists ? "有" : "无"} readable=${asarState.bakReadable}`);

  console.log("\n[1] 回滚基线");
  line("目标文件", String(rows.length));
  for (const [k, v] of Object.entries(tally)) line(k, String(v));
  if (drift.length) line("与基线不同", `${drift.length} 个（已打补丁后的正常差异，非异常）`);
  if (bakNeed > 0) {
    for (const r of rows.filter((x) => /bak_missing|bak_zero|bak_poisoned/.test(x.state)).slice(0, 8)) {
      line("  缺", `${path.relative(host.appDir, r.file) || r.file}  [${r.state}${r.rebuildable ? " 可从 asar 重建" : ""}]`);
    }
  }

  console.log("\n[2] 补丁状态");
  line("原始补丁", `${mod.ALL_PATCHES.length} 条（含 na/不适用）`);
  for (const [k, v] of Object.entries(statusTally)) line(`raw:${k}`, String(v));
  if (displayTally) {
    line("UI 口径", `applied=${displayTally.applied}/${displayTally.total}  pending=${displayTally.pending}  skipped=${displayTally.skipped}  ready=${displayTally.ready}`);
  }
  if (problems.length) {
    console.log("  非 applied：");
    for (const p of problems.slice(0, 12)) line(`   #${p.id}`, `${p.status}  ${p.name}${p.optional ? " (optional)" : ""}`);
  }
  if (softSkipped.length) {
    line("skipped", `${softSkipped.length} 条：${softSkipped.map((s) => `#${s.id}`).join(" ")}`);
  }
  if (anchors.length) {
    console.log("  锚点探测（pattern 在宿主文本里的命中数）：");
    for (const a of anchors.slice(0, 12)) {
      line(`   #${a.id}`, `${a.status}  ${a.anchorsHit}/${a.anchorsTotal} 命中${a.drift ? "  ← 漂移，补丁已失效" : ""}  ${a.name}`);
    }
  }

  console.log("\n[3] 状态戳与注入");
  line("applied.json", applied ? JSON.stringify(applied) : "无");
  line("占位戳", report.state.placeholderStamp ? "是（永久判为已对齐）" : "否");
  line("override", `customized=${report.state.overrideCustomized}`);
  line("注入文件", `${injectFile}  ${injectBytes == null ? "不存在" : injectBytes + "B"}`);
  line("shim 目录", shimInfo.dir || "(无)");
  line("shim 文件", Object.entries(shimInfo.files).map(([k, v]) => `${k}=${v}`).join("  "));
  line("shim 备份", shimInfo.shimBackupsExists ? "有" : "无（hasBackup 不统计它）");

  console.log("\n[4] 红旗");
  if (!flags.length) console.log("  无");
  for (const f of flags) console.log(`  - ${f}`);

  process.exitCode = flags.length ? 1 : 0;
}

main().catch((e) => {
  console.error(String(e && e.stack ? e.stack : e));
  process.exit(1);
});
