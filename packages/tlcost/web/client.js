// dsh-plugin-tlcost client bundle — 由 scripts/build-client.mjs 生成，不要手改
window.__ModuleLoader__.load({
  id: "dsh-plugin-tlcost",
  factory: (require) => {
    "use strict";
    var __tlcost_client_exports = (() => {
      var __defProp = Object.defineProperty;
      var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
      var __getOwnPropNames = Object.getOwnPropertyNames;
      var __hasOwnProp = Object.prototype.hasOwnProperty;
      var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
        get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
      }) : x)(function(x) {
        if (typeof require !== "undefined") return require.apply(this, arguments);
        throw Error('Dynamic require of "' + x + '" is not supported');
      });
      var __export = (target, all) => {
        for (var name in all)
          __defProp(target, name, { get: all[name], enumerable: true });
      };
      var __copyProps = (to, from, except, desc) => {
        if (from && typeof from === "object" || typeof from === "function") {
          for (let key of __getOwnPropNames(from))
            if (!__hasOwnProp.call(to, key) && key !== except)
              __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
        }
        return to;
      };
      var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

      // src/client/entry.ts
      var entry_exports = {};
      __export(entry_exports, {
        apply: () => apply,
        inject: () => inject
      });

      // src/client/index.tsx
      var import_react = __require("react");

      // src/client/settings-tab.ts
      var TL_SETTINGS_TABS_KEY = "__DSH_TL_SETTINGS_TABS__";
      function createTlSettingsTabs() {
        const globalObject = globalThis;
        const existing = globalObject[TL_SETTINGS_TABS_KEY];
        if (existing && existing.version === 1) return existing;
        const records = /* @__PURE__ */ new Map();
        const listeners = /* @__PURE__ */ new Set();
        const hub = { active: false };
        let failureCount = 0;
        let snapshot = [];
        function rebuild() {
          snapshot = [...records.values()].map((record) => ({
            id: record.id,
            order: record.order,
            label: record.label,
            render: record.render
          })).sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
        }
        function notify() {
          rebuild();
          for (const listener of [...listeners]) {
            try {
              listener();
            } catch {
            }
          }
        }
        function unmountOwn(record) {
          const off = record.off;
          record.off = null;
          if (!off) return;
          try {
            off();
          } catch {
            failureCount += 1;
          }
        }
        function mountOwn(record) {
          if (record.off || hub.active) return;
          try {
            const off = record.mountOwnSection();
            record.off = typeof off === "function" ? off : null;
          } catch {
            record.off = null;
            failureCount += 1;
          }
        }
        const api = {
          version: 1,
          publish(entry) {
            if (!entry || typeof entry.id !== "string" || entry.id.length === 0) {
              throw new Error("[tl-settings] publishTlSettingsTab: entry.id \u5FC5\u586B");
            }
            if (typeof entry.render !== "function") {
              throw new Error(`[tl-settings] publishTlSettingsTab(${entry.id}): entry.render \u5FC5\u987B\u662F\u51FD\u6570`);
            }
            const previous = records.get(entry.id);
            if (previous) unmountOwn(previous);
            const record = {
              id: entry.id,
              order: typeof entry.order === "number" ? entry.order : 0,
              label: typeof entry.label === "function" ? entry.label : () => entry.id,
              render: entry.render,
              mountOwnSection: typeof entry.mountOwnSection === "function" ? entry.mountOwnSection : () => void 0,
              off: null
            };
            records.set(record.id, record);
            mountOwn(record);
            notify();
            let disposed = false;
            return () => {
              if (disposed) return;
              disposed = true;
              unmountOwn(record);
              if (records.get(record.id) === record) records.delete(record.id);
              notify();
            };
          },
          activateHub() {
            hub.active = true;
            for (const record of records.values()) unmountOwn(record);
            notify();
            let released = false;
            return () => {
              if (released) return;
              released = true;
              hub.active = false;
              for (const record of records.values()) mountOwn(record);
              notify();
            };
          },
          subscribe(listener) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
          getSnapshot() {
            return snapshot;
          },
          isHubActive() {
            return hub.active;
          },
          failures() {
            return failureCount;
          }
        };
        rebuild();
        globalObject[TL_SETTINGS_TABS_KEY] = api;
        return api;
      }
      var tlSettingsTabs = createTlSettingsTabs();

      // src/client/index.tsx
      var inject = ["slots", "locale", "sidebarRightTabs", "sidebarRight"];
      var ENDPOINT = "http://127.0.0.1:4893";
      var TAB_ID = "dsh-plugin-tlcost";
      var TAB_KIND = "tlcost";
      var PANE_KEYS = [TAB_ID, TAB_KIND];
      function shortenIds(text) {
        return text.replace(/session-([0-9a-f]{8})[0-9a-f-]{4,}/gi, "session-$1");
      }
      function compact(value) {
        if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
        if (value >= 1e4) return `${(value / 1e3).toFixed(1)}k`;
        return Math.round(value).toLocaleString("en-US");
      }
      function pct(ratio) {
        return `${(ratio * 100).toFixed(1)}%`;
      }
      function money(value) {
        return value === null ? "\u2014" : `$${value.toFixed(3)}`;
      }
      var tableStyle = { width: "100%", borderCollapse: "collapse", fontSize: 12, tableLayout: "fixed" };
      var thStyle = { textAlign: "left", padding: "4px 6px", opacity: 0.65, fontWeight: 500, whiteSpace: "nowrap" };
      var tdStyle = { padding: "3px 6px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
      var numStyle = { ...tdStyle, textAlign: "right" };
      var sectionTitle = { fontSize: 12, opacity: 0.6, margin: "14px 0 4px" };
      var buttonStyle = {
        fontSize: 11,
        padding: "2px 8px",
        borderRadius: 6,
        border: "1px solid rgba(127,127,127,.35)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer"
      };
      function rowsTable(rows, shareHeader) {
        if (rows.length === 0) return (0, import_react.createElement)("div", { style: { opacity: 0.55, fontSize: 12 } }, "\u6CA1\u6709\u53EF\u5F52\u56E0\u7684\u6765\u6E90");
        return (0, import_react.createElement)(
          "table",
          { style: tableStyle },
          (0, import_react.createElement)(
            "thead",
            null,
            (0, import_react.createElement)(
              "tr",
              null,
              (0, import_react.createElement)("th", { style: thStyle }, "\u6765\u6E90"),
              (0, import_react.createElement)("th", { style: { ...thStyle, textAlign: "right" } }, "\u6BCF\u8F6E token"),
              (0, import_react.createElement)("th", { style: { ...thStyle, textAlign: "right" } }, "\u51FA\u73B0\u8F6E\u6B21"),
              (0, import_react.createElement)("th", { style: { ...thStyle, textAlign: "right" } }, shareHeader),
              (0, import_react.createElement)("th", { style: { ...thStyle, textAlign: "right" } }, "\u6708\u6210\u672C\u4F30\u7B97")
            )
          ),
          (0, import_react.createElement)(
            "tbody",
            null,
            ...rows.map(
              (row) => (0, import_react.createElement)(
                "tr",
                { key: row.label },
                (0, import_react.createElement)("td", { style: tdStyle, title: row.label }, row.label),
                (0, import_react.createElement)("td", { style: numStyle }, compact(row.tokensPerTurn)),
                (0, import_react.createElement)("td", { style: numStyle }, String(row.occurrences)),
                (0, import_react.createElement)("td", { style: numStyle }, pct(row.share)),
                (0, import_react.createElement)("td", { style: numStyle }, money(row.monthlyCost))
              )
            )
          )
        );
      }
      function useLoad(url) {
        const [data, setData] = (0, import_react.useState)(null);
        const [error, setError] = (0, import_react.useState)(null);
        const [loading, setLoading] = (0, import_react.useState)(false);
        const load = (0, import_react.useCallback)(
          (fresh = false) => {
            setLoading(true);
            fetch(`${url}${fresh ? (url.includes("?") ? "&" : "?") + "fresh=1" : ""}`, { cache: "no-store" }).then((response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              return response.json();
            }).then((value) => {
              setData(value);
              setError(null);
            }).catch((reason) => setError(reason.message)).finally(() => setLoading(false));
          },
          [url]
        );
        (0, import_react.useEffect)(() => load(false), [load]);
        return { data, error, load, loading };
      }
      function Header(props) {
        return (0, import_react.createElement)(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 10 } },
          (0, import_react.createElement)("div", { style: { fontSize: 13, fontWeight: 600, flex: 1 } }, props.title),
          props.extra ?? null,
          (0, import_react.createElement)("button", { style: buttonStyle, onClick: props.onRefresh, disabled: props.loading }, props.loading ? "\u5237\u65B0\u4E2D\u2026" : "\u5237\u65B0")
        );
      }
      function Card(props) {
        const snap = props.snap;
        const top3 = snap.rows.slice(0, 3).map((row) => `${row.label} ${pct(row.share)}`).join(" \xB7 ");
        const advice = snap.advice[0];
        return (0, import_react.createElement)(
          "div",
          {
            style: {
              border: "1px solid rgba(127,127,127,.25)",
              borderRadius: 10,
              padding: "10px 12px",
              marginBottom: 14,
              lineHeight: 1.8,
              fontSize: 12,
              background: "rgba(127,127,127,.06)"
            }
          },
          (0, import_react.createElement)("div", null, `\u7CFB\u7EDF\u63D0\u793A\u603B\u91CF ${compact(snap.totals.systemTokensPerTurn)} tok/\u8F6E\uFF08\u4F30\u7B97\uFF0C\u7CFB\u6570 \xD7${snap.coefficient.toFixed(3)}\uFF09`),
          (0, import_react.createElement)("div", null, `Top3\uFF1A${top3.length > 0 ? top3 : "\u2014"}`),
          (0, import_react.createElement)("div", { style: { opacity: 0.85 } }, advice === void 0 ? "\u2192 \u6CA1\u6709\u53EF\u5EFA\u8BAE\u7684\u6536\u7F29\u9879" : `\u2192 ${advice.action}\uFF0C\u4EE3\u4EF7\uFF1A${advice.cost}`)
        );
      }
      function Footer(props) {
        const snap = props.snap;
        const calibration = snap.calibration;
        const calibrationText = calibration.worstDate === void 0 ? "\u65E0\u65E5\u53EF\u5BF9\u62CD\uFF08\u8986\u76D6\u7387\u4E0D\u8DB3\u6216\u5F53\u5929\u8FD8\u6CA1\u7ED3\u7B97\uFF09" : `\u6309\u5929\u5BF9\u62CD\u6700\u5DEE ${pct(Math.abs(calibration.errorPct ?? 0))} @${calibration.worstDate}${calibration.withinTolerance ? "" : "\uFF08\u8D85\u7EBF\uFF09"}`;
        return (0, import_react.createElement)(
          "div",
          { style: { fontSize: 11, opacity: 0.7, lineHeight: 1.7, marginTop: 10 } },
          (0, import_react.createElement)("div", null, `\u7A97\u53E3 ${snap.window.from} \u2192 ${snap.window.to}\uFF08${snap.window.days} \u5929\uFF09 \xB7 ${snap.window.sessions} \u4F1A\u8BDD / ${snap.window.requests} \u8BF7\u6C42 / ${snap.window.turns} \u8F6E`),
          (0, import_react.createElement)(
            "div",
            null,
            `\u6BCF\u8BF7\u6C42\u56FA\u5B9A\u8F93\u5165 ${compact(snap.totals.tokensPerTurn)} tok\uFF08\u63D0\u793A ${compact(snap.totals.systemTokensPerTurn)} / \u5386\u53F2 ${compact(snap.totals.historyTokensPerTurn)} / \u5DE5\u5177 ${compact(snap.totals.toolsTokensPerTurn)}\uFF09\xB7 \u5DE5\u5177 ${snap.totals.toolCount} \u4E2A ${compact(snap.toolTaxTotal)} tok`
          ),
          (0, import_react.createElement)("div", null, `\u4F30\u7B97 ${compact(calibration.estimatedTokens)} \xB7 \u8D26\u672C ${compact(calibration.ledgerInputTokens)} \xB7 ${calibrationText}`),
          (0, import_react.createElement)("div", null, `\u6708\u6210\u672C\u4F30\u7B97\u5408\u8BA1 ${money(snap.totals.monthlyCost)}\uFF08\u6309 ${snap.window.days} \u5929\u5916\u63A8 30 \u5929\uFF09`)
        );
      }
      var TlcostSection = (props) => {
        const open = props.openRightbar;
        const { data, error, load, loading } = useLoad(`${ENDPOINT}/api/report?days=7`);
        const children = [
          (0, import_react.createElement)(Header, {
            key: "header",
            title: "\u6309\u8BF7\u6C42\u8F93\u5165\u5F52\u56E0",
            onRefresh: () => load(true),
            loading,
            extra: typeof open === "function" ? (0, import_react.createElement)("button", { key: "open", style: buttonStyle, onClick: () => open() }, "\u5728\u53F3\u680F\u6253\u5F00") : null
          })
        ];
        if (error !== null) {
          children.push((0, import_react.createElement)("div", { key: "error", style: { fontSize: 12, opacity: 0.75, marginBottom: 8 } }, `\u7AEF\u70B9\u4E0D\u53EF\u7528\uFF1A${error}\uFF08tlcost \u9762\u677F\u670D\u52A1\u9ED8\u8BA4 127.0.0.1:4893\uFF09`));
        }
        if (data !== null) {
          children.push((0, import_react.createElement)(Card, { key: "card", snap: data }));
          children.push((0, import_react.createElement)("div", { key: "prompt-title", style: sectionTitle }, "\u63D0\u793A\u8BCD\u6765\u6E90\uFF08\u5206\u6BCD = \u7CFB\u7EDF\u63D0\u793A\uFF09"));
          children.push((0, import_react.createElement)("div", { key: "prompt-table" }, rowsTable(data.rows, "\u5360\u7CFB\u7EDF\u63D0\u793A")));
          children.push((0, import_react.createElement)("div", { key: "context-title", style: sectionTitle }, "\u4E0A\u4E0B\u6587\u7A0E\uFF08\u4E0D\u53C2\u4E0E\u4E0A\u9762\u7684\u63D0\u793A\u8BCD\u5360\u6BD4\uFF0C\u5408\u8BA1\u5373\u6BCF\u8BF7\u6C42\u8F93\u5165\u7684\u5927\u5934\uFF09"));
          children.push((0, import_react.createElement)("div", { key: "context-table" }, rowsTable(data.context, "\u5360\u6574\u4F53\u8F93\u5165")));
          children.push((0, import_react.createElement)(Footer, { key: "footer", snap: data }));
          if (data.warnings.length > 0) {
            children.push(
              (0, import_react.createElement)(
                "ul",
                { key: "warnings", style: { margin: "10px 0 0", paddingLeft: 18, fontSize: 11, opacity: 0.7, lineHeight: 1.7 } },
                ...data.warnings.map((warning, index) => (0, import_react.createElement)("li", { key: index }, shortenIds(warning)))
              )
            );
          }
        }
        return (0, import_react.createElement)("div", { style: { padding: "4px 2px" } }, ...children);
      };
      var TlcostPane = () => {
        const { data, error, load, loading } = useLoad(`${ENDPOINT}/api/breakdown?days=7`);
        (0, import_react.useEffect)(() => {
          console.log("[tlcost] \u53F3\u680F\u5361\u5DF2\u6E32\u67D3");
        }, []);
        const children = [
          (0, import_react.createElement)(Header, { key: "header", title: "\u9010\u4F1A\u8BDD\u8F93\u5165\u6210\u672C", onRefresh: () => load(true), loading })
        ];
        if (error !== null) {
          children.push((0, import_react.createElement)("div", { key: "error", style: { fontSize: 12, opacity: 0.75 } }, `\u7AEF\u70B9\u4E0D\u53EF\u7528\uFF1A${error}`));
        }
        if (data !== null) {
          const head = data.sessions.length === 0 ? "\u7A97\u53E3\u91CC\u6CA1\u6709\u4F1A\u8BDD" : `${data.sessions.length} \u4E2A\u4F1A\u8BDD \xB7 ${data.window.from} \u2192 ${data.window.to}`;
          children.push((0, import_react.createElement)("div", { key: "head", style: { fontSize: 11, opacity: 0.6, marginBottom: 8 } }, head));
          for (const session of data.sessions) {
            const top = session.blocks[0];
            children.push(
              (0, import_react.createElement)(
                "div",
                {
                  key: session.id,
                  style: { border: "1px solid rgba(127,127,127,.22)", borderRadius: 8, padding: "8px 10px", marginBottom: 8, fontSize: 11 }
                },
                (0, import_react.createElement)(
                  "div",
                  { style: { display: "flex", gap: 8, marginBottom: 2 } },
                  (0, import_react.createElement)("span", { style: { fontWeight: 600, flex: 1 } }, shortenIds(session.id)),
                  (0, import_react.createElement)("span", { style: { opacity: 0.65 } }, `${session.requests} \u8BF7\u6C42 / ${session.turns} \u8F6E`)
                ),
                (0, import_react.createElement)("div", { style: { opacity: 0.55, marginBottom: 2 } }, `${session.slug}${session.agentPreset === void 0 ? "" : ` \xB7 ${session.agentPreset}`}`),
                (0, import_react.createElement)("div", null, `\u63D0\u793A ${compact(session.blocks.reduce((sum, block) => sum + block.tokensPerRequest, 0))} tok/\u8BF7\u6C42${top === void 0 ? "" : ` \xB7 ${top.label} ${pct(top.share)}`}`),
                (0, import_react.createElement)("div", { style: { opacity: 0.75 } }, `\u5386\u53F2 ${compact(session.historyPerRequest)} \xB7 \u5DE5\u5177 ${compact(session.toolsPerRequest)}\uFF08${session.toolCount} \u4E2A\uFF09`)
              )
            );
          }
        }
        return (0, import_react.createElement)("div", { style: { padding: "8px 10px" } }, ...children);
      };
      function pickService(ctx, name) {
        try {
          const value = ctx.get?.(name);
          if (value !== void 0 && value !== null) return value;
        } catch {
        }
        return ctx[name];
      }
      var openTabInRightbar = null;
      function apply(ctx) {
        const disposers = [];
        const keep = (value) => {
          if (typeof value === "function") disposers.push(value);
        };
        try {
          const locale = ctx.locale;
          if (locale !== void 0) {
            try {
              locale.register("tlcost", {
                zh: { title: "\u6210\u672C\u5F52\u56E0", section: "\u6309\u8BF7\u6C42\u8F93\u5165\u5F52\u56E0", pane: "\u9010\u4F1A\u8BDD\u8F93\u5165\u6210\u672C" },
                en: { title: "Input cost", section: "Input cost attribution", pane: "Per-session input cost" }
              });
            } catch (error) {
              console.warn("[tlcost] locale \u6CE8\u518C\u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF09", error);
            }
          }
        } catch (error) {
          console.warn("[tlcost] locale \u670D\u52A1\u4E0D\u53EF\u7528\uFF08\u5DF2\u9694\u79BB\uFF09", error);
        }
        const registerSection = () => {
          const slots = ctx.slots;
          const component = (props) => (0, import_react.createElement)(TlcostSection, { ...props, openRightbar: openTabInRightbar });
          try {
            keep(
              tlSettingsTabs.publish({
                id: "tlcost",
                order: 32,
                label: () => "\u6210\u672C\u5F52\u56E0",
                render: () => (0, import_react.createElement)(TlcostSection, { openRightbar: openTabInRightbar }),
                mountOwnSection: () => {
                  if (slots === void 0) {
                    console.warn("[tlcost] \u6CA1\u6709 slots \u670D\u52A1\uFF0C\u8BBE\u7F6E\u9875\u5361\u7247\u65E0\u6CD5\u6CE8\u518C");
                    return void 0;
                  }
                  const register = () => slots.register(
                    { name: "settings.section", id: "tlcost", order: 32, label: "\u6210\u672C\u5F52\u56E0", locale: "tlcost" },
                    component
                  );
                  try {
                    if (typeof slots.inject === "function") {
                      return slots.inject("settings.section", register);
                    }
                    return register();
                  } catch (error) {
                    console.warn("[tlcost] \u8BBE\u7F6E\u9875\u5361\u7247\u6CE8\u518C\u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF09", error);
                    return void 0;
                  }
                }
              })
            );
          } catch (error) {
            console.warn("[tlcost] \u9875\u7B7E\u53D1\u5E03\u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF09", error);
          }
        };
        const registerRightbar = (scope) => {
          const tabs = pickService(scope, "sidebarRightTabs");
          const rightbar = pickService(scope, "sidebarRight");
          if (rightbar !== void 0 && typeof rightbar.openTab === "function") {
            openTabInRightbar = () => {
              console.log("[tlcost] openTab(tlcost)");
              try {
                rightbar.openTab(TAB_KIND);
              } catch (error) {
                console.warn("[tlcost] openTab \u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF09", error);
              }
            };
          }
          if (tabs === void 0 || typeof tabs.register !== "function") {
            console.warn("[tlcost] \u6CA1\u6709 sidebarRightTabs \u670D\u52A1\uFF0C\u53F3\u680F\u5361\u7C7B\u578B\u65E0\u6CD5\u6CE8\u518C");
            return;
          }
          try {
            keep(
              tabs.register({
                id: TAB_ID,
                kind: TAB_KIND,
                priority: "extension",
                keepMounted: true,
                title: () => "\u6210\u672C\u5F52\u56E0",
                guide: [
                  {
                    id: "breakdown",
                    kind: TAB_KIND,
                    order: 40,
                    title: () => "\u6210\u672C\u5F52\u56E0",
                    description: () => "\u9010\u4F1A\u8BDD\u770B\u63D0\u793A\u8BCD\u91CC\u8C01\u6700\u8D35"
                  }
                ]
              })
            );
            console.log(`[tlcost] \u53F3\u680F\u7C7B\u578B\u5DF2\u6CE8\u518C id=${TAB_ID} kind=${TAB_KIND}`);
          } catch (error) {
            console.warn("[tlcost] \u53F3\u680F\u7C7B\u578B\u6CE8\u518C\u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF09", error);
          }
          const slots = scope.slots ?? ctx.slots;
          if (slots === void 0) {
            console.warn("[tlcost] \u6CA1\u6709 slots \u670D\u52A1\uFF0C\u53F3\u680F\u5361\u4F53\u65E0\u6CD5\u6CE8\u518C");
            return;
          }
          for (const key of PANE_KEYS) {
            const register = () => slots.register({ name: "sidebar.right.pane.tab", key, locale: "tlcost" }, TlcostPane);
            try {
              if (typeof slots.inject === "function") keep(slots.inject("sidebar.right.pane.tab", register));
              else keep(register());
              console.log(`[tlcost] \u53F3\u680F\u5361\u4F53\u5DF2\u6CE8\u518C key=${key}`);
            } catch (error) {
              console.warn(`[tlcost] \u53F3\u680F\u5361\u4F53\u6CE8\u518C\u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF09 key=${key}`, error);
            }
          }
        };
        try {
          registerSection();
          if (typeof ctx.inject === "function") {
            try {
              keep(ctx.inject(["sidebarRightTabs"], (scoped) => registerRightbar(scoped ?? ctx)));
            } catch (error) {
              console.warn("[tlcost] \u53F3\u680F\u670D\u52A1\u6CE8\u5165\u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF0C\u9000\u56DE\u76F4\u8BFB\uFF09", error);
              registerRightbar(ctx);
            }
          } else {
            registerRightbar(ctx);
          }
        } catch (error) {
          console.warn("[tlcost] \u9762\u677F\u6CE8\u518C\u6574\u4F53\u5931\u8D25\uFF08\u5DF2\u9694\u79BB\uFF09", error);
        }
        return () => {
          openTabInRightbar = null;
          for (const dispose of disposers.splice(0)) {
            try {
              dispose();
            } catch {
            }
          }
        };
      }
      return __toCommonJS(entry_exports);
    })();

    return __tlcost_client_exports
  },
});
