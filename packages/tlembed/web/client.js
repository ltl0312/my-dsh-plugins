// GENERATED FILE — DO NOT EDIT BY HAND.
// Source: packages/tlembed/src/client/*  |  Build: pnpm build:client
// DSH client-module boot registration protocol (see dsh-client-modules).
window.__ModuleLoader__.load({
  id: "dsh-plugin-tlembed",
  factory: (require) => {
    "use strict";
var __tlembed_client_exports = (() => {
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
  var import_react2 = __toESM(__require("react"), 1);

  // src/client/model.ts
  var SETTINGS_NS = "dsh-plugin-tlembed";
  var SETTINGS_NS_HINT = "tlembed";
  var SETTINGS_SECTION_ID = "tlembed";
  var SETTINGS_SECTION_ORDER = 32;
  var SETTINGS_LOCALE_NS = "tlembed";
  var CHANNEL_MODES = ["hybrid", "vec", "fts", "off"];
  var FIELD_ORDER = [
    { key: "mode", type: "mode" },
    { key: "enabled", type: "boolean" },
    { key: "modelDir", type: "string" },
    { key: "pythonPath", type: "string" },
    { key: "idleTimeoutSec", type: "number" },
    { key: "threads", type: "number" },
    { key: "topK", type: "number" },
    { key: "minScore", type: "number" },
    { key: "maxRestarts", type: "number" },
    { key: "autoStart", type: "boolean" }
  ];
  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
  function unwrap(response) {
    if (isRecord(response) && "ok" in response) {
      const envelope = response;
      if (envelope.ok === true) return { ok: true, value: envelope.value };
      const message = typeof envelope.error?.message === "string" ? envelope.error.message : "";
      return { ok: false, message: message || "\u8BBE\u7F6E\u670D\u52A1\u8FD4\u56DE\u5931\u8D25", code: envelope.error?.code };
    }
    return { ok: true, value: response };
  }
  function isConflict(message) {
    return message.includes("changed since it was read") || message.includes("SETTINGS_CONFLICT");
  }
  function pickNamespace(view, preferred = SETTINGS_NS) {
    const namespaces = isRecord(view) && Array.isArray(view.namespaces) ? view.namespaces : [];
    const exact = namespaces.find((ns) => ns?.ns === preferred);
    if (exact !== void 0) return exact;
    const candidates = namespaces.filter(
      (ns) => typeof ns?.ns === "string" && ns.ns.toLowerCase().includes(SETTINGS_NS_HINT)
    );
    return candidates.length === 1 ? candidates[0] : void 0;
  }
  function rootNode(schema) {
    if (!isRecord(schema)) return void 0;
    const refs = isRecord(schema.refs) ? schema.refs : void 0;
    const uid = typeof schema.uid === "number" ? schema.uid : void 0;
    if (refs !== void 0 && uid !== void 0) {
      const root = refs[String(uid)];
      if (isRecord(root)) return root;
    }
    return schema;
  }
  function resolveDictNode(schema, entry) {
    if (isRecord(entry) && typeof entry.type === "string") return entry;
    if (typeof entry !== "number" || !isRecord(schema)) return void 0;
    const refs = isRecord(schema.refs) ? schema.refs : void 0;
    const node = refs?.[String(entry)];
    return isRecord(node) ? node : void 0;
  }
  function normalize(type, raw) {
    if (type === "boolean") return raw === true;
    if (raw === void 0 || raw === null) return "";
    return String(raw);
  }
  function fieldsFromView(view) {
    const root = rootNode(view?.schema);
    const dict = isRecord(root) && isRecord(root.dict) ? root.dict : void 0;
    if (dict === void 0) return [];
    const values = isRecord(view?.value) ? view?.value : {};
    const fields = [];
    for (const spec of FIELD_ORDER) {
      if (!(spec.key in dict)) continue;
      const node = resolveDictNode(view?.schema, dict[spec.key]);
      const meta = isRecord(node) && isRecord(node.meta) ? node.meta : {};
      const declared = meta.default;
      const raw = values[spec.key] !== void 0 ? values[spec.key] : declared;
      const defaultText = declared === void 0 || declared === null || normalize(spec.type, declared) === "" ? void 0 : String(normalize(spec.type, declared));
      fields.push({
        key: spec.key,
        type: spec.type,
        value: normalize(spec.type, raw),
        defaultText,
        hint: typeof meta.description === "string" ? meta.description : void 0
      });
    }
    return fields;
  }
  function draftOf(fields) {
    const draft = {};
    for (const field of fields) draft[field.key] = field.value;
    return draft;
  }
  function isDirty(fields, draft) {
    for (const field of fields) {
      if ((draft[field.key] ?? field.value) !== field.value) return true;
    }
    return false;
  }
  function buildSavePlan(fields, draft) {
    const patch = {};
    const unset = [];
    for (const field of fields) {
      const next = draft[field.key] ?? field.value;
      if (next === field.value) continue;
      if (field.type === "boolean") {
        patch[field.key] = next === true;
        continue;
      }
      const text = String(next).trim();
      if (field.type === "mode") {
        if (!CHANNEL_MODES.includes(text)) return { patch: {}, unset: [], invalid: field.key };
        patch[field.key] = text;
        continue;
      }
      if (field.type === "string") {
        if (text === "") unset.push(field.key);
        else patch[field.key] = text;
        continue;
      }
      const parsed = Number(text);
      if (text === "" || !Number.isFinite(parsed)) return { patch: {}, unset: [], invalid: field.key };
      patch[field.key] = parsed;
    }
    return { patch, unset };
  }
  function resetField(field, draft) {
    const next = { ...draft };
    if (field.defaultText !== void 0) {
      next[field.key] = field.type === "boolean" ? field.defaultText === "true" : field.defaultText;
    } else {
      next[field.key] = field.type === "boolean" ? false : "";
    }
    return next;
  }
  function reindexOp(now = Date.now()) {
    return { op: "set", path: ["reindexRequestAt"], value: now };
  }

  // src/client/i18n.ts
  var zh = {
    nav: "\u5411\u91CF\u68C0\u7D22",
    title: "\u5411\u91CF\u68C0\u7D22\uFF08tlembed\uFF09",
    subtitle: "\u628A\u8BED\u4E49\u901A\u9053\u6302\u5230 tlmemory \u7684\u53EC\u56DE\u4E0A\uFF1AFTS \u4ECD\u662F\u4E3B\u901A\u9053\uFF0C\u5411\u91CF\u53EA\u8865\u300C\u540C\u4E49\u8BCD/\u6539\u5199\u540E\u4ECD\u8BE5\u547D\u4E2D\u7684\u8BB0\u5FC6\u300D\u3002\u4FA7\u8F66\u4E0D\u53EF\u7528\u65F6\u81EA\u52A8\u9000\u56DE\u7EAF FTS\uFF0C\u4E0D\u62A5\u9519\u3002",
    mode: "\u901A\u9053\u6A21\u5F0F",
    mode_hybrid: "\u6DF7\u5408\uFF08FTS + \u5411\u91CF\uFF09",
    mode_vec: "\u4EC5\u5411\u91CF",
    mode_fts: "\u4EC5 FTS",
    mode_off: "\u5173\u95ED",
    mode_note_hybrid: "\u63A8\u8350\uFF1A\u4E24\u8DEF\u5404\u53D6\u524D\u82E5\u5E72\u6761\uFF0C\u7528 RRF \u878D\u5408\u540E\u4ECD\u6309\u539F\u6709\u7684\u5F3A\u5316\u6B21\u6570/\u7F6E\u9876/\u5DE5\u7A0B\u504F\u7F6E\u6392\u5E8F\u3002",
    mode_note_vec: "\u53EA\u5728\u5411\u91CF\u547D\u4E2D\u91CC\u6311\uFF1B\u77ED\u8BCD\uFF08\u4E0D\u8DB3 3 \u5B57\uFF09\u4E5F\u80FD\u547D\u4E2D\uFF0C\u4F46\u4F1A\u5931\u53BB\u5B57\u9762\u7CBE\u786E\u5339\u914D\u7684\u5F3A\u5EA6\u3002",
    mode_note_fts: "\u5B8C\u5168\u56DE\u5230\u6539\u9020\u524D\u7684\u884C\u4E3A\u3002\u7B49\u4EF7\u4E8E\u4E0D\u88C5\u672C\u63D2\u4EF6\uFF08\u4F46\u4FA7\u8F66\u4ECD\u4F1A\u88AB\u542F\u52A8\uFF09\u3002",
    mode_note_off: "\u4E0D\u542F\u52A8\u4FA7\u8F66\u3001\u4E0D\u6CE8\u518C\u63D0\u4F9B\u65B9\uFF0Ctlmemory \u5B8C\u5168\u6309 FTS \u5DE5\u4F5C\u3002",
    loading: "\u6B63\u5728\u8BFB\u53D6\u8BBE\u7F6E\u2026",
    load_failed: "\u8BFB\u53D6\u8BBE\u7F6E\u5931\u8D25\uFF1A{reason}",
    namespace_missing: "\u6CA1\u6709\u627E\u5230\u672C\u63D2\u4EF6\u7684\u8BBE\u7F6E\u547D\u540D\u7A7A\u95F4\uFF08{ns}\uFF09\uFF0C\u5BBF\u4E3B\u53EF\u80FD\u6CA1\u6709\u52A0\u8F7D tlembed\u3002",
    readonly: "\u5F53\u524D\u914D\u7F6E\u6587\u6863\u662F\u53EA\u8BFB\u7684\uFF0C\u9762\u677F\u6539\u4E0D\u4E86\u3002",
    save: "\u4FDD\u5B58",
    saving: "\u4FDD\u5B58\u4E2D\u2026",
    reset: "\u6062\u590D\u9ED8\u8BA4\u503C",
    reindex: "\u91CD\u5EFA\u5411\u91CF\u7D22\u5F15",
    reindexing: "\u5DF2\u53D1\u51FA\u91CD\u5EFA\u8BF7\u6C42\u2026",
    reindex_sent: "\u91CD\u5EFA\u8BF7\u6C42\u5DF2\u5199\u5165\u914D\u7F6E\uFF1B\u5BBF\u4E3B\u91CD\u8F7D\u63D2\u4EF6\u540E\u4F1A\u81EA\u52A8\u6267\u884C\u4E00\u6B21\uFF08\u7ED3\u679C\u89C1\u65E5\u5FD7\u6216 tlembed_status\uFF09\u3002",
    saved: "\u5DF2\u4FDD\u5B58\u3002\u6A21\u5F0F/\u8DEF\u5F84\u7C7B\u6539\u52A8\u4F1A\u8BA9\u5BBF\u4E3B\u91CD\u65B0\u52A0\u8F7D\u672C\u63D2\u4EF6\u3002",
    conflict: "\u8BBE\u7F6E\u5DF2\u88AB\u522B\u5904\u4FEE\u6539\uFF0C\u5DF2\u91CD\u65B0\u8BFB\u53D6\uFF0C\u8BF7\u518D\u4FDD\u5B58\u4E00\u6B21\u3002",
    invalid: "\u300C{field}\u300D\u4E0D\u662F\u6709\u6548\u6570\u5B57\uFF0C\u672A\u4FDD\u5B58\u3002",
    unchanged: "\u6CA1\u6709\u6539\u52A8\u3002",
    status_title: "\u8FD0\u884C\u72B6\u6001",
    status_hint: "\u8FD9\u91CC\u662F\u914D\u7F6E\uFF1B\u4FA7\u8F66\u662F\u5426\u771F\u7684\u5728\u8DD1\u8981\u770B\u8FD0\u884C\u6001\u3002\u7528 tlembed_status \u5DE5\u5177\u67E5\u8BE2\uFF08restart=true \u53EF\u91CD\u542F\u4FA7\u8F66\uFF09\u3002",
    field_enabled: "\u542F\u7528\u63D2\u4EF6",
    field_enabled_hint: "\u5173\u6389\u7B49\u4E8E\u5B8C\u5168\u5378\u8F7D\u672C\u63D2\u4EF6\u7684\u6548\u679C\uFF1A\u4E0D\u6CE8\u518C\u63D0\u4F9B\u65B9\uFF0C\u4E0D\u542F\u52A8\u4FA7\u8F66\u3002",
    field_autoStart: "\u968F\u5BBF\u4E3B\u542F\u52A8\u4FA7\u8F66",
    field_modelDir: "\u6A21\u578B\u76EE\u5F55",
    field_modelDir_hint: "\u7559\u7A7A\u4F7F\u7528\u9ED8\u8BA4\u76EE\u5F55 C:\\Models\\bge-small-zh-v1.5\uFF08\u76EE\u5F55\u91CC\u8981\u6709 model.onnx \u4E0E tokenizer.json\uFF09\u3002",
    field_pythonPath: "Python \u89E3\u91CA\u5668",
    field_pythonPath_hint: "\u7559\u7A7A\u4F7F\u7528 PATH \u91CC\u7684 python\uFF1B\u9700\u8981\u5DF2\u5B89\u88C5 onnxruntime \u4E0E tokenizers\u3002",
    field_idleTimeoutSec: "\u7A7A\u95F2\u9000\u51FA\u79D2\u6570",
    field_idleTimeoutSec_hint: "\u4FA7\u8F66\u95F2\u7F6E\u8FD9\u4E48\u4E45\u540E\u81EA\u5DF1\u9000\u51FA\uFF0C\u628A\u5185\u5B58\u8FD8\u56DE\u53BB\uFF1B\u4E0B\u6B21\u53EC\u56DE\u6309\u9700\u62C9\u8D77\u3002",
    field_threads: "ONNX \u7EBF\u7A0B\u6570",
    field_threads_hint: "\u8D8A\u5C0F\u8D8A\u7701 CPU\uFF0C\u8D8A\u5927\u5355\u6761\u8D8A\u5FEB\u3002\u9ED8\u8BA4 2\u3002",
    field_topK: "\u5411\u91CF\u5019\u9009\u6761\u6570",
    field_topK_hint: "\u5411\u91CF\u901A\u9053\u5148\u53D6\u8FD9\u4E48\u591A\u6761\u518D\u53C2\u4E0E\u878D\u5408\uFF1B\u592A\u5927\u53EA\u4F1A\u5F15\u5165\u566A\u58F0\u3002",
    field_minScore: "\u5411\u91CF\u6700\u4F4E\u4F59\u5F26",
    field_minScore_hint: "\u4F4E\u4E8E\u8FD9\u4E2A\u76F8\u4F3C\u5EA6\u7684\u5019\u9009\u76F4\u63A5\u4E22\u5F03\uFF08-1 \u8868\u793A\u4E0D\u8FC7\u6EE4\uFF09\u3002",
    field_maxRestarts: "\u5D29\u6E83\u91CD\u542F\u4E0A\u9650",
    field_maxRestarts_hint: "\u8FDE\u7EED\u5D29\u6E83\u8D85\u8FC7\u8FD9\u4E2A\u6B21\u6570\u540E\u505C\u5728\u964D\u7EA7\u72B6\u6001\uFF0C\u4E0D\u518D\u81EA\u52A8\u91CD\u8BD5\uFF08\u5FC5\u987B\u663E\u5F0F\u91CD\u542F\uFF09\u3002",
    default_prefix: "\u9ED8\u8BA4"
  };
  var en = {
    nav: "Vector recall",
    title: "Vector recall (tlembed)",
    subtitle: "Adds a semantic channel to tlmemory recall. FTS stays canonical; vectors only recover memories that survive paraphrasing. If the sidecar is unavailable, recall degrades to plain FTS without erroring.",
    mode: "Channel mode",
    mode_hybrid: "Hybrid (FTS + vector)",
    mode_vec: "Vector only",
    mode_fts: "FTS only",
    mode_off: "Off",
    mode_note_hybrid: "Recommended: both channels feed an RRF merge, then the existing reinforce/pinned/project weights decide order.",
    mode_note_vec: "Picks from vector hits only; short queries work, but exact-literal strength is lost.",
    mode_note_fts: "Exactly the pre-plugin behaviour (the sidecar is still spawned).",
    mode_note_off: "No sidecar, no provider: tlmemory behaves exactly as before.",
    loading: "Loading settings\u2026",
    load_failed: "Failed to load settings: {reason}",
    namespace_missing: "Settings namespace {ns} not found; the host may not have loaded tlembed.",
    readonly: "The config document is read-only; the panel cannot change it.",
    save: "Save",
    saving: "Saving\u2026",
    reset: "Restore defaults",
    reindex: "Rebuild vector index",
    reindexing: "Rebuild requested\u2026",
    reindex_sent: "Request recorded; the host reloads the plugin and runs it once (see logs or tlembed_status).",
    saved: "Saved. Mode and path changes reload this plugin.",
    conflict: "Settings changed elsewhere; reloaded, please save again.",
    invalid: '"{field}" is not a valid number; nothing was saved.',
    unchanged: "Nothing changed.",
    status_title: "Runtime",
    status_hint: "This page edits config. For whether the sidecar is actually running, use the tlembed_status tool (restart=true to restart).",
    field_enabled: "Enable plugin",
    field_enabled_hint: "Off means no provider and no sidecar.",
    field_autoStart: "Start sidecar with the host",
    field_modelDir: "Model directory",
    field_modelDir_hint: "Empty uses C:\\Models\\bge-small-zh-v1.5 (needs model.onnx and tokenizer.json).",
    field_pythonPath: "Python interpreter",
    field_pythonPath_hint: "Empty uses python from PATH; onnxruntime and tokenizers must be installed.",
    field_idleTimeoutSec: "Idle exit seconds",
    field_idleTimeoutSec_hint: "The sidecar exits after this much idle time and is respawned on demand.",
    field_threads: "ONNX threads",
    field_threads_hint: "Lower saves CPU, higher is faster per call. Default 2.",
    field_topK: "Vector candidates",
    field_topK_hint: "How many vector hits join the merge; bigger only adds noise.",
    field_minScore: "Min cosine",
    field_minScore_hint: "Candidates below this similarity are dropped (-1 disables the filter).",
    field_maxRestarts: "Crash restart limit",
    field_maxRestarts_hint: "After this many consecutive crashes the sidecar stays degraded until restarted explicitly.",
    default_prefix: "default"
  };
  var DICTIONARIES = { zh, en };
  function format(template, vars) {
    return template.replace(/\{(\w+)\}/g, (match, key) => vars[key] ?? match);
  }

  // src/client/SettingsPage.tsx
  var import_react = __toESM(__require("react"), 1);
  var DESCRIBE_TIMEOUT_MS = 1e4;
  function withTimeout(work, ms, message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      work.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      );
    });
  }
  var COLORS = {
    info: "rgba(128,128,128,0.9)",
    ok: "rgb(56,160,96)",
    error: "rgb(200,72,72)"
  };
  var box = {
    display: "flex",
    flexDirection: "column",
    gap: 12,
    padding: "4px 0 8px",
    font: "inherit",
    color: "inherit"
  };
  var group = {
    display: "flex",
    flexDirection: "column",
    gap: 8,
    padding: "10px 12px",
    border: "1px solid rgba(128,128,128,0.28)",
    borderRadius: 8
  };
  var row = {
    display: "grid",
    gridTemplateColumns: "minmax(120px, 180px) minmax(0, 1fr)",
    gap: 10,
    alignItems: "start"
  };
  var labelStyle = { fontSize: 13, opacity: 0.9, paddingTop: 6 };
  var hintStyle = { fontSize: 11.5, opacity: 0.62, marginTop: 4, lineHeight: 1.45 };
  var inputStyle = {
    width: "100%",
    boxSizing: "border-box",
    padding: "6px 8px",
    font: "inherit",
    fontSize: 13,
    color: "inherit",
    background: "rgba(128,128,128,0.10)",
    border: "1px solid rgba(128,128,128,0.32)",
    borderRadius: 6
  };
  function buttonStyle(active, disabled) {
    return {
      padding: "5px 10px",
      font: "inherit",
      fontSize: 12.5,
      color: "inherit",
      cursor: disabled ? "not-allowed" : "pointer",
      opacity: disabled ? 0.5 : 1,
      background: active ? "rgba(80,150,255,0.18)" : "rgba(128,128,128,0.12)",
      border: `1px solid ${active ? "rgba(80,150,255,0.65)" : "rgba(128,128,128,0.32)"}`,
      borderRadius: 6
    };
  }
  function TlembedSettingsSection(props) {
    const { settings, t } = props;
    const [describeView, setDescribeView] = (0, import_react.useState)(void 0);
    const [namespace, setNamespace] = (0, import_react.useState)(void 0);
    const [revision, setRevision] = (0, import_react.useState)(void 0);
    const [fields, setFields] = (0, import_react.useState)([]);
    const [draft, setDraft] = (0, import_react.useState)({});
    const [busy, setBusy] = (0, import_react.useState)(false);
    const [notice, setNotice] = (0, import_react.useState)(void 0);
    const [fatal, setFatal] = (0, import_react.useState)(void 0);
    const applyDescribe = (0, import_react.useCallback)((next) => {
      setDescribeView(next);
      const picked = pickNamespace(next);
      if (picked === void 0) {
        setFields([]);
        setDraft({});
        setNamespace(void 0);
        setRevision(void 0);
        return;
      }
      const nextFields = fieldsFromView(picked);
      setNamespace(typeof picked.ns === "string" ? picked.ns : SETTINGS_NS);
      setRevision(typeof picked.revision === "number" ? picked.revision : void 0);
      setFields(nextFields);
      setDraft(draftOf(nextFields));
    }, []);
    const load = (0, import_react.useCallback)(async () => {
      if (settings === void 0) {
        setFatal("no-remote");
        return;
      }
      try {
        const described = await withTimeout(
          Promise.resolve(settings.describe()),
          DESCRIBE_TIMEOUT_MS,
          `\u8BBE\u7F6E\u901A\u9053 ${DESCRIBE_TIMEOUT_MS / 1e3}s \u5185\u65E0\u54CD\u5E94\uFF1A\u5BBF\u4E3B RPC \u672A\u6062\u590D\uFF08\u91CD\u542F DSH\uFF0C\u6216\u5728\u6D4F\u89C8\u5668\u91CC\u6253\u5F00 GUI \u518D\u8BD5\uFF09`
        );
        const result = unwrap(described);
        if (!result.ok) {
          setFatal(result.message);
          return;
        }
        setFatal(void 0);
        applyDescribe(result.value);
      } catch (error) {
        setFatal(error instanceof Error ? error.message : String(error));
      }
    }, [applyDescribe, settings]);
    (0, import_react.useEffect)(() => {
      void load();
    }, [load]);
    const mutable = (0, import_react.useMemo)(() => {
      if (describeView !== void 0 && describeView.writable === false) return false;
      return namespace !== void 0;
    }, [describeView, namespace]);
    const dirty = isDirty(fields, draft);
    const mode = String(draft["mode"] ?? "hybrid");
    const setValue = (0, import_react.useCallback)((key, value) => {
      setDraft((previous) => ({ ...previous, [key]: value }));
    }, []);
    const save = (0, import_react.useCallback)(async () => {
      if (settings === void 0 || namespace === void 0) return;
      const plan = buildSavePlan(fields, draft);
      if (plan.invalid !== void 0) {
        setNotice({ kind: "error", text: format(t("invalid"), { field: t(`field_${plan.invalid}`) }) });
        return;
      }
      const ops = [];
      for (const key of plan.unset) ops.push({ op: "unset", path: [key] });
      for (const [key, value] of Object.entries(plan.patch)) ops.push({ op: "set", path: [key], value });
      if (ops.length === 0) {
        setNotice({ kind: "info", text: t("unchanged") });
        return;
      }
      setBusy(true);
      try {
        const result = unwrap(await settings.mutate(namespace, ops, revision));
        if (!result.ok) {
          setNotice({ kind: "error", text: isConflict(result.message) ? t("conflict") : result.message });
          await load();
          return;
        }
        if (result.value !== void 0) applyDescribe(result.value);
        else await load();
        setNotice({ kind: "ok", text: t("saved") });
      } catch (error) {
        setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) });
      } finally {
        setBusy(false);
      }
    }, [applyDescribe, draft, fields, load, namespace, revision, settings, t]);
    const reindex = (0, import_react.useCallback)(async () => {
      if (settings === void 0 || namespace === void 0) return;
      setBusy(true);
      try {
        const result = unwrap(await settings.mutate(namespace, [reindexOp()], revision));
        if (!result.ok) {
          setNotice({ kind: "error", text: isConflict(result.message) ? t("conflict") : result.message });
          await load();
          return;
        }
        if (result.value !== void 0) applyDescribe(result.value);
        else await load();
        setNotice({ kind: "info", text: t("reindex_sent") });
      } catch (error) {
        setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) });
      } finally {
        setBusy(false);
      }
    }, [applyDescribe, load, namespace, revision, settings, t]);
    const restoreDefaults = (0, import_react.useCallback)(() => {
      let next = { ...draft };
      for (const field of fields) next = resetField(field, next);
      setDraft(next);
    }, [draft, fields]);
    if (fatal !== void 0) {
      const text = fatal === "no-remote" ? t("namespace_missing").replace("{ns}", SETTINGS_NS) : format(t("load_failed"), { reason: fatal });
      return /* @__PURE__ */ import_react.default.createElement("div", { style: box }, /* @__PURE__ */ import_react.default.createElement("h3", { style: { margin: 0, fontSize: 15 } }, t("title")), /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, color: COLORS.error } }, text));
    }
    if (fields.length === 0) {
      return /* @__PURE__ */ import_react.default.createElement("div", { style: box }, /* @__PURE__ */ import_react.default.createElement("h3", { style: { margin: 0, fontSize: 15 } }, t("title")), /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, margin: 0 } }, settings === void 0 ? t("namespace_missing").replace("{ns}", SETTINGS_NS) : t("loading")));
    }
    const modeNoteKey = `mode_note_${CHANNEL_MODES.includes(mode) ? mode : "hybrid"}`;
    return /* @__PURE__ */ import_react.default.createElement("div", { style: box }, /* @__PURE__ */ import_react.default.createElement("div", null, /* @__PURE__ */ import_react.default.createElement("h3", { style: { margin: 0, fontSize: 15 } }, t("title")), /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, marginTop: 6 } }, t("subtitle"))), notice !== void 0 ? /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, margin: 0, color: COLORS[notice.kind] } }, notice.text) : null, describeView?.writable === false ? /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, margin: 0, color: COLORS.error } }, t("readonly")) : null, /* @__PURE__ */ import_react.default.createElement("div", { style: group }, /* @__PURE__ */ import_react.default.createElement("div", { style: labelStyle }, t("mode")), /* @__PURE__ */ import_react.default.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: 8 } }, CHANNEL_MODES.map((value) => /* @__PURE__ */ import_react.default.createElement(
      "button",
      {
        key: value,
        type: "button",
        style: buttonStyle(mode === value, !mutable || busy),
        disabled: !mutable || busy,
        onClick: () => setValue("mode", value)
      },
      t(`mode_${value}`)
    ))), /* @__PURE__ */ import_react.default.createElement("div", { style: hintStyle }, t(modeNoteKey))), /* @__PURE__ */ import_react.default.createElement("div", { style: group }, fields.filter((field) => field.key !== "mode").map((field) => /* @__PURE__ */ import_react.default.createElement("div", { key: field.key, style: row }, /* @__PURE__ */ import_react.default.createElement("label", { style: labelStyle, htmlFor: `tlembed-${field.key}` }, t(`field_${field.key}`)), /* @__PURE__ */ import_react.default.createElement("div", null, field.type === "boolean" ? /* @__PURE__ */ import_react.default.createElement(
      "input",
      {
        id: `tlembed-${field.key}`,
        type: "checkbox",
        checked: draft[field.key] === true,
        disabled: !mutable || busy,
        onChange: (event) => setValue(field.key, event.target.checked)
      }
    ) : /* @__PURE__ */ import_react.default.createElement(
      "input",
      {
        id: `tlembed-${field.key}`,
        style: inputStyle,
        type: field.type === "number" ? "text" : "text",
        inputMode: field.type === "number" ? "decimal" : void 0,
        value: String(draft[field.key] ?? ""),
        placeholder: field.defaultText ?? "",
        disabled: !mutable || busy,
        onChange: (event) => setValue(field.key, event.target.value)
      }
    ), t(`field_${field.key}_hint`) !== `field_${field.key}_hint` ? /* @__PURE__ */ import_react.default.createElement("div", { style: hintStyle }, t(`field_${field.key}_hint`)) : null)))), /* @__PURE__ */ import_react.default.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" } }, /* @__PURE__ */ import_react.default.createElement("button", { type: "button", style: buttonStyle(false, !mutable || busy || !dirty), disabled: !mutable || busy || !dirty, onClick: () => void save() }, busy ? t("saving") : t("save")), /* @__PURE__ */ import_react.default.createElement("button", { type: "button", style: buttonStyle(false, !mutable || busy), disabled: !mutable || busy, onClick: restoreDefaults }, t("reset")), /* @__PURE__ */ import_react.default.createElement("button", { type: "button", style: buttonStyle(false, !mutable || busy), disabled: !mutable || busy, onClick: () => void reindex() }, busy ? t("reindexing") : t("reindex"))), /* @__PURE__ */ import_react.default.createElement("div", { style: group }, /* @__PURE__ */ import_react.default.createElement("div", { style: labelStyle }, t("status_title")), /* @__PURE__ */ import_react.default.createElement("div", { style: hintStyle }, t("status_hint"))));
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
  var inject = ["slots", "locale", "remote", "remote.settings"];
  function warn(ctx, message) {
    try {
      const logger = ctx.get("logger");
      logger?.warn?.(`[tlembed] ${message}`);
    } catch {
    }
  }
  function apply(ctx) {
    const disposers = [];
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      for (const entry of disposers.splice(0)) {
        try {
          entry();
        } catch {
        }
      }
    };
    let t = (key) => key;
    try {
      if (ctx.locale !== void 0) {
        disposers.push(ctx.locale.register(SETTINGS_LOCALE_NS, DICTIONARIES));
        t = ctx.locale.bind(SETTINGS_LOCALE_NS);
      }
    } catch (error) {
      warn(ctx, `locale \u6CE8\u518C\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
    let remoteSettings;
    try {
      remoteSettings = ctx.remote?.settings;
    } catch (error) {
      warn(ctx, `remote.settings \u4E0D\u53EF\u7528\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
    if (remoteSettings === void 0) warn(ctx, "remote.settings \u7F3A\u5931\uFF0C\u9762\u677F\u5C06\u663E\u793A\u300C\u547D\u540D\u7A7A\u95F4\u672A\u627E\u5230\u300D");
    try {
      if (ctx.slots === void 0) {
        warn(ctx, "slots \u670D\u52A1\u7F3A\u5931\uFF0C\u8BBE\u7F6E\u5206\u533A\u4E0D\u4F1A\u6CE8\u518C");
      } else {
        const slots = ctx.slots;
        const ownComponent = (raw) => {
          const props = raw ?? {};
          const settings = props["settings"];
          const translate = props["t"];
          return /* @__PURE__ */ import_react2.default.createElement(TlembedSettingsSection, { settings: settings ?? remoteSettings, t: translate ?? t });
        };
        disposers.push(
          tlSettingsTabs.publish({
            id: SETTINGS_SECTION_ID,
            order: SETTINGS_SECTION_ORDER,
            label: () => t("nav"),
            render: ownComponent,
            mountOwnSection: () => slots.inject(
              "settings.section",
              () => slots.register(
                {
                  name: "settings.section",
                  id: SETTINGS_SECTION_ID,
                  order: SETTINGS_SECTION_ORDER,
                  label: () => t("nav"),
                  locale: SETTINGS_LOCALE_NS,
                  inject: () => ({ settings: remoteSettings, t })
                },
                ownComponent
              )
            )
          })
        );
      }
    } catch (error) {
      warn(ctx, `settings.section \u6CE8\u518C\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      ctx.effect(() => dispose, `tlembed: settings section (${SETTINGS_NS})`);
    } catch (error) {
      warn(ctx, `effect \u6258\u7BA1\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
    return dispose;
  }
  return __toCommonJS(entry_exports);
})();

    return __tlembed_client_exports;
  }
});
