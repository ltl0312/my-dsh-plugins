import fs from "node:fs";

const p = "D:/Code/my-dsh-plugins/tools/purge-hardening/switch-to-app.mjs";
let t = fs.readFileSync(p, "utf8");
const before = t;
const BS = String.fromCharCode(92); // 单个反斜杠

const lines = t.split("\n");
const iRoot = lines.findIndex((l) => l.includes("path.dirname(EXE).replace("));
const iExe = lines.findIndex((l) => l.includes("EXE.toLowerCase().replace("));
if (iRoot < 0 || iExe < 0) throw new Error("找不到 192/193 行");

const indent = "  ";
lines[iRoot] = `${indent}const q = (s) => s.replace(/'/g, "''");`;
lines[iExe] = `${indent}const root = q(path.dirname(EXE).toLowerCase());`;
lines.splice(iExe + 1, 0, `${indent}const exeNorm = q(EXE.toLowerCase());`);

const iPs = lines.findIndex((l) => l.includes("StartsWith($root+"));
if (iPs < 0) throw new Error("找不到 StartsWith 行");
lines[iPs] = lines[iPs].replace(`$root+'${BS}${BS}'`, `$root+'${BS}'`);

t = lines.join("\n");
fs.writeFileSync(p, t, "utf8");
console.log("changed:", t !== before);
for (let i = 189; i < 202; i++) console.log(i + 1, JSON.stringify(t.split("\n")[i]));
