/**
 * dsh-plugin-prime-memory-workspace — client half.
 *
 * Read-only companion panel for dsh-prime-memory. Mounted on its own sidebar
 * seat ("prime-memory-workspace", order 8 → right after 记忆库) and its own
 * main key of the same name. It never touches prime-memory's files; the only
 * backend it talks to is the already-served read-only RPC
 *   POST /dsh-memory/rpc/list-records   (same origin as the page)
 * paged with { limit: 200, offset } until hasMore is false, then grouped in
 * memory by record.scope / record.workspaceId:
 *   scope === "workspace" && workspaceId → that workspace's bucket
 *   everything else                      → the 公共 (global) bucket
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-prime-memory-workspace",
  factory: (require) => {
    const module = { exports: {} };
    const ReactNS = require("react");
    const React = ReactNS && ReactNS.useState ? ReactNS : (ReactNS && ReactNS.default) || ReactNS || {};
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useMemo = React.useMemo;
    const useCallback = React.useCallback;

    const PANEL_ID = "prime-memory-workspace";
    const PANEL_SEAT = "sidebar.panellist";
    const MAIN_SEAT = "main";
    const RPC_PREFIX = "dsh-memory/";
    const LIST_ENDPOINT = "dsh-memory/list-records";
    const PAGE_FETCH = 200;
    const STORAGE_KEY = "dsh-plugin-pmw:scope";
    const SCOPE_ALL = "all";
    const SCOPE_GLOBAL = "global";

    /* ───────────────────────── pure helpers ───────────────────────── */

    function scopeKeyOf(r) {
      if (r && r.scope === "workspace" && r.workspaceId) return "w:" + r.workspaceId;
      return SCOPE_GLOBAL;
    }

    function buildBuckets(records) {
      const wsMap = new Map();
      const typeMap = new Map();
      let global = 0;
      let retired = 0;
      for (const r of records || []) {
        if (!r) continue;
        const k = scopeKeyOf(r);
        if (k === SCOPE_GLOBAL) global += 1;
        else wsMap.set(k, (wsMap.get(k) || 0) + 1);
        if (r.retired) retired += 1;
        const t = r.type || "未分类";
        typeMap.set(t, (typeMap.get(t) || 0) + 1);
      }
      const workspaces = Array.from(wsMap, ([key, count]) => ({ key, id: key.slice(2), count }))
        .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
      const types = Array.from(typeMap, ([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
      const total = (records || []).length;
      return { total, active: total - retired, retired, global, workspaces, workspaceCount: workspaces.length, types };
    }

    function filterRecords(records, scope, kw, type, showRetired) {
      const needle = String(kw || "").trim().toLowerCase();
      const out = [];
      for (const r of records || []) {
        if (!r) continue;
        const k = scopeKeyOf(r);
        if (scope === SCOPE_GLOBAL) {
          if (k !== SCOPE_GLOBAL) continue;
        } else if (scope && scope !== SCOPE_ALL) {
          if (k !== scope) continue;
        }
        if (!showRetired && r.retired) continue;
        if (type && (r.type || "未分类") !== type) continue;
        if (needle) {
          const hay = [
            r.content,
            r.name,
            r.id,
            r.type,
            r.scene,
            r.workspaceId,
            Array.isArray(r.keywords) ? r.keywords.join(" ") : "",
          ].filter(Boolean).join("\n").toLowerCase();
          if (hay.indexOf(needle) === -1) continue;
        }
        out.push(r);
      }
      out.sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
      return out;
    }

    const CSV_COLUMNS = [
      ["id", (r) => r.id],
      ["工作区", (r) => (scopeKeyOf(r) === SCOPE_GLOBAL ? "公共" : r.workspaceId)],
      ["作用域", (r) => r.scope || "global"],
      ["类型", (r) => r.type || ""],
      ["场景", (r) => r.scene || ""],
      ["标题", (r) => r.name || ""],
      ["优先级", (r) => (r.priority == null ? "" : r.priority)],
      ["已退场", (r) => (r.retired ? "是" : "否")],
      ["创建时间", (r) => isoOf(r.createdAt)],
      ["更新时间", (r) => isoOf(r.updatedAt)],
      ["关键词", (r) => (Array.isArray(r.keywords) ? r.keywords.join(" ") : "")],
      ["正文", (r) => (r.content == null ? "" : r.content)],
    ];

    function csvCell(v) {
      const s = v == null ? "" : String(v);
      if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    }

    function toCsv(records) {
      const lines = [CSV_COLUMNS.map((c) => csvCell(c[0])).join(",")];
      for (const r of records || []) lines.push(CSV_COLUMNS.map((c) => csvCell(c[1](r))).join(","));
      return lines.join("\r\n") + "\r\n";
    }

    function isoOf(v) {
      if (v == null || v === "") return "";
      const d = new Date(v);
      return isNaN(d.getTime()) ? String(v) : d.toISOString();
    }

    function formatTime(v) {
      if (v == null || v === "") return "";
      const d = new Date(v);
      if (isNaN(d.getTime())) return String(v);
      try {
        return d.toLocaleString("zh-CN", { hour12: false });
      } catch (e) {
        return d.toISOString();
      }
    }

    function shortId(id) {
      const s = String(id || "");
      return s.length > 10 ? s.slice(0, 10) + "…" : s;
    }

    function hash6(s) {
      let x = 5381;
      const str = String(s || "");
      for (let i = 0; i < str.length; i++) x = ((x * 33) ^ str.charCodeAt(i)) >>> 0;
      return x.toString(16).padStart(8, "0").slice(0, 6);
    }

    function pad2(n) {
      return String(n).padStart(2, "0");
    }

    function fileNameFor(scopeKey, now) {
      const d = now || new Date();
      const ts =
        d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "-" +
        pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
      let part = "all";
      if (scopeKey === SCOPE_GLOBAL) part = "global";
      else if (typeof scopeKey === "string" && scopeKey.indexOf("w:") === 0) {
        const id = scopeKey.slice(2);
        const seg = id.split(/[\\/]/).filter(Boolean).pop() || "workspace";
        part = "ws-" + seg.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) + "-" + hash6(id);
      }
      return "prime-memory_" + part + "_" + ts + ".csv";
    }

    function errorText(r) {
      if (!r) return "无响应";
      if (typeof r.error === "string") return r.error;
      if (r.error && typeof r.error.message === "string") return r.error.message;
      if (typeof r.message === "string") return r.message;
      if (r.error && r.error.code) return String(r.error.code);
      return "未知错误";
    }

    async function rpc(method, payload) {
      const m = String(method || "");
      const short = m.indexOf(RPC_PREFIX) === 0 ? m.slice(RPC_PREFIX.length) : m;
      const res = await fetch("/dsh-memory/rpc/" + short, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload || {}),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (e) {
        data = null;
      }
      if (!data) return { ok: false, error: { message: "HTTP " + res.status + " · 返回非 JSON" } };
      return data;
    }

    /* ───────────────────────── styles ───────────────────────── */

    const CSS = `
.pmw-root{display:flex;flex-direction:column;height:100%;min-height:0;width:100%;overflow:hidden;background:var(--dsw-alias-bg-base,#151515);color:var(--dsw-alias-label-primary,#eaeaea);font-size:13px;line-height:1.55}
.pmw-root *{box-sizing:border-box}
.pmw-head{flex:0 0 auto;padding:16px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#2b2b2b);display:flex;flex-direction:column;gap:10px}
.pmw-title{font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px}
.pmw-badge{font-size:11px;font-weight:500;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-brand-primary,#4ea1ff);color:var(--dsw-alias-brand-primary,#4ea1ff)}
.pmw-sub{color:var(--dsw-alias-label-secondary,#a8a8a8);font-size:12px}
.pmw-chips{display:flex;gap:8px;flex-wrap:wrap}
.pmw-chip{padding:1px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,#2b2b2b);background:var(--dsw-alias-bg-layer-2,#1e1e1e);color:var(--dsw-alias-label-secondary,#a8a8a8);font-size:12px;white-space:nowrap}
.pmw-chip b{color:var(--dsw-alias-label-primary,#eaeaea);font-weight:600}
.pmw-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.pmw-select,.pmw-input{background:var(--dsw-alias-bg-layer-1,#1b1b1b);color:var(--dsw-alias-label-primary,#eaeaea);border:1px solid var(--dsw-alias-border-l2,#3a3a3a);border-radius:6px;padding:5px 8px;font-size:12px;outline:none;min-width:0}
.pmw-select{max-width:min(520px,100%)}
.pmw-input{flex:1 1 180px;min-width:140px}
.pmw-select:focus,.pmw-input:focus{border-color:var(--dsw-alias-brand-primary,#4ea1ff)}
.pmw-btn{background:var(--dsw-alias-bg-layer-1,#1b1b1b);color:var(--dsw-alias-label-primary,#eaeaea);border:1px solid var(--dsw-alias-border-l2,#3a3a3a);border-radius:6px;padding:5px 12px;font-size:12px;cursor:pointer;white-space:nowrap}
.pmw-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary,#4ea1ff)}
.pmw-btn:disabled{opacity:.45;cursor:default}
.pmw-btn-primary{border-color:var(--dsw-alias-brand-primary,#4ea1ff);color:var(--dsw-alias-brand-primary,#4ea1ff)}
.pmw-check{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary,#a8a8a8);cursor:pointer;white-space:nowrap}
.pmw-notice{font-size:12px;padding:4px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#2b2b2b);background:var(--dsw-alias-bg-layer-2,#1e1e1e);color:var(--dsw-alias-label-secondary,#a8a8a8)}
.pmw-notice-ok{border-color:var(--dsw-alias-state-success-primary,#3fb950);color:var(--dsw-alias-state-success-primary,#3fb950)}
.pmw-notice-warn{border-color:var(--dsw-alias-state-warn-primary,#d29922);color:var(--dsw-alias-state-warn-primary,#d29922)}
.pmw-list{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 20px;display:flex;flex-direction:column;gap:8px}
.pmw-card{border:1px solid var(--dsw-alias-border-l1,#2b2b2b);background:var(--dsw-alias-bg-layer-1,#1b1b1b);border-radius:8px;padding:9px 12px;cursor:pointer;flex:0 0 auto}
.pmw-card:hover{border-color:var(--dsw-alias-border-l2,#3a3a3a)}
.pmw-card-open{border-color:var(--dsw-alias-brand-primary,#4ea1ff)}
.pmw-card-top{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:5px}
.pmw-spacer{flex:1 1 auto}
.pmw-tag{font-size:11px;padding:0 7px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2,#3a3a3a);background:var(--dsw-alias-bg-layer-2,#1e1e1e);color:var(--dsw-alias-label-secondary,#a8a8a8);white-space:nowrap}
.pmw-tag-ws{border-color:var(--dsw-alias-brand-primary,#4ea1ff);color:var(--dsw-alias-brand-primary,#4ea1ff);max-width:520px;overflow:hidden;text-overflow:ellipsis}
.pmw-tag-global{color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.pmw-tag-retired{border-color:var(--dsw-alias-state-error-primary,#f85149);color:var(--dsw-alias-state-error-primary,#f85149)}
.pmw-tag-type{border-color:var(--dsw-alias-border-l2,#3a3a3a);color:var(--dsw-alias-label-primary,#eaeaea)}
.pmw-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;white-space:nowrap}
.pmw-content{white-space:pre-wrap;word-break:break-word}
.pmw-clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.pmw-kw{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}
.pmw-kw-item{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.pmw-empty{flex:1 1 auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;color:var(--dsw-alias-label-secondary,#a8a8a8);padding:40px 20px;text-align:center}
.pmw-error{color:var(--dsw-alias-state-error-primary,#f85149)}
.pmw-foot{flex:0 0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 20px;border-top:1px solid var(--dsw-alias-border-l1,#2b2b2b)}
`;

    /* ───────────────────────── icon ───────────────────────── */

    function PanelIcon(props) {
      const size = (props && props.size) || 16;
      const active = !!(props && props.active);
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: active ? 2 : 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
        },
        h("rect", { x: 3, y: 4, width: 7, height: 7, rx: 1.5 }),
        h("rect", { x: 14, y: 4, width: 7, height: 7, rx: 1.5 }),
        h("rect", { x: 3, y: 14, width: 7, height: 7, rx: 1.5 }),
        h("rect", { x: 14, y: 14, width: 7, height: 7, rx: 1.5 })
      );
    }

    /* ───────────────────────── panel ───────────────────────── */

    function readSavedScope() {
      try {
        const v = window.localStorage.getItem(STORAGE_KEY);
        if (v === SCOPE_ALL || v === SCOPE_GLOBAL || (typeof v === "string" && v.indexOf("w:") === 0)) return v;
      } catch (e) {
        /* localStorage unavailable */
      }
      return SCOPE_ALL;
    }

    function saveScope(v) {
      try {
        window.localStorage.setItem(STORAGE_KEY, v);
      } catch (e) {
        /* ignore */
      }
    }

    function WorkspaceMemoryPanel() {
      const [load, setLoad] = useState({ phase: "loading", records: [], error: null, at: 0 });
      const [scope, setScope] = useState(readSavedScope);
      const [kw, setKw] = useState("");
      const [typeFilter, setTypeFilter] = useState("");
      const [showRetired, setShowRetired] = useState(false);
      const [page, setPage] = useState(0);
      const [pageSize, setPageSize] = useState(30);
      const [expandedId, setExpandedId] = useState(null);
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(false);

      const reload = useCallback(async () => {
        setBusy(true);
        setLoad((s) => ({ ...s, phase: s.records.length ? s.phase : "loading", error: null }));
        try {
          const all = [];
          let offset = 0;
          let reachedEnd = false;
          for (let i = 0; i < 2000; i++) {
            const r = await rpc(LIST_ENDPOINT, { limit: PAGE_FETCH, offset });
            if (!r || !r.ok) throw new Error(errorText(r));
            const v = r.value || {};
            const items = Array.isArray(v.items) ? v.items : [];
            for (const x of items) all.push(x);
            if (!v.hasMore || items.length === 0) {
              reachedEnd = true;
              break;
            }
            offset += items.length;
          }
          if (!reachedEnd) throw new Error("翻页超过 2000 页仍未结束，已中止");
          setLoad({ phase: "ready", records: all, error: null, at: Date.now() });
          setNotice((n) => (n && n.kind === "ok" ? n : null));
        } catch (e) {
          setLoad({ phase: "error", records: [], error: (e && e.message) || String(e), at: Date.now() });
        } finally {
          setBusy(false);
        }
      }, []);

      useEffect(() => {
        reload();
      }, [reload]);

      const stats = useMemo(() => buildBuckets(load.records), [load.records]);

      // If the remembered scope no longer exists (e.g. records changed), fall back to 全部.
      useEffect(() => {
        if (load.phase !== "ready") return;
        if (scope === SCOPE_ALL || scope === SCOPE_GLOBAL) return;
        if (!stats.workspaces.some((w) => w.key === scope)) {
          setScope(SCOPE_ALL);
          saveScope(SCOPE_ALL);
        }
      }, [load.phase, scope, stats]);

      const filtered = useMemo(
        () => filterRecords(load.records, scope, kw, typeFilter, showRetired),
        [load.records, scope, kw, typeFilter, showRetired]
      );

      useEffect(() => {
        setPage(0);
      }, [scope, kw, typeFilter, showRetired, pageSize]);

      const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
      const safePage = Math.min(page, pageCount - 1);
      const paged = useMemo(
        () => filtered.slice(safePage * pageSize, safePage * pageSize + pageSize),
        [filtered, safePage, pageSize]
      );

      const onScopeChange = (e) => {
        const v = e.target.value;
        setScope(v);
        saveScope(v);
        setNotice(null);
      };

      const onExport = () => {
        const rows = filtered;
        if (!rows.length) {
          setNotice({ kind: "warn", text: "当前筛选结果为空，没有可导出的记录。" });
          return;
        }
        const csv = toCsv(rows);
        const name = fileNameFor(scope, new Date());
        const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => {
          try {
            URL.revokeObjectURL(url);
          } catch (e) {
            /* ignore */
          }
        }, 2000);
        setNotice({ kind: "ok", text: "已导出 " + rows.length + " 条 → " + name });
      };

      /* toolbar */
      const scopeOptions = [];
      scopeOptions.push(
        h("option", { key: SCOPE_ALL, value: SCOPE_ALL }, "全部工作区（" + stats.total + " 条）")
      );
      for (const w of stats.workspaces) {
        scopeOptions.push(h("option", { key: w.key, value: w.key }, w.id + "（" + w.count + " 条）"));
      }
      scopeOptions.push(
        h("option", { key: SCOPE_GLOBAL, value: SCOPE_GLOBAL }, "公共 · 未归属工作区（" + stats.global + " 条）")
      );

      const typeOptions = [h("option", { key: "", value: "" }, "全部类型")];
      for (const t of stats.types) {
        typeOptions.push(h("option", { key: t.type, value: t.type }, t.type + "（" + t.count + "）"));
      }

      /* rows */
      let listBody;
      if (load.phase === "loading" && load.records.length === 0) {
        listBody = h("div", { className: "pmw-empty" }, "正在读取记忆记录…");
      } else if (load.phase === "error") {
        listBody = h(
          "div",
          { className: "pmw-empty pmw-error" },
          h("div", null, "读取失败：" + load.error),
          h("button", { className: "pmw-btn", onClick: reload }, "重试")
        );
      } else if (!filtered.length) {
        listBody = h("div", { className: "pmw-empty" }, load.records.length ? "当前范围没有匹配的记录。" : "库里还没有任何记录。");
      } else {
        listBody = paged.map((r) => {
          const globalRow = scopeKeyOf(r) === SCOPE_GLOBAL;
          const open = expandedId === r.id;
          const content = r.content == null ? "" : String(r.content);
          const kws = Array.isArray(r.keywords) ? r.keywords : [];
          return h(
            "div",
            {
              key: r.id,
              className: "pmw-card" + (open ? " pmw-card-open" : ""),
              title: open ? "点击收起" : "点击展开全文",
              onClick: () => setExpandedId(open ? null : r.id),
            },
            h(
              "div",
              { className: "pmw-card-top" },
              h(
                "span",
                { className: "pmw-tag " + (globalRow ? "pmw-tag-global" : "pmw-tag-ws") },
                globalRow ? "公共" : r.workspaceId || ""
              ),
              r.retired ? h("span", { className: "pmw-tag pmw-tag-retired" }, "已退场") : null,
              h("span", { className: "pmw-tag pmw-tag-type" }, String(r.type || "未分类")),
              r.scene ? h("span", { className: "pmw-tag" }, "场景 " + r.scene) : null,
              h("span", { className: "pmw-spacer" }),
              h("span", { className: "pmw-meta" }, shortId(r.id)),
              h("span", { className: "pmw-meta" }, formatTime(r.updatedAt || r.createdAt))
            ),
            h("div", { className: open ? "pmw-content" : "pmw-content pmw-clamp" }, content),
            kws.length
              ? h(
                  "div",
                  { className: "pmw-kw" },
                  kws.slice(0, open ? 64 : 6).map((k, i) => h("span", { key: i, className: "pmw-kw-item" }, "#" + k))
                )
              : null
          );
        });
      }

      const footer = h(
        "div",
        { className: "pmw-foot" },
        h(
          "span",
          { className: "pmw-meta" },
          "第 " + (safePage + 1) + " / " + pageCount + " 页 · 筛选后 " + filtered.length + " 条 / 全量 " + load.records.length + " 条" +
            (load.at ? " · 读取于 " + formatTime(load.at) : "")
        ),
        h("span", { className: "pmw-spacer" }),
        h(
          "select",
          {
            className: "pmw-select",
            value: String(pageSize),
            onChange: (e) => setPageSize(Number(e.target.value) || 30),
            title: "每页条数",
          },
          h("option", { value: "20" }, "每页 20"),
          h("option", { value: "30" }, "每页 30"),
          h("option", { value: "50" }, "每页 50"),
          h("option", { value: "100" }, "每页 100")
        ),
        h(
          "button",
          { className: "pmw-btn", disabled: safePage <= 0, onClick: () => setPage(Math.max(0, safePage - 1)) },
          "上一页"
        ),
        h(
          "button",
          { className: "pmw-btn", disabled: safePage >= pageCount - 1, onClick: () => setPage(Math.min(pageCount - 1, safePage + 1)) },
          "下一页"
        )
      );

      return h(
        "div",
        { className: "pmw-root" },
        h("style", null, CSS),
        h(
          "div",
          { className: "pmw-head" },
          h("div", { className: "pmw-title" }, "工作区记忆", h("span", { className: "pmw-badge" }, "只读")),
          h("div", { className: "pmw-sub" }, "按工作区隔离查看 dsh-prime-memory 的记忆记录；global 记录单列为「公共」。单击卡片展开全文。"),
          h(
            "div",
            { className: "pmw-chips" },
            h("span", { className: "pmw-chip" }, "记录 ", h("b", null, String(stats.total))),
            h("span", { className: "pmw-chip" }, "活跃 ", h("b", null, String(stats.active))),
            h("span", { className: "pmw-chip" }, "已退场 ", h("b", null, String(stats.retired))),
            h("span", { className: "pmw-chip" }, "工作区 ", h("b", null, String(stats.workspaceCount))),
            h("span", { className: "pmw-chip" }, "公共 ", h("b", null, String(stats.global)))
          ),
          h(
            "div",
            { className: "pmw-toolbar" },
            h("select", { className: "pmw-select", value: scope, onChange: onScopeChange, title: "选择工作区" }, scopeOptions),
            h("input", {
              className: "pmw-input",
              placeholder: "筛选：正文 / 关键词 / ID / 类型",
              value: kw,
              onChange: (e) => setKw(e.target.value),
            }),
            h("select", { className: "pmw-select", value: typeFilter, onChange: (e) => setTypeFilter(e.target.value), title: "类型" }, typeOptions),
            h(
              "label",
              { className: "pmw-check" },
              h("input", { type: "checkbox", checked: showRetired, onChange: (e) => setShowRetired(e.target.checked) }),
              "含已退场"
            ),
            h("button", { className: "pmw-btn", onClick: reload, disabled: busy }, busy ? "刷新中…" : "刷新"),
            h("button", { className: "pmw-btn pmw-btn-primary", onClick: onExport, title: "导出当前工作区范围（含当前筛选）为 CSV，UTF-8 带 BOM" }, "导出当前范围 CSV")
          ),
          notice ? h("div", { className: "pmw-notice pmw-notice-" + notice.kind }, notice.text) : null
        ),
        h("div", { className: "pmw-list" }, listBody),
        footer
      );
    }

    /* ───────────────────────── registration ───────────────────────── */

    function apply(ctx) {
      const disposeRow = ctx.slots.inject(PANEL_SEAT, () =>
        ctx.slots.register({ name: PANEL_SEAT, id: PANEL_ID, order: 8, label: "工作区记忆" }, PanelIcon)
      );
      const disposePage = ctx.slots.inject(MAIN_SEAT, () =>
        ctx.slots.register({ name: MAIN_SEAT, key: PANEL_ID, inject: () => ({}) }, WorkspaceMemoryPanel)
      );
      const dispose = () => {
        try {
          if (typeof disposePage === "function") disposePage();
        } catch (e) {
          /* ignore */
        }
        try {
          if (typeof disposeRow === "function") disposeRow();
        } catch (e) {
          /* ignore */
        }
      };
      if (typeof ctx.effect === "function") ctx.effect(() => dispose);
      else if (typeof ctx.on === "function") ctx.on("dispose", dispose);
    }

    module.exports = {
      inject: ["slots"],
      apply,
      __test: {
        scopeKeyOf,
        buildBuckets,
        filterRecords,
        toCsv,
        csvCell,
        isoOf,
        fileNameFor,
        hash6,
        errorText,
        CSV_COLUMNS,
      },
      __internals: {
        PANEL_ID,
        PANEL_SEAT,
        MAIN_SEAT,
        STORAGE_KEY,
        LIST_ENDPOINT,
        PAGE_FETCH,
        WorkspaceMemoryPanel,
        PanelIcon,
        rpc,
      },
    };
    return module.exports;
  },
});
