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
  var FIELD_ORDER = [
    { key: "enabled", type: "boolean" },
    { key: "port", type: "number" },
    { key: "modelDir", type: "string" },
    { key: "pythonPath", type: "string" },
    { key: "sidecarScript", type: "string" },
    { key: "idleTimeoutSec", type: "number" },
    { key: "threads", type: "number" },
    { key: "maxRestarts", type: "number" },
    { key: "autoStart", type: "boolean" }
  ];
  var NUMERIC_RANGES = {
    port: { min: 1, max: 65535, integer: true },
    idleTimeoutSec: { min: 30, max: 86400, integer: true },
    threads: { min: 1, max: 8, integer: true },
    maxRestarts: { min: 0, max: 10, integer: true }
  };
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
      if (field.type === "string") {
        if (text === "") unset.push(field.key);
        else patch[field.key] = text;
        continue;
      }
      const parsed = Number(text);
      if (text === "" || !Number.isFinite(parsed)) return { patch: {}, unset: [], invalid: field.key };
      const range = NUMERIC_RANGES[field.key];
      if (range !== void 0) {
        if (range.integer && !Number.isInteger(parsed)) return { patch: {}, unset: [], invalid: field.key };
        if (parsed < range.min || parsed > range.max) return { patch: {}, unset: [], invalid: field.key };
      }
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

  // src/client/i18n.ts
  var zh = {
    nav: "\u672C\u5730\u5D4C\u5165\u540E\u7AEF",
    title: "\u672C\u5730\u5D4C\u5165\u540E\u7AEF\uFF08tlembed\uFF09",
    subtitle: "\u628A bge \u4E2D\u6587\u5D4C\u5165\u6A21\u578B\u4EE5 OpenAI \u517C\u5BB9\u63A5\u53E3\u66B4\u9732\u5728\u672C\u673A\u56DE\u73AF\u5730\u5740\u4E0A\uFF1APOST /v1/embeddings\u3002\u8C03\u7528\u65B9 dsh-prime-memory \u7528\u5B83\u751F\u6210\u8BB0\u5FC6\u5411\u91CF\uFF0C\u7D22\u5F15\u4E0E\u91CD\u5D4C\u7531\u8C03\u7528\u65B9\u81EA\u5DF1\u7BA1\u7406\u3002",
    loading: "\u6B63\u5728\u8BFB\u53D6\u8BBE\u7F6E\u2026",
    load_failed: "\u8BFB\u53D6\u8BBE\u7F6E\u5931\u8D25\uFF1A{reason}",
    namespace_missing: "\u6CA1\u6709\u627E\u5230\u672C\u63D2\u4EF6\u7684\u8BBE\u7F6E\u547D\u540D\u7A7A\u95F4\uFF08{ns}\uFF09\uFF0C\u5BBF\u4E3B\u53EF\u80FD\u6CA1\u6709\u52A0\u8F7D tlembed\u3002",
    readonly: "\u5F53\u524D\u914D\u7F6E\u6587\u6863\u662F\u53EA\u8BFB\u7684\uFF0C\u9762\u677F\u6539\u4E0D\u4E86\u3002",
    save: "\u4FDD\u5B58",
    saving: "\u4FDD\u5B58\u4E2D\u2026",
    reset: "\u6062\u590D\u9ED8\u8BA4\u503C",
    saved: "\u5DF2\u4FDD\u5B58\u3002\u7AEF\u53E3\u3001\u6A21\u578B\u6216\u8DEF\u5F84\u7C7B\u6539\u52A8\u4F1A\u5728\u5BBF\u4E3B\u91CD\u65B0\u52A0\u8F7D\u672C\u63D2\u4EF6\u540E\u751F\u6548\u3002",
    conflict: "\u8BBE\u7F6E\u5DF2\u88AB\u522B\u5904\u4FEE\u6539\uFF0C\u5DF2\u91CD\u65B0\u8BFB\u53D6\uFF0C\u8BF7\u518D\u4FDD\u5B58\u4E00\u6B21\u3002",
    invalid: "\u300C{field}\u300D\u4E0D\u662F\u6709\u6548\u6570\u5B57\u6216\u8D85\u51FA\u5141\u8BB8\u8303\u56F4\uFF0C\u672A\u4FDD\u5B58\u3002",
    unchanged: "\u6CA1\u6709\u6539\u52A8\u3002",
    status_title: "\u8FD0\u884C\u72B6\u6001",
    status_hint: "\u8FD9\u4E00\u9875\u53EA\u6539\u914D\u7F6E\uFF1B\u7AEF\u53E3\u662F\u5426\u771F\u7684\u5728\u76D1\u542C\u3001\u4FA7\u8F66\u662F\u5426\u5C31\u7EEA\u3001\u6A21\u578B\u4E0E\u7EF4\u5EA6\u662F\u591A\u5C11\uFF0C\u7528 tlembed_status \u5DE5\u5177\u67E5\u8BE2\uFF08restart=true \u91CD\u542F\u4FA7\u8F66\u5E76\u91CD\u8BD5\u76D1\u542C\uFF0Cprobe=true \u8D70\u4E00\u6B21\u771F\u5B9E HTTP \u5D4C\u5165\u81EA\u68C0\uFF09\u3002",
    status_prime_hint: "\u8C03\u7528\u65B9 dsh-prime-memory \u7684 embedding \u914D\u7F6E\uFF1AbaseUrl=http://127.0.0.1:<\u7AEF\u53E3>/v1\uFF08\u9ED8\u8BA4\u7AEF\u53E3 17890\uFF09\uFF0Cmodel \u7528 bge \u6A21\u578B\u8EAB\u4EFD\uFF08\u9ED8\u8BA4 bge-small-zh-v1.5\uFF09\uFF0Cdimensions \u4E0E\u6A21\u578B\u8F93\u51FA\u7EF4\u5EA6\u4E00\u81F4\uFF08\u9ED8\u8BA4 512\uFF09\uFF0C\u65E0\u9700 apiKey\u3002\u8FD9\u4E9B\u662F\u8C03\u7528\u65B9\u7684\u914D\u7F6E\u952E\uFF0C\u4E0D\u5728\u672C\u9875\u4FEE\u6539\u3002",
    field_enabled: "\u542F\u7528\u63D2\u4EF6",
    field_enabled_hint: "\u5173\u6389\u540E\u4E0D\u76D1\u542C\u672C\u5730\u5D4C\u5165\u7AEF\u53E3\uFF0C\u4E5F\u4E0D\u542F\u52A8\u4FA7\u8F66\u3002",
    field_port: "\u76D1\u542C\u7AEF\u53E3",
    field_port_hint: "\u53EA\u7ED1\u5B9A 127.0.0.1\u3002\u9ED8\u8BA4 17890\uFF0C\u8303\u56F4 1\u201365535\uFF1B\u7AEF\u53E3\u88AB\u5360\u7528\u65F6\u72B6\u6001\u4F1A\u663E\u793A\u76D1\u542C\u5931\u8D25\u539F\u56E0\uFF0C\u5BBF\u4E3B\u4E0D\u4F1A\u5D29\u6E83\u3002",
    field_autoStart: "\u968F\u5BBF\u4E3B\u9884\u70ED\u4FA7\u8F66",
    field_autoStart_hint: "\u6253\u5F00\u65F6\u5BBF\u4E3B\u542F\u52A8\u540E\u5C31\u5728\u540E\u53F0\u52A0\u8F7D\u6A21\u578B\uFF1B\u5173\u95ED\u5219\u5EF6\u8FDF\u5230\u7B2C\u4E00\u4E2A\u5D4C\u5165\u8BF7\u6C42\u5230\u8FBE\u65F6\u518D\u62C9\u8D77\u3002",
    field_modelDir: "\u6A21\u578B\u76EE\u5F55",
    field_modelDir_hint: "\u7559\u7A7A\u4F7F\u7528\u9ED8\u8BA4\u7684 bge-small-zh-v1.5 \u6A21\u578B\u76EE\u5F55\uFF1B\u76EE\u5F55\u91CC\u9700\u8981\u6709 model.onnx\u3001tokenizer.json \u4E0E manifest.json\u3002",
    field_pythonPath: "Python \u89E3\u91CA\u5668",
    field_pythonPath_hint: "\u7559\u7A7A\u4F7F\u7528 PATH \u91CC\u7684 python\uFF1B\u9700\u8981\u5DF2\u5B89\u88C5 onnxruntime\u3001numpy \u4E0E tokenizers\u3002",
    field_sidecarScript: "\u4FA7\u8F66\u811A\u672C\u8DEF\u5F84",
    field_sidecarScript_hint: "\u7559\u7A7A\u4F7F\u7528\u63D2\u4EF6\u5305\u5185\u7684 sidecar/server.py\uFF1B\u4E00\u822C\u4E0D\u9700\u8981\u4FEE\u6539\u3002",
    field_idleTimeoutSec: "\u7A7A\u95F2\u9000\u51FA\u79D2\u6570",
    field_idleTimeoutSec_hint: "\u4FA7\u8F66\u95F2\u7F6E\u8FD9\u4E48\u4E45\u540E\u81EA\u5DF1\u9000\u51FA\uFF0C\u628A\u5185\u5B58\u8FD8\u56DE\u53BB\uFF1B\u4E0B\u4E00\u4E2A\u5D4C\u5165\u8BF7\u6C42\u5230\u8FBE\u65F6\u6309\u9700\u62C9\u8D77\u3002\u8303\u56F4 30\u201386400\uFF0C\u9ED8\u8BA4 600\u3002",
    field_threads: "ONNX \u7EBF\u7A0B\u6570",
    field_threads_hint: "\u8D8A\u5C0F\u8D8A\u7701 CPU\uFF0C\u8D8A\u5927\u5355\u6761\u8D8A\u5FEB\u3002\u8303\u56F4 1\u20138\uFF0C\u9ED8\u8BA4 2\u3002",
    field_maxRestarts: "\u5D29\u6E83\u91CD\u542F\u4E0A\u9650",
    field_maxRestarts_hint: "\u8FDE\u7EED\u5D29\u6E83\u8D85\u8FC7\u8FD9\u4E2A\u6B21\u6570\u540E\u505C\u5728\u5931\u8D25\u72B6\u6001\uFF0C\u4E0D\u518D\u81EA\u52A8\u91CD\u8BD5\uFF08\u53EF\u7528 tlembed_status restart=true \u663E\u5F0F\u91CD\u542F\uFF09\u3002\u8303\u56F4 0\u201310\uFF0C\u9ED8\u8BA4 2\u3002",
    default_prefix: "\u9ED8\u8BA4"
  };
  var en = {
    nav: "Local embedding backend",
    title: "Local embedding backend (tlembed)",
    subtitle: "Serves a Chinese bge embedding model over an OpenAI-compatible endpoint on the loopback interface: POST /v1/embeddings. dsh-prime-memory calls it to embed memories and owns its own index and re-embedding.",
    loading: "Loading settings\u2026",
    load_failed: "Failed to load settings: {reason}",
    namespace_missing: "Settings namespace {ns} not found; the host may not have loaded tlembed.",
    readonly: "The config document is read-only; the panel cannot change it.",
    save: "Save",
    saving: "Saving\u2026",
    reset: "Restore defaults",
    saved: "Saved. Port, model or path changes take effect when the host reloads this plugin.",
    conflict: "Settings changed elsewhere; reloaded, please save again.",
    invalid: '"{field}" is not a valid number or is out of range; nothing was saved.',
    unchanged: "Nothing changed.",
    status_title: "Runtime",
    status_hint: "This page only edits config. Whether the port is actually listening, whether the sidecar is ready and which model and dimensions are served are reported by the tlembed_status tool (restart=true restarts the sidecar and retries the listener; probe=true runs one real HTTP embedding self-check).",
    status_prime_hint: "dsh-prime-memory embedding config: baseUrl=http://127.0.0.1:<port>/v1 (default port 17890), model uses the bge model identity (default bge-small-zh-v1.5), dimensions matches the model output size (default 512), no apiKey needed. Those keys belong to the caller and are not edited here.",
    field_enabled: "Enable plugin",
    field_enabled_hint: "Off means no local embedding port is opened and no sidecar is started.",
    field_port: "Listen port",
    field_port_hint: "Binds 127.0.0.1 only. Default 17890, range 1\u201365535. A busy port is reported in status as a listen failure; the host keeps running.",
    field_autoStart: "Warm up sidecar with the host",
    field_autoStart_hint: "On loads the model in the background after startup; off defers loading until the first embedding request.",
    field_modelDir: "Model directory",
    field_modelDir_hint: "Empty uses the default bge-small-zh-v1.5 model directory; it needs model.onnx, tokenizer.json and manifest.json.",
    field_pythonPath: "Python interpreter",
    field_pythonPath_hint: "Empty uses python from PATH; onnxruntime, numpy and tokenizers must be installed.",
    field_sidecarScript: "Sidecar script path",
    field_sidecarScript_hint: "Empty uses sidecar/server.py inside this package; normally no change is needed.",
    field_idleTimeoutSec: "Idle exit seconds",
    field_idleTimeoutSec_hint: "The sidecar exits after this much idle time to release memory and is respawned by the next embedding request. Range 30\u201386400, default 600.",
    field_threads: "ONNX threads",
    field_threads_hint: "Lower saves CPU, higher is faster per call. Range 1\u20138, default 2.",
    field_maxRestarts: "Crash restart limit",
    field_maxRestarts_hint: "After this many consecutive crashes the sidecar stays failed and stops retrying (use tlembed_status restart=true to restart explicitly). Range 0\u201310, default 2.",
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
  function buttonStyle(disabled) {
    return {
      padding: "5px 10px",
      font: "inherit",
      fontSize: 12.5,
      color: "inherit",
      cursor: disabled ? "not-allowed" : "pointer",
      opacity: disabled ? 0.5 : 1,
      background: "rgba(128,128,128,0.12)",
      border: "1px solid rgba(128,128,128,0.32)",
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
    return /* @__PURE__ */ import_react.default.createElement("div", { style: box }, /* @__PURE__ */ import_react.default.createElement("div", null, /* @__PURE__ */ import_react.default.createElement("h3", { style: { margin: 0, fontSize: 15 } }, t("title")), /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, marginTop: 6 } }, t("subtitle"))), notice !== void 0 ? /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, margin: 0, color: COLORS[notice.kind] } }, notice.text) : null, describeView?.writable === false ? /* @__PURE__ */ import_react.default.createElement("p", { style: { ...hintStyle, margin: 0, color: COLORS.error } }, t("readonly")) : null, /* @__PURE__ */ import_react.default.createElement("div", { style: group }, fields.map((field) => /* @__PURE__ */ import_react.default.createElement("div", { key: field.key, style: row }, /* @__PURE__ */ import_react.default.createElement("label", { style: labelStyle, htmlFor: `tlembed-${field.key}` }, t(`field_${field.key}`)), /* @__PURE__ */ import_react.default.createElement("div", null, field.type === "boolean" ? /* @__PURE__ */ import_react.default.createElement(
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
        type: "text",
        inputMode: field.type === "number" ? "decimal" : void 0,
        value: String(draft[field.key] ?? ""),
        placeholder: field.defaultText ?? "",
        disabled: !mutable || busy,
        onChange: (event) => setValue(field.key, event.target.value)
      }
    ), t(`field_${field.key}_hint`) !== `field_${field.key}_hint` ? /* @__PURE__ */ import_react.default.createElement("div", { style: hintStyle }, t(`field_${field.key}_hint`)) : null)))), /* @__PURE__ */ import_react.default.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" } }, /* @__PURE__ */ import_react.default.createElement("button", { type: "button", style: buttonStyle(!mutable || busy || !dirty), disabled: !mutable || busy || !dirty, onClick: () => void save() }, busy ? t("saving") : t("save")), /* @__PURE__ */ import_react.default.createElement("button", { type: "button", style: buttonStyle(!mutable || busy), disabled: !mutable || busy, onClick: restoreDefaults }, t("reset"))), /* @__PURE__ */ import_react.default.createElement("div", { style: group }, /* @__PURE__ */ import_react.default.createElement("div", { style: labelStyle }, t("status_title")), /* @__PURE__ */ import_react.default.createElement("div", { style: hintStyle }, t("status_prime_hint")), /* @__PURE__ */ import_react.default.createElement("div", { style: hintStyle }, t("status_hint"))));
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
