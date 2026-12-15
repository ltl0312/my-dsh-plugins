// GENERATED FILE — DO NOT EDIT BY HAND.
// Source: packages/tlsettings/src/client/*  |  Build: pnpm build:client
// DSH client-module boot registration protocol (see dsh-client-modules).
window.__ModuleLoader__.load({
  id: "dsh-plugin-tlsettings",
  factory: (require) => {
    "use strict";
    var __tlsettings_client_exports = (() => {
      var __create = Object.create;
      var __defProp = Object.defineProperty;
      var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
      var __getOwnPropNames = Object.getOwnPropertyNames;
      var __getProtoOf = Object.getPrototypeOf;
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
      var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
        // If the importer is in node compatibility mode or this is not an ESM
        // file that has been converted to a CommonJS file using a Babel-
        // compatible transform (i.e. "__esModule" has not been set), then set
        // "default" to the CommonJS "module.exports" for node compatibility.
        isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
        mod
      ));
      var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
    
      // src/client/entry.ts
      var entry_exports = {};
      __export(entry_exports, {
        apply: () => apply,
        inject: () => inject
      });
    
      // src/client/index.tsx
      var import_react = __toESM(__require("react"), 1);
    
      // src/client/i18n.ts
      var SETTINGS_LOCALE_NS = "tlsettings";
      var DICTIONARIES = {
        zh: {
          nav: "TL \u5DE5\u5177\u7BB1",
          empty: "\u8FD8\u6CA1\u6709\u63D2\u4EF6\u4EA4\u51FA\u8BBE\u7F6E\u9875\u3002",
          emptyHint: "\u5B89\u88C5 tlmemory / tlsearch / tlembed / tlcost / tlrp / tlnotify \u4E4B\u540E\uFF0C\u5B83\u4EEC\u7684\u8BBE\u7F6E\u4F1A\u51FA\u73B0\u5728\u8FD9\u91CC\u3002",
          tablistLabel: "\u63D2\u4EF6\u8BBE\u7F6E\u5206\u9875"
        },
        en: {
          nav: "TL Toolkit",
          empty: "No plugin has published a settings page yet.",
          emptyHint: "Install tlmemory / tlsearch / tlembed / tlcost / tlrp / tlnotify and their settings show up here.",
          tablistLabel: "Plugin settings tabs"
        }
      };
      function detectLang() {
        try {
          if (typeof document !== "undefined") {
            const lang = document.documentElement?.getAttribute("lang") ?? "";
            if (lang.toLowerCase().startsWith("zh")) return "zh";
            if (lang.toLowerCase().startsWith("en")) return "en";
          }
          if (typeof navigator !== "undefined" && navigator.language) {
            return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
          }
        } catch {
        }
        return "zh";
      }
      function translate(lang, key) {
        return DICTIONARIES[lang]?.[key] ?? DICTIONARIES.zh[key] ?? key;
      }
    
      // src/client/styles.ts
      var STYLE_ID = "dsh-tlsettings-client-styles";
      var CLIENT_CSS = `
    .tlsx-root {
      display: flex;
      flex-direction: column;
      gap: 14px;
      min-height: 0;
      font-family: var(--dsw-font-family, inherit);
      color: var(--dsw-alias-label-primary, #1a1a1a);
      font-size: 13px;
    }
    
    /* \u9875\u7B7E\u680F\uFF1A\u6A2A\u5411\u836F\u4E38\uFF0C\u5438\u9876\uFF0C\u8D85\u51FA\u5BBD\u5EA6\u6A2A\u5411\u6EDA\u52A8\u800C\u4E0D\u662F\u6362\u884C\u6324\u6210\u4E00\u5768 */
    .tlsx-tabbar {
      position: sticky;
      top: 0;
      z-index: 2;
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding: 2px 2px 8px;
      scrollbar-width: thin;
      background: var(--dsw-alias-bg-base, transparent);
    }
    .tlsx-tabbar::-webkit-scrollbar { height: 6px; }
    .tlsx-tabbar::-webkit-scrollbar-thumb {
      background: var(--dsw-alias-border-l2, rgba(127,127,127,.32));
      border-radius: 3px;
    }
    
    .tlsx-tab {
      flex: 0 0 auto;
      box-sizing: border-box;
      height: 28px;
      padding: 0 12px;
      border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.26));
      border-radius: 999px;
      background: transparent;
      color: var(--dsw-alias-label-secondary, #666);
      font: inherit;
      font-size: 12.5px;
      line-height: 1;
      cursor: pointer;
      transition: background-color .12s ease, color .12s ease, border-color .12s ease;
    }
    .tlsx-tab:hover {
      background: var(--dsw-alias-bg-hover, rgba(127,127,127,.10));
      color: var(--dsw-alias-label-primary, #1a1a1a);
    }
    .tlsx-tab:focus-visible {
      outline: 2px solid var(--dsw-alias-brand-primary, #4c8dff);
      outline-offset: 1px;
    }
    .tlsx-tab[aria-selected="true"] {
      background: var(--dsw-alias-brand-primary, #4c8dff);
      border-color: var(--dsw-alias-brand-primary, #4c8dff);
      color: #fff;
      font-weight: 600;
    }
    
    .tlsx-panel { min-width: 0; }
    
    /* \u7A7A\u6001 */
    .tlsx-empty {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 28px 16px;
      border: 1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.28));
      border-radius: 12px;
      color: var(--dsw-alias-label-secondary, #666);
      text-align: center;
    }
    .tlsx-empty-hint { color: var(--dsw-alias-label-tertiary, #8a8a8a); font-size: 12px; line-height: 1.55; }
    `;
      function ensureClientStyles() {
        if (typeof document === "undefined") return;
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = CLIENT_CSS;
        document.head.appendChild(style);
      }
      function removeClientStyles() {
        if (typeof document === "undefined") return;
        document.getElementById(STYLE_ID)?.remove();
      }
    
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
      var inject = ["slots", "locale"];
      var SETTINGS_SECTION_ID = "tlsettings";
      var SETTINGS_SECTION_ORDER = 30;
      var remembered = { id: "" };
      function warn(ctx, message, error) {
        try {
          const logger = ctx.get("logger");
          logger?.warn?.(message, error);
        } catch {
        }
      }
      function useLang() {
        const [lang, setLang] = import_react.default.useState(() => detectLang());
        import_react.default.useEffect(() => {
          if (typeof document === "undefined" || typeof MutationObserver === "undefined") return void 0;
          const observer = new MutationObserver(() => setLang(detectLang()));
          try {
            observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang", "class"] });
          } catch {
            return void 0;
          }
          return () => observer.disconnect();
        }, []);
        return lang;
      }
      function useTabs() {
        const [tabs, setTabs] = import_react.default.useState(() => tlSettingsTabs.getSnapshot());
        import_react.default.useEffect(() => {
          setTabs(tlSettingsTabs.getSnapshot());
          return tlSettingsTabs.subscribe(() => setTabs(tlSettingsTabs.getSnapshot()));
        }, []);
        return tabs;
      }
      function TlSettingsHub(props) {
        const tabs = useTabs();
        const lang = useLang();
        const t = (key) => translate(lang, key);
        const [activeId, setActiveId] = import_react.default.useState(() => remembered.id);
        const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0];
        import_react.default.useEffect(() => {
          if (!active) return;
          if (active.id !== remembered.id) remembered.id = active.id;
          if (active.id !== activeId) setActiveId(active.id);
        }, [active, activeId]);
        const tabbar = /* @__PURE__ */ import_react.default.createElement("div", { className: "tlsx-tabbar", role: "tablist", "aria-label": t("tablistLabel") }, tabs.map((tab) => {
          const selected = active?.id === tab.id;
          return /* @__PURE__ */ import_react.default.createElement(
            "button",
            {
              key: tab.id,
              type: "button",
              role: "tab",
              className: "tlsx-tab",
              "aria-selected": selected,
              tabIndex: selected ? 0 : -1,
              onClick: () => {
                remembered.id = tab.id;
                setActiveId(tab.id);
              }
            },
            tab.label()
          );
        }));
        if (!active) {
          return /* @__PURE__ */ import_react.default.createElement("div", { className: "tlsx-root" }, /* @__PURE__ */ import_react.default.createElement("div", { className: "tlsx-empty" }, /* @__PURE__ */ import_react.default.createElement("div", null, t("empty")), /* @__PURE__ */ import_react.default.createElement("div", { className: "tlsx-empty-hint" }, t("emptyHint"))));
        }
        let panel;
        try {
          panel = active.render({ close: props?.close });
        } catch (error) {
          panel = /* @__PURE__ */ import_react.default.createElement("div", { className: "tlsx-empty" }, /* @__PURE__ */ import_react.default.createElement("div", null, String(error?.message ?? error)));
        }
        return /* @__PURE__ */ import_react.default.createElement("div", { className: "tlsx-root" }, tabbar, /* @__PURE__ */ import_react.default.createElement("div", { className: "tlsx-panel", role: "tabpanel" }, panel));
      }
      function apply(ctx) {
        const disposers = [];
        const slots = ctx.slots;
        try {
          ensureClientStyles();
          disposers.push(removeClientStyles);
        } catch (error) {
          warn(ctx, "tlsettings: \u6CE8\u5165\u6837\u5F0F\u5931\u8D25\uFF0C\u9875\u7B7E\u4F1A\u5931\u53BB\u5916\u89C2\u4F46\u4ECD\u53EF\u7528\u3002", error);
        }
        let boundT;
        try {
          const locale = ctx.locale;
          if (locale && typeof locale.register === "function") {
            const registered = locale.register(SETTINGS_LOCALE_NS, DICTIONARIES);
            if (typeof registered === "function") disposers.push(registered);
          }
          if (locale && typeof locale.bind === "function") {
            const bound = locale.bind(SETTINGS_LOCALE_NS);
            if (typeof bound === "function") boundT = bound;
          }
        } catch (error) {
          warn(ctx, "tlsettings: \u6CE8\u518C\u6587\u6848\u547D\u540D\u7A7A\u95F4\u5931\u8D25\uFF0C\u680F\u76EE\u540D\u9000\u56DE\u5185\u7F6E\u8BCD\u8868\u3002", error);
        }
        try {
          const release = tlSettingsTabs.activateHub();
          disposers.push(release);
        } catch (error) {
          warn(ctx, "tlsettings: \u63A5\u7BA1\u5176\u5B83\u63D2\u4EF6\u680F\u76EE\u5931\u8D25\uFF0C\u5B83\u4EEC\u7684\u680F\u76EE\u4F1A\u7EE7\u7EED\u7559\u5728\u5DE6\u680F\u3002", error);
        }
        try {
          const dispose = slots?.inject(
            "settings.section",
            () => slots.register(
              {
                name: "settings.section",
                id: SETTINGS_SECTION_ID,
                order: SETTINGS_SECTION_ORDER,
                // `label` 传 thunk：语言变化时宿主重新取词。
                label: () => boundT ? boundT("nav") : translate(detectLang(), "nav"),
                locale: SETTINGS_LOCALE_NS
              },
              TlSettingsHub
            )
          );
          if (typeof dispose === "function") disposers.push(dispose);
        } catch (error) {
          warn(ctx, "tlsettings: \u6CE8\u518C\u8BBE\u7F6E\u680F\u76EE\u5931\u8D25\u3002", error);
        }
        ctx.effect(
          () => () => {
            for (const dispose of [...disposers].reverse()) {
              try {
                dispose();
              } catch {
              }
            }
            disposers.length = 0;
          },
          "tlsettings:settings-section"
        );
      }
      return __toCommonJS(entry_exports);
    })();
    
    return __tlsettings_client_exports;
  }
});
