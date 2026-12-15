// packages/tlmemory/src/tools.ts
//
// 工具注册与**返回契约收敛层**。
//
// 事故复盘（content.some is not a function，会话不可恢复崩溃）：
// DSH 宿主的工具流水线（@deepseek-ai/dsh-tools 的 createSuccessResult）按固定次序消费工具：
//   1. snapshotToolValue(name, candidate)      —— 快照 execute 的返回值；
//   2. validateJsonSchemaValue(output.schema)  —— 按本文件声明的 output.schema 校验；
//   3. tool.output.render(exec.arguments, value) —— **双参**调用，产出 content；
//   4. 宿主随后对 content 执行 `.some(block => ...)`。
// 旧实现把 render 写成 `(result) => result?.message ?? JSON.stringify(result)`：第一个形参
// 实际接到的是 exec.arguments（不是工具结果），`args.message` 恒为 undefined，于是恒定走
// JSON.stringify 分支返回**裸字符串**；宿主把它当 ContentBlock[] 使用，在 `.some(...)` 处抛出
// `TypeError: content.some is not a function`，工具调用链整体崩溃且无法恢复。
//
// 本文件的契约（三层同时钉死，见 tests/tools-contract.spec.ts）：
//   A. execute 返回值恒为 MCP/DSH 规范信封 `{ content: [{ type: 'text', text }] }`；
//   B. 该信封恒满足 output.schema（宿主第 2 步校验）；
//   C. output.render(args, value) 恒返回合法文本块数组，且对畸形输入（字符串 / 裸对象 /
//      裸值 / null）与旧宿主的单位调用形态都做兜底归一 —— 任何情况下都不再吐出非数组。
import type { Context } from "cordis";
import { sanitizeSegment } from "./db.js";
import type { MemoryDB } from "./db.js";
import type { ConsolidateReport } from './consolidator.js'
import { expandQueryCandidates } from "./query-expand.js";
import { isPartition } from "./partition.js";
import { rebuildVectorIndex, vectorIndexStats } from "./reindex.js";
import type { MemoryNode, SearchResult } from "./types.js";
import { getProvider, getReadyProvider, notifyVectorIndexRebuilt } from "./vector-provider.js";

/** MCP 规范文本内容块（与 dsh-llm 的 TextBlock 逐字段一致） */
export interface ToolTextBlock {
  type: "text";
  text: string;
}

/** MCP/DSH 规范工具返回信封：content 恒为数组 */
export interface ToolResultEnvelope {
  content: ToolTextBlock[];
}

/**
 * 单个文本块的字符上限。工具返回值要经宿主 JSON 快照 + 落盘，超长正文既无助于模型
 * 理解又会拖慢工具调用环，这里做一次确定性截断（截断标记本身也计入上限之外）。
 */
const MAX_TOOL_TEXT_CHARS = 60_000;

/** 截断超长文本，保证 text 字段恒为可安全落盘的字符串 */
function clampText(text: string): string {
  return text.length > MAX_TOOL_TEXT_CHARS
    ? `${text.slice(0, MAX_TOOL_TEXT_CHARS)}\n…（内容过长，已截断）`
    : text;
}

/** JSON 序列化兜底：循环引用 / BigInt / undefined 等一律退化为 String()，绝不抛错 */
function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

/** 文本块判型守卫：宿主侧只认 { type: 'text', text: string } */
function isTextBlock(value: unknown): value is ToolTextBlock {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "text" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

/**
 * 把任意 execute 产出规范化为 MCP/DSH 规范信封。
 *
 * 这是全插件唯一的工具返回出口：content 恒为「至少一个 text 块」的数组，
 * text 恒为字符串（字符串原样透传，其余类型 JSON 序列化）。
 */
export function toToolResult(result: unknown): ToolResultEnvelope {
  return {
    content: [
      {
        type: "text",
        text: typeof result === "string" ? result : safeStringify(result),
      },
    ],
  };
}

/** 从候选值中提取文本块（信封 / 块数组 / 裸字符串 / 带 message 的对象），无果返回空数组 */
function extractTextBlocks(candidate: unknown): ToolTextBlock[] {
  if (typeof candidate === "string") return [{ type: "text", text: clampText(candidate) }];
  if (Array.isArray(candidate)) {
    return candidate.filter(isTextBlock).map((block) => ({
      type: "text" as const,
      text: clampText(block.text),
    }));
  }
  if (typeof candidate === "object" && candidate !== null) {
    const record = candidate as Record<string, unknown>;
    // 规范信封优先（宿主 render 的正规输入）
    if (Array.isArray(record.content)) return extractTextBlocks(record.content);
    // 旧实现遗留形态兜底：{ message } / { text }
    if (typeof record.message === "string") return [{ type: "text", text: clampText(record.message) }];
    if (typeof record.text === "string") return [{ type: "text", text: clampText(record.text) }];
  }
  return [];
}

/**
 * 最终护栏：把任何候选值收敛为合法 ContentBlock[]（宿主 render 的返回类型契约）。
 *
 * 无论输入是信封、块数组、裸字符串、裸对象、null 还是畸形结构，返回值恒为
 * 非空数组且元素恒为 { type: 'text', text: string } —— 从根上杜绝宿主
 * `content.some is not a function`。
 */
export function toContentBlocks(candidate: unknown): ToolTextBlock[] {
  const blocks = extractTextBlocks(candidate);
  if (blocks.length > 0) return blocks;
  return [{ type: "text", text: clampText(safeStringify(candidate)) }];
}

/**
 * 兼容宿主 render 的双参契约 (args, value) 与历史单位调用 (value)：
 * value 为 undefined（旧宿主把结果塞进第一个形参）时退回 args。
 */
function pickProjectionCandidate(args: unknown, value: unknown): unknown {
  return value === undefined ? args : value;
}

/** 工具 output.schema：宿主在 render 之前会用它校验 execute 的返回值 */
const TOOL_RESULT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    content: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", description: "内容块类型，恒为 text" },
          text: { type: "string", description: "供模型读取的文本内容" },
        },
        required: ["type", "text"],
      },
      description: "MCP 规范内容块数组，至少含一个 text 块",
    },
  },
  required: ["content"],
};

/**
 * 工具 output 段：schema 钉死信封结构，render 把信封（或任何兜底形态）投影为文本块数组。
 * render 必须用剩余参数接收 —— 宿主以 (args, value) 双参调用，历史宿主以 (value) 单参调用。
 */
function toolOutput(): { schema: Record<string, unknown>; render: (...params: unknown[]) => ToolTextBlock[] } {
  return {
    schema: TOOL_RESULT_SCHEMA,
    render: (...params: unknown[]) =>
      toContentBlocks(pickProjectionCandidate(params[0], params[1])),
  };
}

/**
 * 工程作用域解析器：给定宿主会话对象（可能为 undefined）返回写入用的 tree_type。
 *
 * v0.6.6 作用域防漂移：解析实现由插件装配层（src/index.ts）提供，必须完成
 * 「会话工作区 → 白名单校验 → 降级合法工作区」的完整防线；本文件只负责把
 * 宿主 execute 上下文里的 session 线索提取出来交给它，绝不自行猜测 scope。
 */
export type ScopeResolver = (session?: unknown) => string

/**
 * 从宿主 execute 的第二参（exec 执行上下文）防御式提取 session 对象。
 * 宿主上下文结构未在官方契约中冻结，这里按常见形态做鸭子类型探测：
 * `exec.session` → `exec.context.session`，全部不命中返回 undefined。
 */
function extractExecSession(exec: unknown): unknown {
  if (!exec || typeof exec !== 'object') return undefined
  const record = exec as Record<string, unknown>
  // v0.6.9：真实宿主把会话挂在 **exec.agent.session** 下 —— 宿主源码
  // `dsh-tools/lib/index.js:1265` 有 `exec.agent?.session.append("tool/ptc-dispatch-start", …)`
  // 的直接用法。旧实现只探 exec.session / exec.context.session，全部落空 ⇒
  // 工具路径回退进程级身份，tlmemory_save 的记忆被写进宿主 cwd 的伪工程
  // （2026-09-18 实证：pnpm 约定经 tlmemory_save 落在了 repo:7af7de66d3a0/ZhuanZ）。
  const viaAgent = (record.agent as Record<string, unknown> | undefined)?.session
  if (viaAgent && typeof viaAgent === 'object') return viaAgent
  const direct = record.session
  if (direct && typeof direct === 'object') return direct
  const nested = record.context
  if (nested && typeof nested === 'object') {
    const inner = (nested as Record<string, unknown>).session
    if (inner && typeof inner === 'object') return inner
  }
  return undefined
}

/**
 * 归并执行器的最小接口：tools 只依赖这两个方法，不依赖 consolidator 的完整实现
 * （单测可以塞替身，避免为了测工具注册而拉起 LLM）。
 */
export interface MemoryConsolidatorLike {
  consolidate(options?: { dryRun?: boolean; limit?: number }): Promise<ConsolidateReport>
  revert(mergeId: number): { restored: number; removedSummary: boolean } | null
}

/**
 * 分区目录树（tlmemory_consolidate list_partitions 的渲染器）。
 *
 * 存在的理由：记忆「分散、碎片化」的根因不是存不下，而是**看不见**。
 * 模型要收敛零散记录，得先看到自己在哪个分区、哪个目录下堆了多少条。
 * 这个视图按 scope × char_id 分组，只列目录骨架与其下的叶子，并按分区截断，
 * 保证输出不会把上下文撑爆。
 */
function renderPartitionTree(db: MemoryDB): string {
  const stats = db.partitionStats()
  if (stats.length === 0) return '记忆库为空。'

  const nodes = db.getAllNodes()
  const buckets = new Map<string, MemoryNode[]>()
  for (const node of nodes) {
    const key = `${node.scope || '未分区'}\u0000${node.char_id || ''}`
    const list = buckets.get(key) ?? []
    list.push(node)
    buckets.set(key, list)
  }

  const lines: string[] = ['## 记忆分区目录树']
  for (const stat of stats) {
    const key = `${stat.scope || '未分区'}\u0000${stat.char_id || ''}`
    const bucket = buckets.get(key) ?? []
    const label = stat.char_id ? `${stat.scope}(${stat.char_id})` : stat.scope || '未分区'
    lines.push(
      '',
      `### ${label} — ${stat.total} 节点 / ${stat.leaves} 条记忆 / ${stat.pinned} 条置顶`,
    )

    const dirs = bucket.filter((n) => n.is_leaf !== 1).map((n) => `${n.path}${n.name}/`)
    const leaves = bucket.filter((n) => n.is_leaf === 1)
    const uniqueDirs = Array.from(new Set(dirs)).sort().slice(0, 12)
    for (const dir of uniqueDirs) lines.push(`- ${dir}`)

    const shown = leaves.slice(0, 24)
    for (const leaf of shown) {
      const pins = leaf.is_pinned ? ' [置顶]' : ''
      lines.push(`  · ${leaf.path}${leaf.name}${pins}`)
    }
    if (leaves.length > shown.length) {
      lines.push(`  … 另有 ${leaves.length - shown.length} 条记忆未列出`)
    }
    if (uniqueDirs.length === 12 && dirs.length > 12) {
      lines.push(`  … 另有 ${dirs.length - 12} 个目录未列出`)
    }
  }
  lines.push(
    '',
    '收敛建议：同一目录下 >3 条同主题零散记录时，用 dry_run=true 预览归并；',
    '跨目录重复主题请改写为一条结构化记忆，复用同一 path 让 upsert 自动收敛。',
  )
  return lines.join('\n')
}

export function registerMemoryTools(
  ctx: Context,
  db: MemoryDB,
  resolveCurrentScope?: ScopeResolver,
  consolidator?: MemoryConsolidatorLike,
): () => void {
  // 第三参缺省（嵌入式最小用法）：回退 global —— 绝不回退 process.cwd()，
  // 那正是「记忆误存进终端启动目录」的事故根源。
  const resolveScope: ScopeResolver = resolveCurrentScope ?? (() => 'global')
  if (!ctx.tools?.register) {
    ctx.logger?.warn?.("[tlmemory] ctx.tools 未就绪，跳过工具注册");
    return () => {};
  }

  const unregisterSave = ctx.tools.register({
    name: "tlmemory_save",
    description:
      "显式将重要用户规范、技术架构约束或踩坑避坑断言持久化至长期记忆树中",
    parameters: {
      type: "object",
      properties: {
        tree_scope: {
          type: "string",
          enum: ["global", "project"],
          description:
            "作用域：global 属于跨工程全局偏好，project 属于当前仓库专属规约",
        },
        path_segments: {
          type: "array",
          items: { type: "string" },
          description: '树形分类路径段，例如 ["工程化", "包管理"]',
        },
        rule_name: {
          type: "string",
          description: '规则简述标题，例如 "pnpm依赖构建放行"',
        },
        content: {
          type: "string",
          description:
            "原子断言文本，严格限制在40至80字符以内，禁止包含多余代码块",
        },
        keywords: {
          type: "array",
          items: { type: "string" },
          description: "检索关键词列表（可含 2 字短词，短词走 LIKE 兜底）",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description:
            "Trigram 检索标签：3~5 个 ≥3 字的标准名词或同义短语（如 橡木蛋糕卷、失熵症），缺省由 keywords 自动派生",
        },
        char_id: {
          type: "string",
          description:
            "角色 ID（scope 为 rp / lore 时必填，如 firefly）；由路径第 2 段自动推导，显式传入优先",
        },
        scope: {
          type: "string",
          enum: ["core", "work", "rp", "lore"],
          description:
            "物理分区：core 用户画像/全局前提、work 工程与运维、rp 角色扮演动态记忆、lore 角色静态设定。缺省由路径首段推导（/rp/… /lore/… /work/… /core/…）",
        },
        pinned: {
          type: "boolean",
          description:
            "置顶：RP 态每轮无条件注入的常驻记忆（角色核心羁绊 / 用户画像），慎用",
        },
      },
      required: [
        "tree_scope",
        "path_segments",
        "rule_name",
        "content",
        "keywords",
      ],
    },
    output: toolOutput(),
    async execute(
      args: {
        tree_scope: "global" | "project";
        path_segments: string[];
        rule_name: string;
        content: string;
        keywords: string[];
        tags?: string[];
        char_id?: string;
        scope?: "core" | "work" | "rp" | "lore";
        pinned?: boolean;
      },
      exec?: unknown,
    ) {
      // P2-12：净化统一复用 db.ts 的 sanitizeSegment（此前内联正则缺连字符
      // `-`，含连字符的规则名经工具链路会被剥成连写词）
      const sanitizedSegments = args.path_segments.map((s) => sanitizeSegment(s));
      const sanitizedName = sanitizeSegment(args.rule_name);
      const boundedContent = args.content.slice(0, 80);

      // 角色分区（rp / lore）必须落 global 树：它们是**跨工程**的，
      // 若按 project 落进 repo:<hash>，同一个角色在另一个仓库里就读不到自己的记忆，
      // 角色隔离会退化成「隔离成两套记忆」。
      const headSegment = String(sanitizedSegments[0] ?? "").toLowerCase();
      const roleScoped = headSegment === "rp" || headSegment === "lore";
      const targetTree = roleScoped
        ? "global"
        : args.tree_scope === "global"
          ? "global"
          : resolveScope(extractExecSession(exec));

      const node = db.upsertLeaf(
        targetTree,
        sanitizedSegments,
        sanitizedName,
        boundedContent,
        args.keywords || [sanitizedName],
        // P0 修复（行为检测取证）：显式声明 source，不再依赖缺省值。
        // 工具是**模型显式调用**的手工写入，必须落 'manual' —— 落 'auto' 会让它
        // 与 turn/end 后台提炼链路在库中无法区分，直接毁掉 source='auto' 这个
        // 「自动记录」判定标记。显式传参也让此处语义不随 db 缺省值变动而漂移。
        {
          source: 'manual',
          tags: args.tags,
          scope: args.scope,
          charId: args.char_id,
          pinned: args.pinned === true,
        },
      );

      // 契约 A：恒返回 MCP 信封，绝不返回裸对象
      return toToolResult(
        `记忆已成功入库 [${node.tree_type}]: ${node.path}${node.name}`,
      );
    },
  });

  const unregisterQuery = ctx.tools.register({
    name: "tlmemory_query",
    description:
      "通过 FTS5 Trigram 全文索引检索与当前任务紧密相关的长期记忆断言",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "查询文本或技术关键字",
        },
        scope: {
          type: "string",
          enum: ["all", "global", "project"],
          description: "查询范围，默认 all 覆盖全局与当前工程",
        },
        partitions: {
          type: "array",
          items: { type: "string", enum: ["core", "work", "rp", "lore"] },
          description:
            "物理分区过滤：rp 态建议 ['rp','lore','core']，work 态建议 ['work','core']；缺省不限分区",
        },
        char_id: {
          type: "string",
          description:
            "角色隔离：只召回该角色或共享层（char_id 为空串的 core）的记忆；rp/lore 检索应显式传入",
        },
        limit: {
          type: "number",
          description: "最大检索结果数，默认 5",
        },
      },
      required: ["query"],
    },
    output: toolOutput(),
    async execute(
      args: {
        query: string;
        scope?: "all" | "global" | "project";
        partitions?: string[];
        char_id?: string;
        limit?: number;
      },
      exec?: unknown,
    ) {
      const currentScope = resolveScope(extractExecSession(exec));
      let treeType: string | undefined;
      if (args.scope === "global") treeType = "global";
      if (args.scope === "project") treeType = currentScope;

      // 分区/角色过滤：只接受合法分区名，过滤非法值而不是整批拒绝 ——
      // 检索是只读操作，宁可退化成「不过滤」也不要因为一个错字让整次召回失败。
      const partitions = Array.isArray(args.partitions)
        ? args.partitions.map((p) => String(p).trim()).filter((p) => isPartition(p))
        : undefined;
      const charId = String(args.char_id ?? "").trim() || undefined;

      const maxCount = args.limit || 5;
      const rawQuery = String(args.query ?? "").trim();

      // P1-4 查询展开：LLM 传入的自然语言长句（最常见形态）走严格 Trigram 短语匹配
      // 几乎必然零命中，这里复用与召回引擎同一套候选展开（<3 字符时 db.search
      // 内部自动降级 LIKE 兜底），跨候选取最高分去重合并。
      const candidates = expandQueryCandidates(rawQuery);
      const merged = new Map<string, SearchResult>();
      for (const candidate of candidates) {
        for (const hit of db.search(candidate, { treeType, partitions, charId, limit: maxCount })) {
          const key = `${hit.tree_type}:${hit.path}${hit.name}`;
          const prev = merged.get(key);
          if (!prev || hit.score > prev.score) merged.set(key, hit);
        }
      }
      const results = Array.from(merged.values())
        .sort((a, b) => b.score - a.score)
        .slice(0, maxCount);

      // 契约 A：同样收敛为信封；文本沿用人类可读列表（零命中给确定性提示，
      // 不返回空串、更不返回空数组）
      const text =
        results.length === 0
          ? "未检索到相关的长期记忆。"
          : results
              .map(
                (r) =>
                  // v0.6.11：附带节点 id —— tlmemory_delete 用它精确定位目标，
                  // 否则模型只能靠名称猜，同名条目无法区分（删除工具因此要求带 id 重试）。
                  `* [${r.tree_type === "global" ? "全局偏好" : "当前工程"}] ${r.path}${r.name}: ${r.content ?? ""} (得分: ${r.score.toFixed(1)}, id: ${r.id})`,
              )
              .join("\n");

      return toToolResult(text);
    },
  });

  /**
   * 向量索引重建工具。
   *
   * 为什么是「工具」而不是「启动时自动跑」：首次全量要给 1,400+ 条断言各算一次
   * embedding（实测 ~40s），放在插件 apply 里会拖慢整个宿主启动；而模型侧本来
   * 就要在装好模型后显式做一次，与其偷偷跑不如让它可见、可重跑、可解释。
   * 之后每次只需增量（hash 未变的行直接跳过），第二次调用通常是 0 条。
   */
  const unregisterReindex = ctx.tools.register({
    name: "tlmemory_reindex",
    description:
      "重建长期记忆的向量索引（node_vec）：把可召回的记忆叶子批量嵌入并做 int8 量化入库。" +
      "默认增量（内容未变的条目跳过）；提供方不可用时如实报原因，不影响 FTS 检索",
    parameters: {
      type: "object",
      properties: {
        force: {
          type: "boolean",
          description: "忽略内容 hash，全部重算（换了模型或怀疑索引损坏时使用）",
        },
        batch_size: {
          type: "number",
          description: "每批嵌入条数，默认 64；侧车偶发超时时可调小",
        },
      },
    },
    output: toolOutput(),
    async execute(args: { force?: boolean; batch_size?: number }, _exec?: unknown) {
      const registration = getReadyProvider();
      if (!registration) {
        const status = getProvider()?.provider.status();
        const reason = status
          ? `提供方状态：${status.state}${status.detail ? `（${status.detail}）` : ""}`
          : "未注册任何向量提供方（tlembed 插件未启用或未加载）";
        // 契约 A：失败也要给信封，且必须说清「FTS 没受影响」——
        // 否则模型会以为记忆系统整体坏了，进而放弃召回。
        return toToolResult(
          `向量索引未重建：${reason}。\nFTS 检索不受影响，tlmemory_query 仍可正常工作。`,
        );
      }

      const provider = registration.provider;
      const report = await rebuildVectorIndex(db, {
        modelId: provider.modelId,
        dim: provider.dim,
        force: args.force === true,
        batchSize: Number.isFinite(args.batch_size) ? Math.max(1, Number(args.batch_size)) : undefined,
        embed: (texts) => provider.embed(texts),
      });
      // 只清了缓存，下一次召回才会用新向量；漏掉这一步会表现为「重建成功但没效果」
      notifyVectorIndexRebuilt();

      const stats = vectorIndexStats(db, provider.modelId);
      const lines = [
        `向量索引重建完成：${provider.modelId}（${provider.dim} 维，int8 量化）`,
        `可召回叶子 ${report.total} 条 → 新算 ${report.embedded} / 跳过 ${report.skipped}（内容未变）`,
        `清理孤儿行 ${report.pruned}，清理其它模型残留 ${report.droppedModels}`,
        `覆盖率 ${(stats.coverage * 100).toFixed(1)}%（${stats.rows}/${stats.expected}），耗时 ${report.elapsedMs} ms`,
      ];
      if (report.failedBatches > 0) {
        lines.push(`有 ${report.failedBatches} 个批次失败（侧车抖动或超时），建议再跑一次增量以补齐。`);
      }
      return toToolResult(lines.join("\n"));
    },
  });

  /**
   * v0.6.11 受控删除工具（用户诉求：错误的记忆必须能删掉）。
   *
   * 删除能力此前只存在于看板（MemoryTree.vue 的删除按钮 + window.confirm），
   * Agent 侧只有 save/query 两个工具，于是「沉淀错了就没法自己纠正」。
   * 本工具把删除暴露给模型，但必须带上三条护栏，缺一不可：
   *   1. confirm 必须显式为 true —— 删除不可逆，任何「默认放行」都可能被
   *      一次措辞含糊的模型调用毁掉一条正确记忆；
   *   2. 只允许删 is_leaf=1 的记忆叶子 —— 目录节点是骨架，db.deleteNode 会
   *      级联清空其下整棵子树，目录修剪留给看板（那里有鼠标确认环节）；
   *   3. 作用域守卫 —— 默认只能删「当前会话解析出的工程树」；global 全局偏好
   *      与其它工程树必须显式 allow_cross_scope: true（模型没有鼠标确认可依赖，
   *      只能靠调用参数把意图写清楚）。
   */
  const unregisterDelete = ctx.tools.register({
    name: "tlmemory_delete",
    description:
      "删除一条长期记忆（不可逆）。仅支持 is_leaf=1 的记忆条目，必须显式 confirm；" +
      "默认只能删当前工程作用域，删全局或其它工程需显式 allow_cross_scope",
    parameters: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description:
            "记忆节点 id（tlmemory_query 的结果已附带 id，优先用它精确定位）",
        },
        rule_name: {
          type: "string",
          description:
            "记忆名称（未给 id 时按名称定位；同树内必须唯一，命中多条会返回候选要求改用 id）",
        },
        tree_scope: {
          type: "string",
          enum: ["global", "project"],
          description:
            "按名称定位时限定在哪棵树上查找，缺省为当前工程树（未命中再回退 global）",
        },
        confirm: {
          type: "boolean",
          description: "必须显式传 true —— 删除不可逆，无默认值",
        },
        allow_cross_scope: {
          type: "boolean",
          description:
            "允许删除 global 全局树或其它工程作用域的记忆，默认 false",
        },
      },
      required: ["confirm"],
    },
    output: toolOutput(),
    async execute(
      args: {
        id?: string;
        rule_name?: string;
        tree_scope?: "global" | "project";
        confirm: boolean;
        allow_cross_scope?: boolean;
      },
      exec?: unknown,
    ) {
      // 作用域与非破坏性校验一律走「返回说明性文本」，绝不抛错：抛错会打断模型
      // 的工具环，而拒绝删除本身是一个正常结果。
      if (args?.confirm !== true) {
        return toToolResult(
          "拒绝删除：confirm 必须显式传 true（删除不可逆，请确认目标无误后重试）。",
        );
      }

      const currentScope = resolveScope(extractExecSession(exec));
      const wantedId = typeof args.id === "string" ? args.id.trim() : "";
      const wantedName =
        typeof args.rule_name === "string" ? sanitizeSegment(args.rule_name) : "";

      let node: MemoryNode | null = null;
      if (wantedId) {
        node = db.getNode(wantedId);
        if (!node) {
          return toToolResult(
            `未找到 id=${wantedId} 的记忆节点（可能已被删除）。可用 tlmemory_query 重新检索。`,
          );
        }
      } else if (wantedName) {
        const trees =
          args.tree_scope === "global"
            ? ["global"]
            : args.tree_scope === "project"
              ? [currentScope]
              : [currentScope, "global"];
        const matches: MemoryNode[] = [];
        for (const tree of trees) {
          for (const candidate of db.getAllNodes(tree)) {
            if (candidate.is_leaf === 1 && candidate.name === wantedName) matches.push(candidate);
          }
        }
        if (matches.length === 0) {
          return toToolResult(
            `未在当前范围找到名为「${wantedName}」的记忆叶子。可先用 tlmemory_query 检索，再带 id 精确删除。`,
          );
        }
        if (matches.length > 1) {
          const list = matches
            .map((m) => `- id=${m.id} [${m.tree_type}] ${m.path}${m.name}`)
            .join("\n");
          return toToolResult(
            `名称「${wantedName}」命中 ${matches.length} 条记忆，无法确定唯一目标。请改用 id 精确删除：\n${list}`,
          );
        }
        node = matches[0]!;
      } else {
        return toToolResult("拒绝删除：必须提供 id 或 rule_name 之一以指定目标。");
      }

      if (node.is_leaf !== 1) {
        return toToolResult(
          `拒绝删除：${node.path}${node.name} 是分类目录（is_leaf=0），删除会级联清空其下所有记忆。目录修剪请在记忆看板上操作。`,
        );
      }

      if (!args.allow_cross_scope) {
        if (node.tree_type === "global") {
          return toToolResult(
            "拒绝删除：该记忆属于 global 全局树（跨工程偏好）。确需删除请显式传 allow_cross_scope: true。",
          );
        }
        if (node.tree_type !== currentScope) {
          return toToolResult(
            `拒绝删除：该记忆属于 ${node.tree_type}，不属于当前会话作用域 ${currentScope}。确需删除请显式传 allow_cross_scope: true。`,
          );
        }
      }

      const target = `${node.path}${node.name}`;
      const deleted = db.deleteNode(node.id);
      return toToolResult(
        deleted
          ? `已删除记忆 [${node.tree_type}] ${target}`
          : `删除失败：节点 id=${node.id} 未能从库中移除（可能已被并发删除）。`,
      );
    },
  });

  // 记忆归并工具（1.1.0）：dry_run 默认 true —— 折叠是不可逆感很强的操作（虽然有
  // merges 回滚，但用户看不到「合并后是什么」就落库等于赌运气），所以默认只出预览。
  const unregisterConsolidate = consolidator
    ? ctx.tools.register({
        name: "tlmemory_consolidate",
        description:
          "把同一主题的多条短记忆归并成一条摘要（父子结构，可回滚）。" +
          "默认 dry_run=true 只返回将合并的簇与摘要预览、不写库；确认后再传 dry_run=false 执行。",
        parameters: {
          type: "object",
          properties: {
            dry_run: {
              type: "boolean",
              description: "true（默认）只预览不写库；false 才真正折叠并落库",
            },
            limit: {
              type: "number",
              description: "本轮最多处理多少个簇，默认 8",
            },
            revert_merge_id: {
              type: "number",
              description: "撤销指定归并（merges 表 id），恢复来源记忆并删除摘要节点",
            },
            list_partitions: {
              type: "boolean",
              description:
                "true 时只列出各物理分区（core/work/rp/lore）的目录树与计数，不做归并",
            },
          },
        },
        output: toolOutput(),
        async execute(
          args: {
            dry_run?: boolean
            limit?: number
            revert_merge_id?: number
            list_partitions?: boolean
          },
        ) {
          if (args?.list_partitions) {
            return toToolResult(renderPartitionTree(db))
          }
          if (args?.revert_merge_id != null) {
            const reverted = consolidator.revert(Number(args.revert_merge_id));
            if (reverted === null) {
              return toToolResult(
                `撤销失败：merge #${args.revert_merge_id} 不存在或已撤销过。`,
              );
            }
            return toToolResult(
              `已撤销归并 #${args.revert_merge_id}：恢复 ${reverted.restored} 条记忆` +
                `${reverted.removedSummary ? "，摘要节点已删除" : ""}。`,
            );
          }

          const dryRun = args?.dry_run !== false;
          const report = await consolidator.consolidate({
            dryRun,
            limit: args?.limit,
          });
          if (report.clusters.length === 0) {
            return toToolResult("没有可归并的记忆簇（同主题短记忆不足 2 条）。");
          }
          if (!report.summarized) {
            return toToolResult(
              "聚类已完成，但当前会话的模型通道不可用，无法生成摘要：" +
                JSON.stringify(
                  report.clusters.map((cluster) => ({
                    path: cluster.path,
                    tree: cluster.treeType,
                    count: cluster.sources.length,
                    sources: cluster.sources.map((source) => source.name),
                  })),
                ),
            );
          }
          if (dryRun) {
            return toToolResult({
              dry_run: true,
              clusters: report.clusters.map((cluster) => ({
                tree: cluster.treeType,
                path: cluster.path,
                count: cluster.sources.length,
                name: cluster.name,
                summary: cluster.summary,
                sources: cluster.sources.map((source) => ({
                  id: source.id,
                  name: source.name,
                  content: source.content,
                })),
              })),
              skipped: report.skipped,
              note: "确认无误后传 dry_run=false 执行；执行后可用 revert_merge_id 回滚。",
            });
          }
          return toToolResult({
            applied: report.applied.map((record) => ({
              merge_id: record.mergeId,
              summary_node_id: record.summaryNodeId,
              folded: record.sourceIds.length,
              summary: record.summary,
            })),
            skipped: report.skipped,
          });
        },
      })
    : () => {};

  return () => {
    unregisterSave();
    unregisterQuery();
    unregisterDelete();
    unregisterConsolidate();
    unregisterReindex();
  };
}
