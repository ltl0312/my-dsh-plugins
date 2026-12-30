import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PANEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(PANEL_DIR, 'index.html');
const HOME_DIR = process.env.TLMEMORY_HOME || path.join(os.homedir(), '.tlmemory');
const CONFIG_PATH = path.join(HOME_DIR, 'config.json');
const TOKEN_PATH = path.join(HOME_DIR, 'auth.token');
const DAEMON_INFO_PATH = path.join(HOME_DIR, 'daemon.json');
const DEFAULT_DAEMON_SCRIPT = 'D:\\Code\\my-dsh-plugins\\packages\\tlmemory\\dist\\daemon.js';

try {
  process.chdir(os.tmpdir());
} catch {
  // Ignore chdir failure in restricted hosts.
}

const loadSidecarSdk = async () => {
  try {
    const mod = await import('sidecar_sdk');
    if (mod && typeof mod.SidecarApp === 'function') return mod;
  } catch {
    // Fallback to createRequire for NODE_PATH resolution.
  }
  const resolved = createRequire(import.meta.url).resolve('sidecar_sdk');
  return import(resolved.startsWith('file://') ? resolved : pathToFileURL(resolved).href);
};

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readToken() {
  try {
    const t = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    return t || null;
  } catch {
    return null;
  }
}

function readDaemonInfo() {
  const info = readJsonSafe(DAEMON_INFO_PATH);
  if (!info || typeof info.baseUrl !== 'string') return null;
  try {
    const u = new URL(info.baseUrl);
    if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')) return null;
    return { ...info, baseUrl: u.origin };
  } catch {
    return null;
  }
}

function atomicWriteJson0600(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

async function daemonFetch(pathname, { method = 'GET', body, timeoutMs = 8000, allowAutoStart = false } = {}) {
  const doOnce = async () => {
    const info = readDaemonInfo();
    const baseUrl = info?.baseUrl || 'http://127.0.0.1:4890';
    const token = readToken();
    if (!token) return { ok: false, status: 0, error: '缺少 ~/.tlmemory/auth.token' };
    const headers = { authorization: `Bearer ${token}` };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    try {
      const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) {
        return { ok: false, status: res.status, error: json?.error || `HTTP ${res.status}`, data: json };
      }
      return { ok: true, status: res.status, data: json ?? text };
    } catch (err) {
      return { ok: false, status: 0, error: err?.name === 'TimeoutError' ? '请求超时' : (err?.message || '连接失败') };
    }
  };
  const first = await doOnce();
  if (!first.ok && first.status === 0 && allowAutoStart) {
    const started = await ensureDaemonRunning();
    if (started.ok) return doOnce();
  }
  return first;
}

let ensureDaemonPromise = null;

function resolveSpawnNode() {
  return process.execPath;
}

async function probeDaemonHealth(baseUrl, timeoutMs = 1000) {
  try {
    const h = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return h.ok;
  } catch {
    return false;
  }
}

function ensureDaemonRunning() {
  if (ensureDaemonPromise) return ensureDaemonPromise;
  ensureDaemonPromise = (async () => {
    const info = readDaemonInfo();
    if (info && (await probeDaemonHealth(info.baseUrl, 1000))) {
      return { ok: true, baseUrl: info.baseUrl };
    }
    if (await probeDaemonHealth('http://127.0.0.1:4890', 800)) {
      return { ok: true, baseUrl: 'http://127.0.0.1:4890' };
    }
    const script = process.env.TLMEMORY_DAEMON_SCRIPT || DEFAULT_DAEMON_SCRIPT;
    if (!fs.existsSync(script)) return { ok: false, error: `找不到守护进程入口: ${script}` };
    try {
      const child = spawn(resolveSpawnNode(), [script, 'start'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
        },
      });
      child.on('error', () => {});
      child.unref();
    } catch (err) {
      return { ok: false, error: err?.message || '启动失败' };
    }
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      const fresh = readDaemonInfo();
      const targetUrl = fresh?.baseUrl || 'http://127.0.0.1:4890';
      if (await probeDaemonHealth(targetUrl, 800)) {
        return { ok: true, baseUrl: targetUrl };
      }
    }
    return { ok: false, error: '等待守护进程就绪超时' };
  })().finally(() => {
    ensureDaemonPromise = null;
  });
  return ensureDaemonPromise;
}

function maskConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const distill = cfg.distill && typeof cfg.distill === 'object' ? cfg.distill : {};
  const embedding = cfg.embedding && typeof cfg.embedding === 'object' ? cfg.embedding : {};
  const distillChain = Array.isArray(cfg.distillChain)
    ? cfg.distillChain.filter((r) => r && typeof r === 'object').map((r) => ({
        kind: typeof r.kind === 'string' ? r.kind : 'openai-compat',
        baseUrl: typeof r.baseUrl === 'string' ? r.baseUrl : '',
        model: typeof r.model === 'string' ? r.model : '',
        provider: typeof r.provider === 'string' ? r.provider : '',
        reasoningEffort: typeof r.reasoningEffort === 'string' ? r.reasoningEffort : 'low',
        hasApiKey: Boolean(typeof r.apiKey === 'string' && r.apiKey.trim()),
      }))
    : [];
  const layerRoutes = cfg.layerRoutes && typeof cfg.layerRoutes === 'object'
    ? Object.fromEntries(
        Object.entries(cfg.layerRoutes).map(([layer, entry]) => {
          const list = Array.isArray(entry) ? entry : [entry];
          return [
            layer,
            list.filter((r) => r && typeof r === 'object').map((r) => ({
              kind: typeof r.kind === 'string' ? r.kind : 'openai-compat',
              baseUrl: typeof r.baseUrl === 'string' ? r.baseUrl : '',
              model: typeof r.model === 'string' ? r.model : '',
              provider: typeof r.provider === 'string' ? r.provider : '',
              reasoningEffort: typeof r.reasoningEffort === 'string' ? r.reasoningEffort : 'low',
              hasApiKey: Boolean(typeof r.apiKey === 'string' && r.apiKey.trim()),
            })),
          ];
        }),
      )
    : {};
  return {
    serverPort: Number(cfg.serverPort ?? 4890),
    maxRecallCount: Number(cfg.maxRecallCount ?? 5),
    maxTotalRecallChars: Number(cfg.maxTotalRecallChars ?? 2000),
    enableAutoReflection: cfg.enableAutoReflection !== false,
    compactionInterval: Number(cfg.compactionInterval ?? 20),
    enableAutoMerge: cfg.enableAutoMerge !== false,
    enableAutoEvolve: cfg.enableAutoEvolve !== false,
    requireReview: cfg.requireReview === true,
    embedding: {
      enabled: embedding.enabled !== false,
      baseUrl: typeof embedding.baseUrl === 'string' ? embedding.baseUrl : 'http://127.0.0.1:17890/v1',
      model: typeof embedding.model === 'string' ? embedding.model : 'bge-small-zh-v1.5',
      dimensions: Number(embedding.dimensions ?? 512),
      hasApiKey: Boolean(typeof embedding.apiKey === 'string' && embedding.apiKey.trim()),
    },
    distill: {
      kind: typeof distill.kind === 'string' ? distill.kind : 'openai-compat',
      baseUrl: typeof distill.baseUrl === 'string' ? distill.baseUrl : '',
      model: typeof distill.model === 'string' ? distill.model : '',
      provider: typeof distill.provider === 'string' ? distill.provider : '',
      reasoningEffort: typeof distill.reasoningEffort === 'string' ? distill.reasoningEffort : 'low',
      timeoutMs: Number(distill.timeoutMs ?? 300000),
      hasApiKey: Boolean(typeof distill.apiKey === 'string' && distill.apiKey.trim()),
    },
    distillChain,
    layerRoutes,
  };
}

function updateConfig(patch) {
  const existing = readJsonSafe(CONFIG_PATH) || {};
  const next = { ...existing };
  const body = patch && typeof patch === 'object' ? patch : {};

  if (Number.isInteger(Number(body.serverPort)) && Number(body.serverPort) > 0 && Number(body.serverPort) <= 65535) {
    next.serverPort = Number(body.serverPort);
  }
  if (Number.isInteger(Number(body.maxRecallCount)) && Number(body.maxRecallCount) >= 1 && Number(body.maxRecallCount) <= 50) {
    next.maxRecallCount = Number(body.maxRecallCount);
  }
  if (Number.isInteger(Number(body.maxTotalRecallChars)) && Number(body.maxTotalRecallChars) >= 200 && Number(body.maxTotalRecallChars) <= 20000) {
    next.maxTotalRecallChars = Number(body.maxTotalRecallChars);
  }
  if (Number.isInteger(Number(body.compactionInterval)) && Number(body.compactionInterval) >= 0 && Number(body.compactionInterval) <= 1000) {
    next.compactionInterval = Number(body.compactionInterval);
  }
  for (const bKey of ['enableAutoReflection', 'enableAutoMerge', 'enableAutoEvolve', 'requireReview']) {
    if (typeof body[bKey] === 'boolean') next[bKey] = body[bKey];
  }

  if (body.embedding && typeof body.embedding === 'object') {
    const prevEmb = existing.embedding && typeof existing.embedding === 'object' ? existing.embedding : {};
    const nextEmb = { ...prevEmb };
    if (typeof body.embedding.enabled === 'boolean') nextEmb.enabled = body.embedding.enabled;
    if (typeof body.embedding.baseUrl === 'string') nextEmb.baseUrl = body.embedding.baseUrl.trim();
    if (typeof body.embedding.model === 'string') nextEmb.model = body.embedding.model.trim();
    if (Number.isInteger(Number(body.embedding.dimensions)) && Number(body.embedding.dimensions) > 0) {
      nextEmb.dimensions = Number(body.embedding.dimensions);
    }
    if (typeof body.embedding.apiKey === 'string' && body.embedding.apiKey.trim()) {
      nextEmb.apiKey = body.embedding.apiKey.trim();
    }
    next.embedding = nextEmb;
  }

  if (body.distill && typeof body.distill === 'object') {
    const prevD = existing.distill && typeof existing.distill === 'object' ? existing.distill : {};
    const nextD = { ...prevD };
    for (const sKey of ['kind', 'baseUrl', 'model', 'provider', 'reasoningEffort']) {
      if (typeof body.distill[sKey] === 'string') nextD[sKey] = body.distill[sKey].trim();
    }
    if (Number.isInteger(Number(body.distill.timeoutMs)) && Number(body.distill.timeoutMs) >= 1000) {
      nextD.timeoutMs = Number(body.distill.timeoutMs);
    }
    if (typeof body.distill.apiKey === 'string' && body.distill.apiKey.trim()) {
      nextD.apiKey = body.distill.apiKey.trim();
    }
    next.distill = nextD;
  }

  atomicWriteJson0600(CONFIG_PATH, next);
  return { ok: true, config: maskConfig(next), restartHint: '部分端口/模型配置将在下次重启守护进程后生效' };
}

function getQueryParam(data, name) {
  const v = data && typeof data === 'object' ? data[name] : undefined;
  return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
}

function jsonResp(Response, status, data) {
  return new Response(JSON.stringify(data), {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  });
}

const start = async () => {
  const { SidecarApp, Response } = await loadSidecarSdk();
  const app = new SidecarApp();

  app.page('/', () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    return new Response(html, {
      contentType: 'text/html; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    });
  });

  app.api('/api/overview', async () => {
    let status = await daemonFetch('/api/status', { timeoutMs: 2000, allowAutoStart: true });
    const info = readDaemonInfo();
    const [vector, cost] = status.ok
      ? await Promise.all([
          daemonFetch('/api/vector', { timeoutMs: 2500 }),
          daemonFetch('/api/cost', { timeoutMs: 2500 }),
        ])
      : [{ ok: false }, { ok: false }];
    return {
      ok: true,
      daemonRunning: status.ok,
      daemonUrl: info?.baseUrl || 'http://127.0.0.1:4890',
      error: status.ok ? null : status.error,
      status: status.ok ? status.data : null,
      vector: vector.ok ? vector.data : null,
      cost: cost.ok ? cost.data : null,
    };
  }, 'GET');

  app.api('/api/daemon/start', async () => {
    const r = await ensureDaemonRunning();
    return r.ok ? r : jsonResp(Response, 503, r);
  }, 'POST');

  app.api('/api/projects', async () => {
    const res = await daemonFetch('/api/projects', { timeoutMs: 4000, allowAutoStart: true });
    return res.ok ? jsonResp(Response, 200, res.data) : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'GET');

  app.api('/api/nodes', async (data) => {
    const qs = new URLSearchParams();
    qs.set('leavesOnly', 'true');
    const q = getQueryParam(data, 'q');
    const bankId = getQueryParam(data, 'bankId');
    const visibility = getQueryParam(data, 'visibility');
    const scope = getQueryParam(data, 'scope');
    const status = getQueryParam(data, 'status');
    const limit = getQueryParam(data, 'limit') || '60';
    if (q) qs.set('q', q);
    if (bankId) qs.set('bankId', bankId);
    if (visibility) qs.set('visibility', visibility);
    if (scope) qs.set('partitions', scope);
    if (status) qs.set('status', status);
    qs.set('limit', limit);
    const res = await daemonFetch(`/api/nodes?${qs.toString()}`, { allowAutoStart: true });
    return res.ok ? jsonResp(Response, 200, res.data) : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'GET');

  app.api('/api/nodes', async (data) => {
    const res = await daemonFetch('/api/nodes', { method: 'POST', body: data || {} });
    return res.ok ? res.data : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/nodes/update', async (data) => {
    const id = data?.id;
    if (!id) return jsonResp(Response, 400, { error: 'id required' });
    const res = await daemonFetch(`/api/nodes/${encodeURIComponent(String(id))}`, { method: 'PUT', body: data });
    return res.ok ? res.data : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/nodes/delete', async (data) => {
    const id = data?.id;
    if (!id) return jsonResp(Response, 400, { error: 'id required' });
    const res = await daemonFetch(`/api/nodes/${encodeURIComponent(String(id))}`, { method: 'DELETE' });
    return res.ok ? res.data : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/nodes/restore', async (data) => {
    const res = await daemonFetch('/api/nodes/restore', { method: 'POST', body: data || {} });
    return res.ok ? res.data : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/nodes/promote', async (data) => {
    const id = data?.id;
    if (!id) return jsonResp(Response, 400, { error: 'id required' });
    const res = await daemonFetch(`/api/nodes/${encodeURIComponent(String(id))}/promote`, { method: 'POST', body: {} });
    return res.ok ? jsonResp(Response, 200, res.data) : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/export-csv', async (data) => {
    const qs = new URLSearchParams();
    qs.set('leavesOnly', 'true');
    const q = getQueryParam(data, 'q');
    const bankId = getQueryParam(data, 'bankId');
    const visibility = getQueryParam(data, 'visibility');
    const scope = getQueryParam(data, 'scope');
    const status = getQueryParam(data, 'status');
    if (q) qs.set('q', q);
    if (bankId) qs.set('bankId', bankId);
    if (visibility) qs.set('visibility', visibility);
    if (scope) qs.set('partitions', scope);
    if (status) qs.set('status', status);
    qs.set('limit', '10000');
    const res = await daemonFetch(`/api/nodes?${qs.toString()}`, { timeoutMs: 20000 });
    if (!res.ok) return jsonResp(Response, res.status || 503, { error: res.error });
    const rows = Array.isArray(res.data?.data) ? res.data.data : [];
    const cols = ['id', 'tree_type', 'name', 'scope', 'visibility', 'status', 'origin_harness', 'workspace_id', 'content'];
    const escCsv = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const csvLines = [
      cols.join(','),
      ...rows.map((n) => cols.map((k) => escCsv(k === 'origin_harness' ? (n.origin_harness || n.harness || '') : n[k])).join(',')),
    ];
    const exportDir = path.join(HOME_DIR, 'exports');
    fs.mkdirSync(exportDir, { recursive: true });
    const safeTag = (bankId || 'all').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'all';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filePath = path.join(exportDir, `tlmemory-${safeTag}-${stamp}.csv`);
    fs.writeFileSync(filePath, '\uFEFF' + csvLines.join('\r\n') + '\r\n', 'utf8');
    return jsonResp(Response, 200, { ok: true, count: rows.length, filePath });
  }, 'POST');

  app.api('/api/pages', async (data) => {
    const qs = new URLSearchParams();
    const vis = getQueryParam(data, 'visibility');
    const bankId = getQueryParam(data, 'bankId');
    if (vis) qs.set('visibility', vis);
    if (bankId) qs.set('bankId', bankId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await daemonFetch(`/api/pages${suffix}`);
    return res.ok ? jsonResp(Response, 200, res.data) : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'GET');

  app.api('/api/reindex', async (data) => {
    const res = await daemonFetch('/api/reindex', {
      method: 'POST',
      body: { force: Boolean(data?.force) },
      timeoutMs: 180000,
    });
    return res.ok ? res.data : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/consolidate', async (data) => {
    const res = await daemonFetch('/api/consolidate', {
      method: 'POST',
      body: { dryRun: data?.dryRun !== false },
      timeoutMs: 30000,
    });
    return res.ok ? res.data : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/layers/run', async (data) => {
    const res = await daemonFetch('/api/distill/layers', {
      method: 'POST',
      body: {
        family: data?.family === 'chat' ? 'chat' : 'work',
        bankId: typeof data?.bankId === 'string' && data.bankId.trim() ? data.bankId.trim() : 'global',
        force: data?.force === true,
      },
      timeoutMs: 180000,
    });
    return res.ok ? jsonResp(Response, 200, res.data) : jsonResp(Response, res.status || 503, { error: res.error });
  }, 'POST');

  app.api('/api/settings', () => ({ ok: true, config: maskConfig(readJsonSafe(CONFIG_PATH)) }), 'GET');
  app.api('/api/settings', (data) => {
    try {
      return updateConfig(data);
    } catch (err) {
      return jsonResp(Response, 500, { error: err?.message || '保存失败' });
    }
  }, 'POST');

  process.on('SIGTERM', () => {
    if (typeof app.close === 'function') {
      Promise.resolve(app.close()).finally(() => process.exit(0));
    } else {
      process.exit(0);
    }
  });
  process.on('SIGINT', () => {
    if (typeof app.close === 'function') {
      Promise.resolve(app.close()).finally(() => process.exit(0));
    } else {
      process.exit(0);
    }
  });

  if (typeof app.run === 'function') {
    app.run();
  } else if (typeof app.start === 'function') {
    await app.start();
  } else {
    throw new Error('SidecarApp exposes neither run() nor start()');
  }
  // Auto-start tlmemory-daemon (and transitively tlembed) immediately on sidecar boot.
  void ensureDaemonRunning().then((res) => {
    if (!res.ok) {
      process.stderr.write(`[tlmemory-panel] auto-start daemon failed: ${res.error || 'unknown'}\n`);
    }
  });
};

start().catch((err) => {
  process.stderr.write(`[tlmemory-panel] failed to start: ${err?.message || err}\n`);
  process.exit(1);
});
