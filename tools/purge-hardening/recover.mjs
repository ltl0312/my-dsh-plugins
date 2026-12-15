#!/usr/bin/env node
// 一条命令把 dsh-purge 的加固与基线恢复到"当前该有的状态"。
//
// 为什么需要它：加固补丁写在插件目录的 lib/core.js 里，而
//   · 插件重装（profile package.json 里是 file:./vendor/dsh-purge-*.tgz）会把 lib/ 整个换回原版；
//   · 宿主重启/换版可能把 resources/app 收回去、只留 sealed app.asar，补丁与 .dshpurge.bak 一起消失。
// 两种情况都不是"用户做错了"，所以这里做成幂等的一步：
//
//   1) 插件源码：缺哪条加固补哪条（patch-plugin --apply，已打过就跳过）
//   2) 行为自检：跑 selftest，必须 9/9
//   3) 宿主布局：sealed ⇒ 打印"需要先 purge_apply 解包"；unpacked ⇒ 重建基线 + 体检
//
// 用法：node tools/purge-hardening/recover.mjs [--apply] [--resources <dir>] [--ai-base <dir>]
//   不带 --apply 时只做检测与计划（默认，不会写文件）。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guessAiBase, guessResourcesDir, hostLayout, resolvePurgePackage } from "./lib/purge-host.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
function flag(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] || "" : "";
}
const RES = flag("--resources");
const AI = flag("--ai-base");

function run(script, args = []) {
  const fp = path.join(HERE, script);
  try {
    const out = execFileSync(process.execPath, [fp, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ""}${e.stderr || ""}`, code: e.status };
  }
}

const step = (n, title) => console.log(`\n[${n}] ${title}`);

const pkgDir = resolvePurgePackage();
console.log(`dsh-purge 加固恢复  插件=${pkgDir}  ${APPLY ? "（写入模式）" : "（只检测）"}`);

// 1) 插件源码加固
step(1, "插件源码加固（9 处，幂等）");
const status = run("patch-plugin.mjs", ["--status"]);
const missing = (status.out.match(/可打/g) || []).length;
const done = (status.out.match(/已打/g) || []).length;
const broken = (status.out.match(/定位失败/g) || []).length;
console.log(`  已打 ${done} / 待打 ${missing} / 锚点失配 ${broken}`);
if (broken) {
  console.log("  ⚠ 插件版本可能变了，锚点需重对；本次不写入。");
  process.exitCode = 1;
} else if (missing && APPLY) {
  const r = run("patch-plugin.mjs", ["--apply"]);
  console.log(r.out.trim().split("\n").map((l) => `  ${l}`).join("\n"));
  if (!r.ok) process.exitCode = 1;
} else if (missing) {
  console.log("  计划：node tools/purge-hardening/patch-plugin.mjs --apply");
}

// 2) 行为自检
step(2, "回滚链路自检");
const st = run("selftest.mjs");
const pass = (st.out.match(/^PASS/gm) || []).length;
const fail = (st.out.match(/^FAIL/gm) || []).length;
console.log(`  PASS ${pass} / FAIL ${fail}${pass + fail ? `  —— ${pass}/${pass + fail}` : ""}`);
if (fail) {
  console.log("  ⚠ 回滚链路仍不健康，先别 apply/revert：");
  console.log(st.out.split("\n").filter((l) => l.startsWith("FAIL")).map((l) => `    ${l}`).join("\n"));
  process.exitCode = 1;
}

// 3) 宿主布局
step(3, "宿主布局与基线");
const resDir = RES || guessResourcesDir(RES) || (AI ? path.resolve(AI, "..", "..", "..") : "");
const lay = resDir ? hostLayout(resDir) : null;
const aiBase = AI || process.env.DSH_BASE || guessAiBase();
if (!lay) {
  console.log("  找不到 resources 目录（用 --resources 指定）");
  process.exitCode = 1;
} else if (lay.sealed) {
  console.log(`  sealed：只有 app.asar（${fs.statSync(lay.asar).size} B），没有 resources/app`);
  console.log("  ⇒ 清洗当前不可能生效，也没有地方放基线。");
  console.log("  ⇒ 恢复顺序：purge_apply（解包 + 重启一次）→ 再跑本脚本 --apply");
  process.exitCode = process.exitCode || 4;
} else {
  console.log(`  unpacked：${lay.appDir}${lay.hasAsarBak ? "（app.asar.bak 在）" : "（无 app.asar.bak，基线源改用 app.asar）"}`);
  if (APPLY) {
    const rb = run("rebuild-baseline.mjs", ["--write", ...(AI ? ["--ai-base", aiBase] : [])]);
    const nc = (rb.out.match(/no_asar_entry/g) || []).length;
    console.log(`  重建基线：${rb.ok ? "完成" : "失败"}${nc ? `（有 ${nc} 行 no_asar_entry，见输出）` : ""}`);
    if (!rb.ok) process.exitCode = 1;
  } else {
    console.log("  计划：node tools/purge-hardening/rebuild-baseline.mjs --write");
  }
  const doc = run("doctor.mjs", [...(AI ? ["--ai-base", aiBase] : []), "--json"]);
  if (doc.ok) {
    try {
      const j = JSON.parse(doc.out);
      const red = (j.redFlags || j.redflags || []).length;
      console.log(`  体检：红旗 ${red} 条${red ? "（见 doctor.mjs 详细输出）" : ""}`);
    } catch {
      console.log("  体检：输出无法解析，单独跑 doctor.mjs 看");
    }
  }
}

console.log("\n完成。" + (APPLY ? "" : " 这只是检测；确认后加 --apply。"));
