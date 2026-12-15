// 定位 dsh-purge 与本机 DSH 宿主（桌面版解包目录），并以"桌面面"口径加载 core.js。
// 关键点：purge 的 detectSurface() 认 DSH_SURFACE 环境变量，findAiBase() 认 DSH_BASE。
// 不设置这两个变量时，裸 node 里 gatherState() 会误判成 web 面、ai_base 落到
// C:\Users\<u>\node_modules\@deepseek-ai，于是 43 条补丁显示 na、状态全错。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function homeDir() {
  return process.env.USERPROFILE || os.homedir();
}

export function dshHomeDir() {
  return process.env.DSH_HOME || path.join(homeDir(), ".dsh");
}

// 在 ~/.dsh/profiles/<profile>/node_modules/dsh-purge 里找插件包；也可用 DSH_PURGE_PKG 指定。
export function resolvePurgePackage(explicit = "") {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.DSH_PURGE_PKG) candidates.push(process.env.DSH_PURGE_PKG);
  const profilesDir = path.join(dshHomeDir(), "profiles");
  let names = [];
  try {
    names = fs.readdirSync(profilesDir);
  } catch {
    names = [];
  }
  for (const name of names) candidates.push(path.join(profilesDir, name, "node_modules", "dsh-purge"));
  for (const dir of candidates) {
    const core = path.join(dir, "lib", "core.js");
    if (fs.existsSync(core)) return dir;
  }
  throw new Error(`找不到 dsh-purge 包（试过：${candidates.slice(0, 4).join(" | ")}）`);
}

export function purgeVersion(pkgDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

/** aiBase = <app>/dsh/node_modules/@deepseek-ai；appDir 是 resources/app 解包目录。 */
export function resolveHostPaths(aiBase) {
  const ai = path.resolve(aiBase);
  const dshDir = path.resolve(ai, "..", ".."); // …/@deepseek-ai/../.. = …/dsh
  const appDir = path.resolve(dshDir, "..");
  const resourcesDir = path.dirname(appDir);
  return {
    aiBase: ai,
    dshDir,
    appDir,
    resourcesDir,
    asarBak: path.join(resourcesDir, "app.asar.bak"),
    asar: path.join(resourcesDir, "app.asar"),
    appPkg: path.join(appDir, "package.json"),
  };
}

export function looksLikeAiBase(p) {
  return Boolean(p) && fs.existsSync(path.join(p, "dsh-agent-instructions", "lib"));
}

/** 默认猜：桌面版 DSH.exe 同级的 resources/app/dsh/node_modules/@deepseek-ai。 */
export function guessAiBase() {
  const env = process.env.DSH_BASE;
  if (env && looksLikeAiBase(env)) return path.resolve(env);
  const roots = ["D:\\Compiler\\DSH", path.join(homeDir(), "AppData", "Local", "Programs", "DSH"), "C:\\Program Files\\DSH"];
  for (const root of roots) {
    const ai = path.join(root, "resources", "app", "dsh", "node_modules", "@deepseek-ai");
    if (looksLikeAiBase(ai)) return ai;
  }
  return "";
}

/**
 * 按桌面面口径加载 core.js：先设 DSH_SURFACE/DSH_HOME/DSH_BASE，再 import。
 * 必须在 import 之前设置才能让模块级常量与后续 detectSurface() 都一致。
 */
export async function loadPurgeCore({ pkgDir, aiBase, surface = "desktop" } = {}) {
  const dir = pkgDir || resolvePurgePackage();
  const core = path.join(dir, "lib", "core.js");
  if (aiBase) process.env.DSH_BASE = aiBase;
  if (surface) process.env.DSH_SURFACE = surface;
  if (!process.env.DSH_HOME) process.env.DSH_HOME = dshHomeDir();
  const mod = await import(pathToFileURL(core).href);
  try {
    mod.applyRuntimeEnv?.();
  } catch {
    /* env 预处理失败不致命 */
  }
  return { mod, pkgDir: dir, corePath: core };
}

export function targetPathList(mod, aiBase) {
  const files = mod.targetFiles(aiBase);
  const out = [];
  for (const key of Object.keys(files)) {
    const v = files[key];
    for (const p of Array.isArray(v) ? v : [v]) {
      if (p && typeof p === "string" && !out.includes(p)) out.push(p);
    }
  }
  return { files, paths: out };
}

export function toAsarPath(appDir, absPath) {
  const rel = path.relative(appDir, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  return rel.split(path.sep).join("/");
}

/**
 * 宿主 resources 目录：解包目录不在时（宿主跑在 sealed app.asar 里）用它判断
 * "到底是没装，还是装了但没解包"。依次试 --resources、$DSH_RESOURCES、
 * DSH_BASE 推导、以及 D:\Compiler\DSH\resources 这类常见落点。
 */
export function guessResourcesDir(explicit = "") {
  const cands = [];
  if (explicit) cands.push(explicit);
  if (process.env.DSH_RESOURCES) cands.push(process.env.DSH_RESOURCES);
  if (process.env.DSH_BASE) {
    const base = path.resolve(process.env.DSH_BASE);
    cands.push(path.resolve(base, ".."), path.resolve(base, "..", ".."));
  }
  if (process.env.DSH_EXE) cands.push(path.resolve(path.dirname(process.env.DSH_EXE), "resources"));
  for (const drive of ["D:", "C:", "E:"]) {
    for (const name of ["Compiler\\DSH", "Program Files\\DSH Desktop", "DSH", "DSH Desktop"]) {
      cands.push(path.join(drive + path.sep, name, "resources"));
    }
  }
  for (const dir of cands) {
    try {
      if (fs.existsSync(path.join(dir, "app.asar")) || fs.existsSync(path.join(dir, "app"))) return dir;
    } catch {
      /* ignore */
    }
  }
  return "";
}

/** 宿主布局一眼看清：sealed（只有 app.asar）还是 unpacked（有 resources/app）。 */
export function hostLayout(resourcesDir) {
  const res = path.resolve(resourcesDir);
  const appDir = path.join(res, "app");
  const asar = path.join(res, "app.asar");
  const asarBak = path.join(res, "app.asar.bak");
  return {
    resourcesDir: res,
    appDir,
    asar,
    asarBak,
    aiBase: path.join(appDir, "dsh", "node_modules", "@deepseek-ai"),
    hasAppDir: fs.existsSync(appDir),
    hasAsar: fs.existsSync(asar),
    hasAsarBak: fs.existsSync(asarBak),
    sealed: !fs.existsSync(appDir) && fs.existsSync(asar),
  };
}
