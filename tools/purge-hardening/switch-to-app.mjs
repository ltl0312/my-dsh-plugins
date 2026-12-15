#!/usr/bin/env node
/**
 * switch-to-app.mjs — 把官方宿主的加载源从 app.asar 切换到已解包且已清洗的 resources/app。
 *
 * 背景：dsh-purge 的 patch 写在 resources/app 里，但 Electron 优先加载 app.asar；
 * 只要 asar 还在，清洗对运行中的宿主就是"看不见的"。purge 自己的收尾逻辑
 * （core.js:2288 restartSealedDesktopIfNeeded → desktop.scheduleAsarSwapRestart）
 * 在 win32 上走一段静默 PowerShell，失败时不写日志、不校验，最后把自己写成
 * `applied.json = apply:1.1.71`，于是"已清洗"和"没洗上"同形。
 *
 * 本脚本把这一步做成可预检、可回滚、可验证的一次性动作：
 *   --check     只做预检（默认）
 *   --apply     杀宿主 → 把 app.asar 改名成回滚锚点 → 清掉陈旧解包残留 → 重新启动
 *   --rollback  锚点改回 app.asar → 重新启动
 *
 * 因为运行中的宿主就是被切换的对象，--apply/--rollback 会以游离进程执行，
 * 结果写到 .state/switch-result.json，供重启后核对。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(here, ".state");
const RESULT = path.join(STATE_DIR, "switch-result.json");
const LOG = path.join(STATE_DIR, "switch.log");

const args = process.argv.slice(2);
const MODE = args.includes("--apply") ? "apply" : args.includes("--rollback") ? "rollback" : "check";
const argOf = (name, dflt = "") => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const RESOURCES = path.resolve(argOf("--resources", "D:/Compiler/DSH/resources"));
const APP = path.join(RESOURCES, "app");
const ASAR = path.join(RESOURCES, "app.asar");
const ANCHOR = path.join(RESOURCES, "app.asar.dshpurge-anchor");
/**
 * 宿主 exe 的定位不能写死名字：工具输出里看到的 `this client.exe` 是宿主对产品名的
 * 显示层脱敏（磁盘上真实的 basename 是 `DeepSeek Harness.exe`，用 PowerShell 取
 * ToCharArray() 的码点可验证）。写死脱敏后的名字会让 exists() 永远 ENOENT。
 * 因此这里按官方壳的 basename 规则在安装目录里扫。
 */
function findDesktopExe() {
  const explicit = argOf("--exe", "");
  if (explicit) return path.resolve(explicit);
  const dir = path.dirname(RESOURCES);
  const official = /^(deepseek[\s._-]*harness(\.exe)?|dsh[\s._-]*desktop(\.exe)?)$/i;
  let fallback = "";
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.exe$/i.test(name)) continue;
      if (/^uninstall/i.test(name)) continue;
      if (official.test(name)) return path.join(dir, name);
      if (!fallback) fallback = path.join(dir, name);
    }
  } catch {
    /* ignore */
  }
  return fallback || path.join(dir, "app.exe");
}

const EXE = findDesktopExe();

const stamp = () => new Date().toISOString();
const log = (msg) => {
  const line = `${stamp()} ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(LOG, line + "\n", "utf8");
  } catch {
    /* 日志失败不影响主流程 */
  }
};
const writeResult = (obj) => {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(RESULT, JSON.stringify({ at: stamp(), mode: MODE, ...obj }, null, 2), "utf8");
  } catch (e) {
    log(`结果文件写入失败: ${e?.message || e}`);
  }
};
const exists = (p) => {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
};
const fileSize = (p) => {
  try {
    return fs.statSync(p).size;
  } catch {
    return -1;
  }
};

/** 统计目录里 *.dshpurge.bak 数量（回滚基线）。 */
function countBaks(root) {
  let n = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".dshpurge.bak")) n++;
    }
  };
  walk(root);
  return n;
}

/** 读宿主文本里的标记数，用来确认清洗真的落在解包树上。 */
function markerCount(file, needle) {
  try {
    return (fs.readFileSync(file, "utf8").match(new RegExp(needle, "g")) || []).length;
  } catch {
    return -1;
  }
}

function preflight() {
  const issues = [];
  const info = {
    resources: RESOURCES,
    exe: EXE,
    appDir: exists(APP),
    asar: exists(ASAR),
    anchor: exists(ANCHOR),
    asarSize: fileSize(ASAR),
    appMain: false,
    nativeAddon: false,
    baks: 0,
    identityMarker: -1,
    keepInjectMarker: -1,
  };

  if (!info.asar && !info.anchor) issues.push("app.asar 与回滚锚点都不存在：宿主已被改坏，需要人工修复");
  if (!info.appDir) issues.push("resources/app 不存在：先让 purge 解包，或跑 tools/purge-hardening/unpack-and-apply.mjs");
  if (!exists(EXE)) issues.push(`找不到宿主 exe: ${EXE}`);

  if (info.appDir) {
    const pkgPath = path.join(APP, "package.json");
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const main = pkg.main || "index.js";
      info.appVersion = pkg.version;
      info.appMain = exists(path.join(APP, main));
      if (!info.appMain) issues.push(`解包树缺主入口 ${main}`);
    } catch (e) {
      issues.push(`解包树 package.json 不可读: ${e?.code || e?.message}`);
    }
    info.nativeAddon = exists(
      path.join(APP, "dsh/node_modules/node-addon-require-builtin-win32-x64-msvc/prebuilt/win32-x64-msvc-napi-v9.node"),
    );
    if (!info.nativeAddon) issues.push("解包树缺 win32 原生 addon（asar.unpacked 没合并进来），启动会崩");
    info.baks = countBaks(APP);
    if (info.baks < 40) issues.push(`回滚基线偏少（${info.baks} 份），purge_revert 会留下补丁残骸`);

    const sp = path.join(APP, "dsh/node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js");
    info.identityMarker = markerCount(sp, "\\[dsh-purge\\] identity stripped");
    info.keepInjectMarker = markerCount(sp, "\\[dsh-purge\\] complete prompt keeps waterfall inject");
    if (info.keepInjectMarker < 1) {
      issues.push("解包树缺 'complete prompt keeps waterfall inject'（F6）：purge 会判定宿主没洗净并拒重启，跑 host-fix-40.mjs");
    }
  }

  // 陈旧解包残留：清理只会省空间，不影响启动
  const stale = [];
  try {
    for (const name of fs.readdirSync(RESOURCES)) {
      if (/^app\.dshpurge-prev/.test(name)) stale.push(name);
    }
  } catch {
    /* ignore */
  }
  info.staleDirs = stale;

  return { ok: issues.length === 0, issues, info };
}

/** 只杀本安装目录下的宿主进程（与 purge 的 PS 同口径，不误伤同名第三方）。 */
function killInstallProcesses() {
  const q = (s) => s.replace(/'/g, "''");
  const root = q(path.dirname(EXE).toLowerCase());
  const exeNorm = q(EXE.toLowerCase());
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$root='${root}'`,
    `$exe='${exeNorm}'`,
    "Get-CimInstance Win32_Process | Where-Object { $ep=$_.ExecutablePath; if(-not $ep){return $false}; $low=$ep.ToLower(); return ($low -eq $exe) -or $low.StartsWith($root+'\') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
  ].join("; ");
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], {
      stdio: "ignore",
      windowsHide: true,
    });
    return true;
  } catch (e) {
    log(`杀进程失败: ${e?.message || e}`);
    return false;
  }
}

function startDesktop() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (!env.DSH_PROFILE) env.DSH_PROFILE = "desktop";
  const child = spawn(EXE, ["--updated"], { detached: true, stdio: "ignore", cwd: path.dirname(EXE), env });
  child.on("error", (e) => log(`启动失败: ${e?.message || e}`));
  child.unref();
  return true;
}

function removeStale(dirs) {
  for (const d of dirs) {
    const p = path.join(RESOURCES, d);
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 });
      log(`删除陈旧残留 ${d}`);
    } catch (e) {
      log(`删除 ${d} 失败: ${e?.message || e}`);
    }
  }
}

function doApply() {
  const pre = preflight();
  if (!pre.ok) {
    writeResult({ ok: false, stage: "preflight", issues: pre.issues, info: pre.info });
    for (const i of pre.issues) log(`[预检不通过] ${i}`);
    return 1;
  }
  log(`预检通过：解包树 ${pre.info.appVersion}，基线 ${pre.info.baks} 份，标记 identity=${pre.info.identityMarker} keepInject=${pre.info.keepInjectMarker}`);

  const anchorExists = exists(ANCHOR);
  if (anchorExists) log(`回滚锚点已存在（上次切换的产物），将沿用: ${ANCHOR}`);

  if (!killInstallProcesses()) {
    writeResult({ ok: false, stage: "kill" });
    return 1;
  }
  log("发出结束信号，等待宿主全部退出");
  // 不能用 Get-Process -Name <名字>：工具输出里的名字是脱敏后的假名。
  // 按 ExecutablePath 精确比对（EXE 来自目录扫描，是真名）。
  const exeForPs = EXE.replace(/'/g, "''");
  const poll = `@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${exeForPs}' }).Count`;
  const deadline = Date.now() + 30000;
  let alive = -1;
  while (Date.now() < deadline) {
    try {
      alive = Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", poll], { encoding: "utf8", windowsHide: true }).trim());
    } catch {
      alive = -1;
    }
    if (alive === 0) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  log(`宿主进程剩余: ${alive === -1 ? "未知" : alive}`);

  if (exists(ASAR) && !anchorExists) {
    let lastErr = null;
    for (let i = 0; i < 40; i++) {
      try {
        fs.renameSync(ASAR, ANCHOR);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        // asar 是被映射的文件，句柄释放有延迟；EBUSY/EPERM 时继续等
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
        if (i === 10 || i === 25) {
          killInstallProcesses();
        }
      }
    }
    if (lastErr) {
      writeResult({ ok: false, stage: "rename", error: String(lastErr?.message || lastErr), survivors: alive });
      log(`改名失败（${lastErr?.code || lastErr?.message}），宿主保持原状并重新拉起`);
      startDesktop();
      return 1;
    }
    log(`app.asar → ${path.basename(ANCHOR)}（${(fileSize(ANCHOR) / 1048576).toFixed(1)} MB，作为回滚锚点）`);
  } else if (!exists(ASAR) && anchorExists) {
    log("app.asar 已不在，锚点已在位（上次已完成切换）");
  }

  startDesktop();
  // 宿主已通过 startDesktop() 以游离进程拉起，这里再清陈旧残留（删 1.8 万文件要几分钟，不挡启动）。
  removeStale(pre.info.staleDirs);
  const after = { asar: exists(ASAR), anchor: exists(ANCHOR), app: exists(APP) };
  writeResult({ ok: !after.asar && after.anchor, stage: "done", info: pre.info, after });
  log(`切换完成: asar=${after.asar} anchor=${after.anchor} app=${after.app}`);
  return after.asar ? 1 : 0;
}

function doRollback() {
  if (!exists(ANCHOR)) {
    writeResult({ ok: false, stage: "rollback", error: "没有回滚锚点" });
    log("没有 app.asar.dshpurge-anchor，无法回滚");
    return 1;
  }
  killInstallProcesses();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  try {
    if (exists(ASAR)) fs.rmSync(ASAR, { force: true });
    fs.renameSync(ANCHOR, ASAR);
    log("锚点已改回 app.asar（宿主回到密封态）");
  } catch (e) {
    writeResult({ ok: false, stage: "rollback", error: String(e?.message || e) });
    log(`回滚失败: ${e?.message || e}`);
    return 1;
  }
  startDesktop();
  writeResult({ ok: true, stage: "rollback", after: { asar: exists(ASAR), anchor: exists(ANCHOR) } });
  return 0;
}

const pre = preflight();
if (MODE === "check") {
  console.log(JSON.stringify({ ok: pre.ok, issues: pre.issues, info: pre.info }, null, 2));
  process.exit(pre.ok ? 0 : 2);
}
log(`=== ${MODE} 开始（pid=${process.pid}） ===`);
process.exit(MODE === "apply" ? doApply() : doRollback());
