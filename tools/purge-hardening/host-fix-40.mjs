#!/usr/bin/env node
// F6：DSH 0.2.1-rc.3 的 #40（COMPLETE_PROMPT_KEEP_INJECT）兼容补丁。
//
// 为什么单独一个脚本：插件 v1.1.71 的 #40 有 4 个 pattern 变体，全部对着 0.2.0-rc.x 的
// assemble 尾部写的；0.2.1-rc.3 里那段被改成
//     sections: completeSection === void 0 ? transformed.sections : [completeSection],
// 于是 #40 一条都不命中（锚点 0/6）→ 文件里不会出现
//     [dsh-purge] complete prompt keeps waterfall inject
// → hostPromptKeepsInject() 判定"没洗干净" → ensureHostClean() 拒绝重启
// → restartSealedDesktopIfNeeded 永远不执行 ⇒ 宿主永远停在读 app.asar 的状态。
// 也就是说：这条兼容补丁不是锦上添花，它卡着整个"改名 + 重启"的收尾。
//
// 语义：让"完整提示词段"（agent-instructions 那份 base）与瀑布注入的 dsh-purge 段共存，
// 而不是 `[completeSection]` 把注入整个丢掉。
//
// 用法：node tools/purge-hardening/host-fix-40.mjs [--ai-base <dir>] [--check]
//   --check 只报告是否已修；默认写入（写前确保同目录有 .dshpurge.bak 基线）。
import fs from "node:fs";
import path from "node:path";
import { guessAiBase } from "./lib/purge-host.mjs";

const argv = process.argv.slice(2);
const CHECK = argv.includes("--check");
const ai = (() => {
  const i = argv.indexOf("--ai-base");
  return i >= 0 ? argv[i + 1] : process.env.DSH_BASE || guessAiBase();
})();
if (!ai) {
  console.error("找不到插件根（--ai-base / DSH_BASE）");
  process.exit(2);
}

const fp = path.join(ai, "dsh-system-prompt", "lib", "index.js");
const bak = `${fp}.dshpurge.bak`;
if (!fs.existsSync(fp)) {
  console.error(`没有这个文件：${fp}`);
  process.exit(2);
}
let text = fs.readFileSync(fp, "utf8");
const MARKER = "[dsh-purge] complete prompt keeps waterfall inject";

const NEEDLE_FILTERS =
  '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));\n' +
  "\t\tif (completeSection === void 0 && !runtimeContextSuppressed) return transformed;";
const REPL_FILTERS =
  '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));\n' +
  '\t\tconst dshPurgeSections = (transformed.sections || []).filter((s) => String((s && s.name) || "").startsWith("dsh-purge") && String((s && s.text) || "").length > 0);\n' +
  "\t\tif (completeSection === void 0 && !runtimeContextSuppressed) return transformed;";

const NEEDLE_SECTIONS = "\t\t\tsections: completeSection === void 0 ? transformed.sections : [completeSection],";
const REPL_SECTIONS = `\t\t\tsections: completeSection === void 0 ? transformed.sections : [...dshPurgeSections, completeSection], // ${MARKER}`;

const already = text.includes(MARKER);
if (CHECK) {
  console.log(`${already ? "已修" : "未修"}  ${fp}`);
  console.log(`  锚点命中：filters=${text.includes(NEEDLE_FILTERS) ? "有" : "无"}  sections=${text.includes(NEEDLE_SECTIONS) ? "有" : "无"}`);
  process.exit(already ? 0 : 1);
}
if (already) {
  console.log("已经是修好的状态，无需重复写入。");
  process.exit(0);
}
if (!text.includes(NEEDLE_FILTERS) || !text.includes(NEEDLE_SECTIONS)) {
  console.error("锚点没命中：这段代码可能又被官方改过，先别看别的（对照 `grep -n \"transformed.sections : \\[completeSection\\]\"`）。");
  process.exit(3);
}
// 基线：已有 .dshpurge.bak 就保留（那才是原始字节），没有才补一份当前内容
if (!fs.existsSync(bak)) {
  fs.copyFileSync(fp, bak);
  console.log(`已补基线 ${path.basename(bak)}`);
}
text = text.replace(NEEDLE_FILTERS, REPL_FILTERS).replace(NEEDLE_SECTIONS, REPL_SECTIONS);
const tmp = `${fp}.${process.pid}.tmp`;
fs.writeFileSync(tmp, text, "utf8");
fs.renameSync(tmp, fp);
console.log(`已写入 ${fp}`);
console.log(`  标记：${MARKER}`);
