#!/usr/bin/env node
// dsh-purge 回滚/备份行为自测（沙箱 fixture，不碰真实宿主）。
//
// 覆盖三个不变量：
//   A 正常回滚：① backupAll 写出基线 ② revertAll 把目标还原成原字节 ③ 基线被消费掉
//   B 空基线保护：基线是 0 字节时，revertAll 绝对不能拿它覆盖目标（否则宿主文件被清零）
//   C 备份失败可见：目标旁无法建基线时，backupAll 必须把错误交回来（而不是静默）
//
// 用法：node tools/purge-hardening/selftest.mjs [--json]
// 退出码 0=全绿；1=有断言失败（1.1.71 原版在 B 上会失败）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPurgeCore, resolvePurgePackage } from "./lib/purge-host.mjs";

const BAK = ".dshpurge.bak";

function makeFixture(root, files) {
  const aiBase = path.join(root, "app", "dsh", "node_modules", "@deepseek-ai");
  for (const [rel, content] of Object.entries(files)) {
    const fp = path.join(aiBase, ...rel.split("/"));
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content, "utf8");
  }
  return aiBase;
}

function read(fp) {
  try {
    return fs.readFileSync(fp, "utf8");
  } catch {
    return null;
  }
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const BASE_FILES = {
  "dsh-agent-instructions/lib/index.js": "export const WORKSPACE_CONTEXT_INTRO = \"official\";\n",
  "dsh-web-app/cordis.patch.yml": "plugins:\n  - id: dsh-web-app\n",
  "dsh-settings/lib/index.js": "export const mode = \"default\";\n",
};

async function main() {
  const json = process.argv.includes("--json");
  const pkgDir = resolvePurgePackage();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "purge-selftest-"));
  const log = json ? () => {} : console.log;
  if (!json) console.log(`插件: ${pkgDir}\n沙箱: ${tmpRoot}\n`);

  // ---- A 正常回滚 ----
  const aiA = makeFixture(path.join(tmpRoot, "A"), BASE_FILES);
  const { mod } = await loadPurgeCore({ pkgDir, aiBase: aiA });
  const made = await mod.backupAll(aiA);
  const targets = Object.keys(BASE_FILES).map((rel) => path.join(aiA, ...rel.split("/")));
  check(
    "A1 backupAll 为每个目标写出 .dshpurge.bak",
    targets.every((fp) => fs.existsSync(fp + BAK)),
    `made=${made.made.length} errors=${made.errors.length}`
  );
  for (const fp of targets) fs.writeFileSync(fp, read(fp) + "// dsh-purge patched\n", "utf8");
  const revA = await mod.revertAll(aiA);
  check(
    "A2 revertAll 还原成原字节",
    targets.every((fp, i) => read(fp) === Object.values(BASE_FILES)[i]),
    `reverted=${revA.reverted.length} skipped=${revA.skipped.length} errors=${revA.errors.length}`
  );
  check("A3 基线被消费（不残留）", targets.every((fp) => !fs.existsSync(fp + BAK)));

  // ---- B 空基线保护（关键回归位）----
  const aiB = makeFixture(path.join(tmpRoot, "B"), BASE_FILES);
  const targetsB = Object.keys(BASE_FILES).map((rel) => path.join(aiB, ...rel.split("/")));
  for (const fp of targetsB) {
    fs.writeFileSync(fp, read(fp) + "// dsh-purge patched\n", "utf8");
    fs.writeFileSync(fp + BAK, ""); // 崩溃留下的 0 字节占位
  }
  const before = targetsB.map((fp) => read(fp));
  const revB = await mod.revertAll(aiB);
  const clobbered = targetsB.filter((fp) => (read(fp) || "").length === 0);
  check(
    "B1 0 字节基线绝不清空宿主文件",
    clobbered.length === 0,
    clobbered.length ? `被清零 ${clobbered.length} 个（这是可逆性灾难）` : `errors=${revB.errors.length}`
  );
  check("B2 0 字节基线被当错误上报", revB.errors.length > 0, `errors=${JSON.stringify(revB.errors.slice(0, 2))}`);
  check("B3 目标内容保持原样", targetsB.every((fp, i) => read(fp) === before[i]));

  // ---- C 基线中毒防护 + 已有 bak 不被覆盖 ----
  const aiC = makeFixture(path.join(tmpRoot, "C"), {
    ...BASE_FILES,
    // 这份目标已经被打过补丁（含标记），基线绝不能是它自己
    "dsh-tools/lib/index.js": "export const x = 1; // dsh-purge patched\n",
  });
  const resC = await mod.backupAll(aiC);
  const marked = path.join(aiC, "dsh-tools", "lib", "index.js");
  check(
    "C1 已打补丁的目标不建基线（防中毒）",
    !fs.existsSync(marked + BAK) && (resC.skippedMarked || []).length > 0,
    `skippedMarked=${(resC.skippedMarked || []).length} made=${resC.made.length}`
  );
  check("C2 未打补丁的目标照常建基线", resC.made.length >= 3, `made=${resC.made.length}`);

  const aiD = makeFixture(path.join(tmpRoot, "D"), BASE_FILES);
  const firstD = path.join(aiD, ...Object.keys(BASE_FILES)[0].split("/"));
  fs.mkdirSync(firstD + BAK, { recursive: true }); // 同名目录占位：不能崩，也不能覆盖
  const resD = await mod.backupAll(aiD);
  check(
    "C3 目标旁已有同名目录时跳过且不影响其它目标",
    resD.made.length === Object.keys(BASE_FILES).length - 1,
    `made=${resD.made.length} errors=${resD.errors.length}`
  );

  const failed = results.filter((r) => !r.ok);
  if (json) console.log(JSON.stringify({ pkgDir, tmpRoot, results }, null, 2));
  else console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败: ${failed.map((f) => f.name).join("; ")}` : ""}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  console.error(String(e && e.stack ? e.stack : e));
  process.exit(1);
});
