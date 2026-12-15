// Build an isolated dsh 0.2.1-rc.2 host tree for end-to-end plugin loading.
// Node junctions instead of cmd mklink (no MSYS path mangling, no admin rights).
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';

const ROOT = 'D:/tmp/e2e';
const ASAR = 'D:/tmp/dsh-asar/dsh/node_modules/@deepseek-ai';
const GLOBAL = 'E:/Application/Node.js/Node.js/node_modules';
const PROFILE = path.posix.join(ROOT, 'home/profiles/e2e');

fs.rmSync(path.posix.join(ROOT, 'home'), { recursive: true, force: true });
// keep an existing junction tree: deleting it is not worth the risk
const freshTree = !fs.existsSync(path.posix.join(ROOT, 'node_modules'));
if (freshTree) fs.mkdirSync(path.posix.join(ROOT, 'node_modules'), { recursive: true });
fs.mkdirSync(path.posix.join(PROFILE, 'node_modules'), { recursive: true });

const junction = (target, link) => {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  try { fs.symlinkSync(target, link, 'junction'); return true; } catch { return false; }
};

// 1. host packages at 0.2.1-rc.2
if (freshTree) junction(ASAR, path.posix.join(ROOT, 'node_modules/@deepseek-ai'));

// 2. third-party deps of those packages
let linked = 0;
for (const entry of fs.readdirSync(GLOBAL)) {
  if (entry === '@deepseek-ai' || entry === '.bin' || entry.startsWith('.')) continue;
  const full = path.posix.join(GLOBAL, entry);
  if (!fs.statSync(full).isDirectory()) continue;
  if (entry.startsWith('@')) {
    for (const sub of fs.readdirSync(full)) {
      if (junction(path.posix.join(full, sub), path.posix.join(ROOT, 'node_modules', entry, sub))) linked++;
    }
  } else if (junction(full, path.posix.join(ROOT, 'node_modules', entry))) linked++;
}
console.log('linked third-party deps:', linked);

// 3. extract the three packed plugins into the profile (npm-install fidelity)
for (const p of ['tlsearch', 'tlmemory', 'tlnotify']) {
  const dest = path.posix.join(PROFILE, 'node_modules', `dsh-plugin-${p}`);
  fs.mkdirSync(dest, { recursive: true });
  const r = cp.spawnSync('tar', ['-xzf', `tarballs/dsh-plugin-${p}-1.0.0.tgz`, '-C', `home/profiles/e2e/node_modules/dsh-plugin-${p}`, '--strip-components=1'], { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) throw new Error(`tar failed for ${p}`);
}

fs.writeFileSync(path.posix.join(PROFILE, 'package.json'), JSON.stringify({
  name: 'dsh-profile-e2e', private: true, type: 'module',
  dependencies: { 'dsh-plugin-tlmemory': '1.0.0', 'dsh-plugin-tlnotify': '1.0.0', 'dsh-plugin-tlsearch': '1.0.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-plugin-tlmemory', 'dsh-plugin-tlsearch', 'dsh-plugin-tlnotify'] } },
}, null, 2));
fs.writeFileSync(path.posix.join(PROFILE, 'cordis.yml'), '[]\n');
fs.writeFileSync(path.posix.join(PROFILE, 'cordis.patch.yml'), '[]\n');

console.log('profile ready:', PROFILE);
for (const p of ['tlsearch', 'tlmemory', 'tlnotify']) {
  const m = JSON.parse(fs.readFileSync(path.posix.join(PROFILE, 'node_modules', `dsh-plugin-${p}`, 'package.json'), 'utf8'));
  console.log(` ${m.name}@${m.version} client=${m.dsh?.client?.platform} bundle=${m.dsh?.bundle?.patch}`);
}
