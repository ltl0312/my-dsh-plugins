import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, "..", "client.js"), "utf8");

let captured = null;
globalThis.window = { __ModuleLoader__: { load(def) { captured = def; } } };
await import("data:text/javascript;base64," + Buffer.from(source, "utf8").toString("base64"));

const req = (name) => {
  if (name === "react") return {};
  throw new Error("unexpected require: " + name);
};
const mod = captured.factory(req);
const T = mod.__test;

const R = (id, extra) => ({ id, content: "c-" + id, type: "work_fact", updatedAt: "2026-12-17T10:00:0" + (id.length % 10) + "Z", ...extra });

test("module identity and registration surface", () => {
  assert.equal(captured.id, "dsh-plugin-prime-memory-workspace");
  assert.deepEqual(mod.inject, ["slots"]);
  assert.equal(typeof mod.apply, "function");
  for (const k of ["scopeKeyOf", "buildBuckets", "filterRecords", "toCsv", "fileNameFor", "errorText"]) {
    assert.equal(typeof T[k], "function", k);
  }
});

test("scopeKeyOf: workspace only when scope==='workspace' and workspaceId present", () => {
  assert.equal(T.scopeKeyOf({ scope: "workspace", workspaceId: "D:/a" }), "w:D:/a");
  assert.equal(T.scopeKeyOf({ scope: "global", workspaceId: null }), "global");
  assert.equal(T.scopeKeyOf({ scope: "workspace" }), "global");
  assert.equal(T.scopeKeyOf({ workspaceId: "x" }), "global");
  assert.equal(T.scopeKeyOf(null), "global");
});

test("buildBuckets groups by workspace, global separate, counts types and retired", () => {
  const recs = [
    R("a1", { scope: "workspace", workspaceId: "D:/w1" }),
    R("a2", { scope: "workspace", workspaceId: "D:/w1", retired: true }),
    R("a3", { scope: "workspace", workspaceId: "D:/w2", type: "user_info" }),
    R("a4", { scope: "global", workspaceId: null }),
    R("a5", { scope: "workspace", workspaceId: null }),
  ];
  const s = T.buildBuckets(recs);
  assert.equal(s.total, 5);
  assert.equal(s.retired, 1);
  assert.equal(s.active, 4);
  assert.equal(s.global, 2);
  assert.equal(s.workspaceCount, 2);
  assert.deepEqual(s.workspaces.map((w) => [w.key, w.count]), [["w:D:/w1", 2], ["w:D:/w2", 1]]);
  assert.equal(s.types.find((t) => t.type === "work_fact").count, 4);
  assert.equal(s.types.find((t) => t.type === "user_info").count, 1);
});

test("filterRecords: scope isolation, global bucket, keyword, type, retired toggle", () => {
  const recs = [
    R("a1", { scope: "workspace", workspaceId: "D:/w1", keywords: ["端口冲突"] }),
    R("a2", { scope: "workspace", workspaceId: "D:/w1", retired: true }),
    R("a3", { scope: "workspace", workspaceId: "D:/w2", content: "端口冲突排查记录" }),
    R("a4", { scope: "global", workspaceId: null, type: "user_info" }),
  ];
  assert.deepEqual(T.filterRecords(recs, "all", "", "", false).map((r) => r.id).sort(), ["a1", "a3", "a4"]);
  assert.deepEqual(T.filterRecords(recs, "all", "", "", true).map((r) => r.id).sort(), ["a1", "a2", "a3", "a4"]);
  assert.deepEqual(T.filterRecords(recs, "w:D:/w1", "", "", true).map((r) => r.id).sort(), ["a1", "a2"]);
  assert.deepEqual(T.filterRecords(recs, "w:D:/w2", "", "", false).map((r) => r.id), ["a3"]);
  assert.deepEqual(T.filterRecords(recs, "global", "", "", false).map((r) => r.id), ["a4"]);
  assert.deepEqual(T.filterRecords(recs, "all", "端口冲突", "", false).map((r) => r.id).sort(), ["a1", "a3"]);
  assert.deepEqual(T.filterRecords(recs, "all", "", "user_info", false).map((r) => r.id), ["a4"]);
  // never leaks across workspace boundaries
  assert.ok(T.filterRecords(recs, "w:D:/w1", "端口冲突", "", true).every((r) => r.workspaceId === "D:/w1"));
});

test("filterRecords sorts newest updatedAt first", () => {
  const recs = [
    { id: "old", updatedAt: "2026-01-01T00:00:00Z" },
    { id: "new", updatedAt: "2026-12-17T00:00:00Z" },
  ];
  assert.deepEqual(T.filterRecords(recs, "all", "", "", false).map((r) => r.id), ["new", "old"]);
});

test("toCsv: header, escaping of quotes/commas/newlines, one row per record", () => {
  const recs = [
    { id: "r1", scope: "workspace", workspaceId: "D:/w1", type: "work_fact", content: 'say "hi", ok\nline2', keywords: ["a", "b"], retired: false, createdAt: "2026-12-17T00:00:00Z", updatedAt: "2026-12-17T01:00:00Z" },
    { id: "r2", scope: "global", workspaceId: null, content: "plain" },
  ];
  const csv = T.toCsv(recs);
  assert.ok(csv.endsWith("\r\n"));
  const lines = csv.split("\r\n");
  assert.equal(lines[0], "id,工作区,作用域,类型,场景,标题,优先级,已退场,创建时间,更新时间,关键词,正文");
  assert.ok(csv.includes('"say ""hi"", ok\nline2"'));
  assert.ok(csv.includes("r2,公共,global,"));
  // column count per row = 12
  assert.equal(T.CSV_COLUMNS.length, 12);
  assert.equal(T.csvCell(null), "");
  assert.equal(T.csvCell("a,b"), '"a,b"');
});

test("fileNameFor: scope suffix, timestamp, sanitised workspace segment", () => {
  const d = new Date(2026, 11, 17, 22, 5, 9);
  assert.equal(T.fileNameFor("all", d), "prime-memory_all_20261217-220509.csv");
  assert.equal(T.fileNameFor("global", d), "prime-memory_global_20261217-220509.csv");
  const ws = T.fileNameFor("w:D:\\Code\\my-dsh-plugins", d);
  assert.match(ws, /^prime-memory_ws-my-dsh-plugins-[0-9a-f]{6}_20261217-220509\.csv$/);
  assert.equal(ws, T.fileNameFor("w:D:\\Code\\my-dsh-plugins", d));
  assert.notEqual(ws, T.fileNameFor("w:D:\\Code\\other-plugins", d));
});

test("rpc posts to /dsh-memory/rpc/list-records with same-origin JSON body", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, text: async () => JSON.stringify({ ok: true, value: { items: [], hasMore: false } }) };
  };
  const res = await mod.__internals.rpc("dsh-memory/list-records", { limit: 200, offset: 0 });
  assert.deepEqual(res, { ok: true, value: { items: [], hasMore: false } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/dsh-memory/rpc/list-records");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { limit: 200, offset: 0 });
  // non-JSON body degrades to ok:false
  globalThis.fetch = async () => ({ status: 502, text: async () => "<html>bad gateway</html>" });
  const bad = await mod.__internals.rpc("dsh-memory/list-records", {});
  assert.equal(bad.ok, false);
  assert.match(bad.error.message, /HTTP 502/);
  delete globalThis.fetch;
});

test("apply mounts own sidebar id and main key, nothing else", () => {
  const registered = [];
  let injected = 0;
  const ctx = {
    slots: {
      inject(seat, cb) {
        injected += 1;
        cb();
        return () => {};
      },
      register(props, component) {
        registered.push({ props, component });
        return () => {};
      },
    },
    effect(fn) {
      fn();
    },
  };
  mod.apply(ctx);
  assert.equal(injected, 2);
  assert.equal(registered.length, 2);
  const sidebar = registered.find((r) => r.props.name === "sidebar.panellist");
  const main = registered.find((r) => r.props.name === "main");
  assert.equal(sidebar.props.id, "prime-memory-workspace");
  assert.equal(typeof sidebar.component, "function");
  assert.equal(main.props.key, "prime-memory-workspace");
  assert.equal(typeof main.component, "function");
  assert.equal(typeof main.props.inject, "function");
});
