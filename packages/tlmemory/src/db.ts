// packages/tlmemory/src/db.ts
// SQLite 物化路径（Materialized Path）与 FTS5 Trigram 索引存储引擎。
// 安全基线：
// 1. 数据库物理路径默认强制收敛至 os.homedir()/.dsh/tlmemory.db，杜绝路径穿越。
// 2. 所有树状路径分段必须通过白名单正则 ^[a-zA-Z0-9_\u4e00-\u9fa5\-]+$ 校验净化。
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import { openDatabase, type SqlDatabase } from './sqlite.js'
import { derivePartition, normalizeCharId, type MemoryPartition } from './partition.js'
import type { MemoryNode, ProjectSummary, SearchOptions, SearchResult } from './types.js'
import { VectorStore } from './vector.js'

/**
 * 检索召回的状态过滤子句（唯一写法，FTS 与 LIKE 两条路径共用）。
 *
 * 为什么必须排除 'merged'：1.1.0 的记忆归并是**父子结构** —— 父节点承载摘要并正常
 * 参与召回，来源叶子保留原文但被折叠。若叶子仍能被检索命中，同一结论会以
 * 「摘要 + 若干原句」的形态重复注入系统提示词，归并反而放大噪音。
 * 看板读取（getNodes*）不走这里，因此折叠条目在看板上依旧可见、可回滚。
 *
 * 1.3.0 起还要排除 'superseded'：矛盾检测不再把旧结论降入「待确认区」（那需要人审），
 * 而是**自动淘汰** —— 旧条目保留原文、退出召回，并记下取代它的新条目 id。
 */
const MERGED_EXCLUDED_SQL = "n.status NOT IN ('pending', 'merged', 'superseded')"

/**
 * 目录名近义度（二元组 Dice），与 `extractor.segmentDice` 同一口径：
 * **不短路子串包含** —— 「部署」与「部署运维」不该因为包含关系就被判成同义，
 * 否则 `/部署/` 会把 `/部署运维/` 整棵子树吞掉。
 */
function segmentDice(left: string, right: string): number {
  const a = left.trim().toLowerCase()
  const b = right.trim().toLowerCase()
  if (!a || !b) return 0
  if (a === b) return 1
  const grams = (text: string): Map<string, number> => {
    const out = new Map<string, number>()
    for (let i = 0; i < text.length - 1; i++) {
      const gram = text.slice(i, i + 2)
      out.set(gram, (out.get(gram) ?? 0) + 1)
    }
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  let overlap = 0
  for (const [gram, count] of ga) overlap += Math.min(count, gb.get(gram) ?? 0)
  const total = Math.max(1, a.length - 1) + Math.max(1, b.length - 1)
  return (2 * overlap) / total
}

/** 归并候选：一条可被折叠的叶子（已排除 pin / pending / 已折叠 / 空内容） */
export interface MergeCandidate {
  id: string
  tree_type: string
  path: string
  name: string
  content: string
  keywords: string
}

/** 一次归并的落库结果 */
export interface MergeRecord {
  mergeId: number
  summaryNodeId: string
  sourceIds: string[]
  summary: string
}

/** 工程清单自愈维护的改动明细（供日志与测试断言） */
export interface ProjectMaintenance {
  /** 被清理掉的工程 scope（含「零记忆工程」与「不属于宿主合法工作区的孤儿工程」） */
  purgedScopes: string[]
  /** 因与其他工程重名而被改名的工程 */
  renamed: Array<{ scope: string; from: string; to: string }>
}

/**
 * 孤儿工程归并的判定选项（v0.6.6 作用域防漂移）。
 *
 * 归并语义：白名单之外的孤儿 scope（如宿主以用户主目录 `C:\Users\ZhuanZ` 启动时
 * 误建并误存的工程）**不删除、不隐藏，而是把它的全部记忆迁入合法工作区** ——
 * 这是「第一铁律（有记忆的工程绝不隐藏）」在防漂移场景下的演进形态：
 * 「有记忆的孤儿绝不孤立存在」。
 */
export interface OrphanMergeOptions {
  /** 豁免：该 scope 即使不在白名单也不迁移（宿主当前合法工程由调用方保证合法后再传） */
  keepScope?: string | null
  /**
   * 兜底迁移目标：孤儿既不在白名单、工程名也无法对齐到任何工作区标题时，
   * 迁入该 scope（通常取宿主当前合法工作区或白名单首位）。
   * 传 null 表示无从判定兜底目标 —— 此类孤儿本轮跳过，绝不清空其记忆。
   */
  fallbackScope?: string | null
  /** 白名单判定：返回 true 的 scope 视为合法，原样保留不迁移；null 表示关闭判定 */
  isScopeAllowed?: ((scope: string) => boolean) | null
  /** 工作区标题（小写）→ 权威 scope 投影：工程名与标题同名（同名对齐）的孤儿迁入对应权威 scope */
  titleToScope?: ReadonlyMap<string, string> | null
}

/** 单个孤儿 scope 的归并结果（供日志与测试断言） */
export interface OrphanMergeResult {
  /** 被归并的源 scope（迁移完成后不复存在） */
  from: string
  /** 迁移目标 scope */
  to: string
  /** 迁移的节点总数（含目录骨架） */
  movedNodes: number
  /** 与目标树同位冲突而按「取大合并」收敛的叶子数 */
  mergedLeaves: number
}

/**
 * 工程清理的判定选项。
 *
 * `isScopeAllowed` 是宿主工作区白名单的投影：传 null 表示「无从判定」（宿主登记表
 * 不可读）→ 关闭白名单过滤，只按「零记忆」清理。
 *
 * **第一铁律（v0.6.5 起）：白名单只用来清理「空壳」，绝不用来隐藏「有记忆的工程」。**
 * 因此白名单过滤的适用条件是「该作用域在库里**一个节点都没有**」；只要还存着节点，
 * 无论它的 scope 是否在 `workspace.json` 名单里，都**绝不允许**被剔除 —— 上一版按
 * scope 无条件剔除，把 hash 规范化口径变更后「名字对得上、hash 对不上」的存量工程
 * （连同其真实记忆）整棵树删掉了，用户侧表现为「看板下拉框空掉、记忆归零」。
 *
 * 清理路径由此收敛为两类：
 *   1. 零节点 + 不在名单内 → 剔除（「以用户主目录启动」产生的空登记、宿主已删除的
 *      历史目录留下的空记录）；
 *   2. 在名单内（或按工程名对齐到某个合法工作区）但**没有任何记忆叶子**且不是当前
 *      活跃工作区 → 剔除（零记忆不占位）。
 *
 * `workspaceTitles` 是宿主合法工作区标题集合，用于「同名对齐」：登记名与某个工作区
 * 同名（忽略大小写）的存量 scope 视同属于该工作区，不再被判成孤儿（详见
 * WorkspaceRegistry.alignTitleByName）。
 */
export interface ProjectPruneOptions {
  keepScope?: string | null
  isScopeAllowed?: ((scope: string) => boolean) | null
  /** 宿主合法工作区标题集合（用于「工程名 == 工作区名」的存量数据对齐） */
  workspaceTitles?: Iterable<string> | null
}

/** 由 scope 导出的稳定短标识：同名工程去重后缀（repo:<hash> 取 hash 前 6 位） */
function scopeTag(scope: string): string {
  const hashStyle = /^repo:([0-9a-fA-F]{6,})$/.exec(scope)
  if (hashStyle) return hashStyle[1].slice(0, 6).toLowerCase()
  return crypto.createHash('sha256').update(scope).digest('hex').slice(0, 6)
}

/** 路径分段白名单正则：仅允许字母、数字、下划线、中文与连字符 */
const SEGMENT_WHITELIST = /[^a-zA-Z0-9_\u4e00-\u9fa5\-]/g

/** P1-3 强化计数的打分权重：score + min(count, CAP) * WEIGHT */
const REINFORCE_WEIGHT = 0.1
/** 强化计数打分封顶：超过 10 次强化不再继续加权，防止单条记忆权重失控 */
const REINFORCE_SCORE_CAP = 10
/** 短词 LIKE 回退检索的固定基线分（LIKE 无相关性排序语义，取正值小基线） */
const LIKE_FALLBACK_SCORE = 1

/**
 * 查询串拆词：把整句/短语拆成若干「核心词」供 FTS OR 匹配。
 *
 * 为什么必须拆：FTS5 trigram 的 MATCH 是按**词元序列**做子串匹配的，
 * 把整句 `"上次说的橡木蛋糕卷在哪"` 当短语送进去，要求索引里存在这条完整
 * 序列，实际命中率为零。拆成词后各自成一个 trigram 短语，OR 起来才有召回。
 *
 * 长段（无分隔符的中文句子）：按 4 字窗口、步长 3 切分，兼顾覆盖率与数量上限。
 * 任何非字母数字字符（空白、标点、斜杠）都视为分隔符。
 */
function splitQueryTerms(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (term: string): void => {
    const clean = term.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  for (const seg of text.split(/[^\p{L}\p{N}_]+/u)) {
    if (!seg) continue
    const chars = [...seg]
    if (chars.length <= 6) {
      push(seg)
      continue
    }
    for (let i = 0; i + 4 <= chars.length && out.length < 8; i += 3) {
      push(chars.slice(i, i + 4).join(''))
    }
  }
  return out.slice(0, 8)
}

/**
 * 分区/角色过滤（FTS 与 LIKE 两条路径共用，唯一写法）。
 *
 * 两个刻意的设计：
 * 1. 分区**不进 FTS 倒排**，只在 nodes 上做等值过滤 —— 把 scope 塞进索引会让
 *    「搜任何词都命中整片 scope=rp」变成假命中源。走 idx_nodes_partition 更快也更准。
 * 2. `char_id = '' ` 的行对任何角色都可见：scope='core' 的全局画像、以及迁移期
 *    尚未绑定角色的历史记忆都属于这一类，隔离不能把它们一起屏蔽掉。
 */
function appendPartitionFilter(
  where: string[],
  params: unknown[],
  partitions?: string[],
  charId?: string,
): void {
  if (Array.isArray(partitions) && partitions.length > 0) {
    where.push(`n.scope IN (${partitions.map(() => '?').join(', ')})`)
    params.push(...partitions)
  }
  if (charId) {
    where.push("(n.char_id = ? OR n.char_id = '')")
    params.push(charId)
  }
}

/**
 * P2-12 统一路径分段净化函数（单一事实来源）：
 * 仅允许字母、数字、下划线、中文与连字符，拦截路径穿越与通配符注入。
 * tools.ts（tlmemory_save 工具链路）与 extractor.ts（静默沉淀链路）必须复用本函数，
 * 严禁再各自内联正则 —— 此前 tools.ts 的副本缺连字符 `-`，含连字符的规则名
 * 经工具链路会被剥成连写词，且三份正则必然漂移。
 */
export function sanitizeSegment(seg: unknown): string {
  return String(seg ?? '').replace(SEGMENT_WHITELIST, '').trim()
}

/** LIKE 通配符转义，防止恶意前缀绕过 */
function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`)
}

/**
 * 手工录入名称净化（编辑 / 新建入口专用）：剥离路径分隔符、控制字符与反斜杠，
 * 折叠空白；与沉淀链路的严格白名单不同，这里保留空格等常规可读字符，
 * 避免「客户端深浅主题切换规程」这类标题被静默改写成不可读形态。
 */
function sanitizeManualName(input: unknown): string {
  return String(input ?? '')
    .replace(/[\u0000-\u001f\u007f/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

/**
 * 解析手工输入的目录路径串（如 '/DSH客户端插件/样式优化/'）为净化后的分段数组；
 * 同时兼容字符串数组形态（逐段以 '/' 拼接后再解析）。
 */
function parsePathSegments(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.map(String).join('/') : String(input ?? '')
  return raw
    .split('/')
    .map((seg) => sanitizeManualName(seg))
    .filter(Boolean)
}

/** 物化路径规范化：'a/b'、'/a/b'、'/a/b/' 统一成 '/a/b/'；空结果回退 '/未分类/' */
function normalizeTreePath(input: unknown): string {
  const segments = parsePathSegments(input)
  return segments.length > 0 ? `/${segments.join('/')}/` : '/未分类/'
}

export class MemoryDB {
  private db: SqlDatabase

  /**
   * 向量通道的门面（可选通道）。
   *
   * 表是 `CREATE TABLE IF NOT EXISTS` 建的，**不影响** `nodes` 的任何字段；
   * 没有 tlembed 时这张表就是个空表，FTS 主链路连读都不会读它。
   */
  public readonly vectors: VectorStore

  constructor(dbPath?: string) {
    // 显式 ':memory:' 必须直达 SQLite 内存库，禁止落入默认磁盘路径分支
    const resolvedPath = dbPath === ':memory:' ? ':memory:' : dbPath ?? path.join(os.homedir(), '.dsh', 'tlmemory.db')
    if (resolvedPath !== ':memory:') {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
    }
    this.db = openDatabase(resolvedPath)
    this.db.pragma('journal_mode = WAL')
    // 驱动默认 1000 页（约 4MB）才触发自动 checkpoint，长期存活的宿主会让 -wal
    // 无限膨胀（实测 10.3MB 主库配 6.9MB 未合并 -wal）。收紧到 256 页（约 1MB），
    // 让合并更早发生，避免每次打开只读连接都要重放一整份滞后的 WAL 索引。
    this.db.pragma('wal_autocheckpoint = 256')
    this.db.pragma('foreign_keys = ON')
    // P1-2 多宿主共享同一 SQLite 文件（GUI 宿主 + 常驻服务宿主）时的并发写保护：
    // 驱动默认不设忙等（busy_timeout = 0），另一宿主持有写锁时本侧立刻抛 SQLITE_BUSY，
    // 静默沉淀链路会因此丢记忆。设 5s 忙等重试；synchronous=NORMAL 是 WAL 模式下的
    // 推荐搭配（事务提交不再强制 fsync 全量 WAL，兼顾性能与崩溃安全）。
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('synchronous = NORMAL')
    this.migrate()
    // 向量表与 nodes 的迁移完全解耦：建表失败（旧库只读、磁盘满）绝不能
    // 让记忆主链起不来 —— 捕获后仅标记不可用，FTS 照常工作。
    this.vectors = new VectorStore(this.db)
    try {
      this.vectors.ensure()
    } catch {
      /* 向量表不可用：内存里没有任何东西依赖它，召回会自然退回 FTS */
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tree_type TEXT NOT NULL,
        parent_id INTEGER REFERENCES nodes(id),
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        is_leaf INTEGER NOT NULL DEFAULT 0,
        content TEXT,
        keywords TEXT,
        reinforce_count INTEGER NOT NULL DEFAULT 1,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'confirmed',
        -- 注入指示器（专用）：仅由 MemoryRecallEngine.recall() 在命中叶子被真正
        -- 注入系统提示词切片时刷新为当前时间，**单调递增、只增不减**。
        -- 与 reinforce_count 分离的原因：reinforce_count 是召回排序权重，同时被
        -- ON CONFLICT 重沉淀、近似去重强化与 compaction 衰减写入（增减都有），
        -- 无法作为「注入是否发生」的确定性证据；本列则只有唯一写入点。
        last_injected_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (tree_type, path, name)
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_tree_path ON nodes(tree_type, path);

      -- 工程作用域登记表：把不可读的 repo:<hash> 反解为「可读工程名 + 根目录」。
      -- is_manual=1 表示用户在看板上手工命名过，自动登记（宿主启动时按 .git 根目录
      -- 写入）不得覆盖它，否则用户命名每次重启都会被冲掉。
      CREATE TABLE IF NOT EXISTS projects (
        scope TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root TEXT,
        is_manual INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        tree_type, path, name, content, keywords,
        tokenize = 'trigram'
      );

      CREATE TRIGGER IF NOT EXISTS trg_nodes_ai AFTER INSERT ON nodes BEGIN
        INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords)
        VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_nodes_ad AFTER DELETE ON nodes BEGIN
        DELETE FROM memory_fts WHERE rowid = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_nodes_au AFTER UPDATE ON nodes BEGIN
        DELETE FROM memory_fts WHERE rowid = old.id;
        INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords)
        VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords);
      END;
    `)

    // M1 增量迁移：既有库（schema v1，无 source/status 列）平滑补列，
    // 全部存量节点回填为 manual 来源 + confirmed 状态（历史数据视为已确认）。
    const columns = (this.db.pragma('table_info(nodes)') as Array<{ name: string }>).map((c) => c.name)
    if (!columns.includes('source')) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'")
    }
    if (!columns.includes('status')) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'")
    }
    // 注入指示器增量迁移：存量库补列，历史节点一律 0（= 从未观测到注入）。
    // 不回填成 reinforce_count 或 updated_at —— 那两个值掺有重沉淀与衰减的成分，
    // 回填等于伪造审计痕迹（与 source 的历史 14 条 auto 同一条纪律）。
    if (!columns.includes('last_injected_at')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN last_injected_at INTEGER NOT NULL DEFAULT 0')
    }

    // M2 记忆归并迁移（1.1.0）：父子结构 —— 父节点承载合并后的摘要并正常参与召回，
    // 来源叶子保留原文但 status='merged'（退出召回），merged_into 指回父节点，
    // merges 表记录一次归并的全部元数据以支持回滚。全部 IF NOT EXISTS / 补列，可重复执行。
    if (!columns.includes('merged_into')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN merged_into INTEGER')
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS merges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tree_type TEXT NOT NULL,
        summary_node_id INTEGER NOT NULL,
        source_ids TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        reverted_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_merged_into ON nodes(merged_into);
    `)

    // ── v2 迁移（1.4.0）：物理分区 scope / 角色隔离 char_id / Trigram 标签 tags ──
    //
    // 三条硬约束，任何一条破了都会毁存量数据：
    // 1. 只 ADD COLUMN，绝不重建 nodes 表 —— 重建要复制全表，一旦中途崩溃就是
    //    「表没了、数据还在旧文件里」的不可恢复态。
    // 2. 回填必须幂等且可续跑：以 `scope = ''` 作为「尚未回填」的判定，
    //    因为 derivePartition 的返回值永不为空串。中断后重跑不会覆盖已迁移行。
    // 3. FTS 表重建放在回填**之后**：回填会触发 trg_nodes_au，而旧触发器只写 5 列。
    //    先换 FTS 再回填的话，旧触发器会因为列数不符而抛错，整个迁移中断。
    if (!columns.includes('scope')) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN scope TEXT NOT NULL DEFAULT ''")
    }
    if (!columns.includes('char_id')) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN char_id TEXT NOT NULL DEFAULT ''")
    }
    if (!columns.includes('tags')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN tags TEXT')
    }

    const pending = this.db
      .prepare("SELECT COUNT(*) AS n FROM nodes WHERE scope = ''")
      .get() as { n: number } | undefined
    if (Number(pending?.n ?? 0) > 0) {
      this.withTransaction(() => {
        const rows = this.db
          .prepare('SELECT id, tree_type, path, name, keywords, tags FROM nodes WHERE scope = \'\'')
          .all() as Array<Record<string, unknown>>
        // tags 的初值取 keywords：存量记忆的关键词是沉淀链路真实产出物，
        // 直接丢空会让升级后的检索瞬间变哑；后续写入再按 trigram 口径覆盖。
        const update = this.db.prepare(
          "UPDATE nodes SET scope = ?, char_id = ?, tags = COALESCE(NULLIF(tags, ''), keywords, '') WHERE id = ?",
        )
        for (const row of rows) {
          const identity = derivePartition({
            treeType: String(row.tree_type ?? ''),
            dirPath: String(row.path ?? ''),
            name: String(row.name ?? ''),
          })
          update.run(identity.scope, identity.charId, Number(row.id))
        }
      })
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_nodes_partition ON nodes(scope, char_id);
      CREATE INDEX IF NOT EXISTS idx_nodes_pinned ON nodes(scope, char_id, is_pinned);
    `)

    // FTS 表升级：新增 tags 列（最高列权重），分区/角色不进 FTS ——
    // 它们是等值过滤，留在 nodes 的 WHERE 里走索引，塞进倒排只会制造假命中
    // （例如搜「流萤」时把 scope='rp' 的行整片捞出来）。
    const ftsColumns = (this.db.pragma('table_info(memory_fts)') as Array<{ name: string }>).map(
      (c) => c.name,
    )
    if (!ftsColumns.includes('tags')) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS trg_nodes_ai;
        DROP TRIGGER IF EXISTS trg_nodes_ad;
        DROP TRIGGER IF EXISTS trg_nodes_au;
        DROP TABLE IF EXISTS memory_fts;

        CREATE VIRTUAL TABLE memory_fts USING fts5(
          tree_type, path, name, content, keywords, tags,
          tokenize = 'trigram'
        );

        INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
        SELECT id, tree_type, path, name, content, keywords, COALESCE(tags, '') FROM nodes;

        CREATE TRIGGER trg_nodes_ai AFTER INSERT ON nodes BEGIN
          INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
          VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords, COALESCE(new.tags, ''));
        END;

        CREATE TRIGGER trg_nodes_ad AFTER DELETE ON nodes BEGIN
          DELETE FROM memory_fts WHERE rowid = old.id;
        END;

        CREATE TRIGGER trg_nodes_au AFTER UPDATE ON nodes BEGIN
          DELETE FROM memory_fts WHERE rowid = old.id;
          INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
          VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords, COALESCE(new.tags, ''));
        END;
      `)
    }
  }

  /**
   * P1-7 事务包裹辅助：多语句写序列（建目录链 + 建叶子 + 后代重写 + 剪枝）必须是
   * 单一原子单元 —— 单条语句原子，但语句序列不原子，
   * 「自身已改 path、后代未重写」的间隙崩溃会永久断裂物化路径链且无自愈手段。
   * 仅顶层写入口（upsertLeaf / createLeaf / updateNode）使用；驱动层的 transaction
   * 用 SAVEPOINT 支持嵌套（见 sqlite.ts），内部辅助方法即使误套也不会毁掉外层原子性。
   */
  private withTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)()
  }

  /**
   * Trigram 标签归一化（唯一入口）。
   *
   * 为什么必须在这里强约束而不是靠调用方自觉：
   * FTS5 trigram 分词器的索引粒度是 3 个字符，**少于 3 字符的 token 根本进不了倒排**。
   * 调用方（尤其是模型）习惯写「流萤 萨姆」这种 2 字人名当标签，那样等于没打标签，
   * 检索时只能掉进 LIKE 兜底（全表扫）。所以这里主动把短标签丢掉（它们仍会留在
   * keywords 列里被 LIKE 兜底覆盖），只保留能真正进索引的长词，并按出现顺序去重。
   */
  private normalizeTags(tags: string[] | string | undefined, fallbackKeywords: string): string {
    const raw = Array.isArray(tags)
      ? tags
      : String(tags ?? '')
          .split(/[\s,，、;；]+/)
          .filter(Boolean)
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of [raw, fallbackKeywords.split(' ')].flat()) {
      // 标签允许中文与常规可读字符，但不允许分隔符（否则会拆成多个 token）
      const clean = String(item ?? '')
        .replace(/[\s,，、;；"'\\/]+/g, '')
        .trim()
      if (!clean) continue
      // 短于 3 字符的 token 对 trigram 索引不可见，保留它只会制造「以为打了标签」的假象
      if ([...clean].length < 3) continue
      if (seen.has(clean)) continue
      seen.add(clean)
      out.push(clean)
      if (out.length >= 12) break
    }
    return out.join(' ')
  }

  /**
   * 沿物化路径递归构建目录节点并在末端挂载/强化原子断言叶子。
   * 同 (tree_type, path, name) 冲突时执行强化：reinforce_count + 1 并更新内容与关键词。
   */
  public upsertLeaf(
    treeType: string,
    pathSegments: string[],
    name: string,
    content: string,
    keywords: string[],
    options: {
      source?: string
      status?: string
      /** Trigram 标签（空格分隔的 ≥3 字词），最高列权重 */
      tags?: string[] | string
      /** 显式分区；缺省从路径推导 */
      scope?: string
      /** 角色隔离键（rp/lore 必给） */
      charId?: string
      /** 置顶：RP 态每轮无条件注入的常驻记忆 */
      pinned?: boolean
    } = {},
  ): MemoryNode {
    return this.withTransaction(() => {
      const cleanSegments = (Array.isArray(pathSegments) ? pathSegments : [])
        .map(sanitizeSegment)
        .filter(Boolean)
      const fallbackSegments = cleanSegments.length > 0 ? cleanSegments : ['未分类']
      const cleanName = sanitizeSegment(name) || '未命名规则'
      const cleanContent = String(content ?? '').trim().slice(0, 80)
      const cleanKeywords = (Array.isArray(keywords) ? keywords : [])
        .map((k) => sanitizeSegment(k))
        .filter(Boolean)
        .join(' ')
      const cleanTags = this.normalizeTags(options.tags, cleanKeywords)

      let parentId: number | null = null
      let fullPath = ''
      for (const seg of fallbackSegments) {
        fullPath += `/${seg}`
        // P2-6：目录创建走 ensureDirectory（已存在即复用，不递增强化计数）。
        // 此前走 upsertDirectory → upsertNode 的 ON CONFLICT 分支，每次沉淀
        // 都让目录 reinforce_count 无意义地虚增，还会用 NULL 覆盖 content 字段。
        // 目录链的 source 必须与叶子同源：旧实现硬编码 'auto'，即使叶子已修正为
        // 'manual'，工具/看板写入顺手建出的分类目录仍会被打上 'auto'
        // —— 看板的 source 分布统计（含目录节点）照样被污染，判定标记依旧失效。
        parentId = this.ensureDirectory(treeType, parentId, `${fullPath}/`, seg, options.source ?? 'manual')
      }

      const node = this.upsertNode(
        treeType,
        parentId,
        `${fullPath}/`,
        cleanName,
        1,
        cleanContent,
        cleanKeywords,
        // P0 修复（行为检测取证）：缺省值必须是 'manual' 而非 'auto'。
        // 旧实现写 'auto'，而 tools.ts 的 tlmemory_save 调 upsertLeaf 时不传 options
        // ⇒ 模型显式存记忆也落 'auto'，与自动提炼链路在库中完全不可区分，
        // 使 source='auto' 这个「自动记录」判定标记失效（假阳性）。
        // 语义定为：**只有显式声明 source:'auto' 的调用方（提炼链路）才算自动沉淀**。
        // 建表处的 SQL 列默认值 'manual' 从未生效（两条 INSERT 都显式绑定该列），
        // 真正决定行为的是这里的 JS 缺省值 —— 现两者已对齐。
        options.source ?? 'manual',
        options.status ?? 'confirmed',
        {
          tags: cleanTags,
          scope: options.scope,
          charId: options.charId,
        },
      )
      // 置顶是一次性的显式声明（RP 态常驻羁绊记忆），不能靠 upsertNode 的
      // INSERT 缺省 0 来表达 —— 冲突更新分支不碰 is_pinned，否则每次重沉淀
      // 都会把用户置顶的记忆悄悄取消置顶。
      if (options.pinned) {
        this.db.prepare('UPDATE nodes SET is_pinned = 1 WHERE id = ?').run(Number(node.id))
        return { ...node, is_pinned: 1 }
      }
      return node
    })
  }

  /**
   * 手工新增记忆叶子（看板「新建记忆」表单提交入口）。
   * 与 upsertLeaf（静默沉淀链路）的三点差异：
   * 1. content 保留完整 Markdown 原文，不做 80 字原子化截断；
   * 2. 名称 / 路径分段走 sanitizeManualName（保留空格等可读字符）而非严格白名单；
   * 3. 同 (tree_type, path, name) 冲突时覆盖内容但不递增强化计数（手工纠错语义）。
   * 空标题 / 空正文 / 空作用域直接抛错，由服务端转译为 400。
   */
  public createLeaf(
    treeType: string,
    pathSegments: string[] | string,
    name: string,
    content: string,
    keywords: string[] = [],
  ): MemoryNode {
    const cleanType = String(treeType ?? '').trim()
    if (!cleanType) throw new Error('记忆作用域（scope/project）不能为空')
    const cleanName = sanitizeManualName(name)
    if (!cleanName) throw new Error('记忆标题不能为空')
    const cleanContent = String(content ?? '').trim()
    if (!cleanContent) throw new Error('记忆正文不能为空')
    const cleanKeywords = (Array.isArray(keywords) ? keywords : [])
      .map((k) => sanitizeManualName(k))
      .filter(Boolean)
      .join(' ')

    const segments = parsePathSegments(pathSegments)
    const fallbackSegments = segments.length > 0 ? segments : ['未分类']

    return this.withTransaction(() => {
      let parentId: number | null = null
      let fullPath = ''
      for (const seg of fallbackSegments) {
        fullPath += `/${seg}`
        parentId = this.ensureDirectory(cleanType, parentId, `${fullPath}/`, seg, 'manual')
      }

      const now = Date.now()
      const identity = derivePartition({ treeType: cleanType, dirPath: `${fullPath}/`, name: cleanName })
      const tags = this.normalizeTags(undefined, cleanKeywords)
      const result = this.db
        .prepare(`
          INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id, reinforce_count, is_pinned, source, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 1, 0, 'manual', 'confirmed', ?, ?)
          ON CONFLICT(tree_type, path, name) DO UPDATE SET
            content = excluded.content,
            keywords = excluded.keywords,
            tags = COALESCE(NULLIF(excluded.tags, ''), tags),
            scope = excluded.scope,
            char_id = CASE WHEN excluded.char_id = '' THEN char_id ELSE excluded.char_id END,
            updated_at = excluded.updated_at
          RETURNING *
        `)
        .get(
          cleanType,
          parentId,
          `${fullPath}/`,
          cleanName,
          cleanContent,
          cleanKeywords,
          tags,
          identity.scope,
          identity.charId,
          now,
          now,
        ) as Record<string, unknown>
      return this.rowToNode(result)
    })
  }

  /**
   * 查找或创建分类目录节点（不递增强化计数）。
   * 与 upsertDirectory 的差异：目录已存在时直接复用，避免手工编辑路径
   * 反复触发 ON CONFLICT 强化分支导致目录 reinforce_count 虚增。
   */
  private ensureDirectory(
    treeType: string,
    parentId: number | null,
    dirPath: string,
    name: string,
    source: string = 'manual',
  ): number {
    const existing = this.db
      .prepare('SELECT id FROM nodes WHERE tree_type = ? AND path = ? AND name = ?')
      .get(treeType, dirPath, name) as { id: number } | undefined
    if (existing) return Number(existing.id)

    const now = Date.now()
    // 目录节点也要打分区标记：分区过滤是 `nodes WHERE scope IN (…)`，
    // 目录若留空串，按分区读整棵树（看板/树视图）时会把骨架整个漏掉。
    const identity = derivePartition({ treeType, dirPath, name })
    const result = this.db
      .prepare(`
        INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id, reinforce_count, is_pinned, source, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, 1, 0, ?, 'confirmed', ?, ?)
      `)
      .run(treeType, parentId, dirPath, name, identity.scope, identity.charId, source, now, now)
    return Number(result.lastInsertRowid)
  }

  private upsertNode(
    treeType: string,
    parentId: number | null,
    nodePath: string,
    name: string,
    isLeaf: number,
    content: string | null,
    keywords: string | null,
    // 必填（原为缺省 'auto'）：底层写入口绝不能再有静默的 source 兜底，
    // 否则任何新增调用点都会不知不觉被打上「自动沉淀」标记。
    source: string,
    status: string = 'confirmed',
    extras: { tags?: string | null; scope?: string; charId?: string } = {},
  ): MemoryNode {
    const now = Date.now()
    // 分区身份：显式入参优先，缺省从路径推导。两条路径共用 derivePartition，
    // 保证「写入时落的分区」与「迁移回填算出的分区」永远同一套口径。
    const derived = derivePartition({ treeType, dirPath: nodePath, name })
    const scope = String(extras.scope ?? '').trim() || derived.scope
    const charId = normalizeCharId(extras.charId) || derived.charId
    const tags = String(extras.tags ?? '').trim()
    const result = this.db
      .prepare(`
        INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id, reinforce_count, is_pinned, source, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)
        ON CONFLICT(tree_type, path, name) DO UPDATE SET
          -- P2-6：同步 is_leaf。叶子与既有目录同名同路径冲突（LLM 生成分段与
          -- 名称撞车）时，INSERT 走冲突更新后该行必须转为叶子，否则内容写进去了
          -- 但看板/召回永远把它当目录。
          is_leaf = excluded.is_leaf,
          content = excluded.content,
          keywords = excluded.keywords,
          -- tags 的收敛语义：新值为空时**保留旧标签**，绝不用空串把已积累的
          -- trigram 标签冲掉（沉淀链路大多不传 tags，冲掉等于每次重沉淀都让
          -- 该条记忆从索引里消失）。
          tags = COALESCE(NULLIF(excluded.tags, ''), tags),
          scope = excluded.scope,
          char_id = CASE WHEN excluded.char_id = '' THEN char_id ELSE excluded.char_id END,
          reinforce_count = reinforce_count + 1,
          updated_at = excluded.updated_at
          -- M1：冲突更新不动 source / status —— 既有行的审核结论（含 pending
          -- 待确认）不被后续重沉淀无声改写。
        RETURNING *
      `)
      .get(
        treeType,
        parentId,
        nodePath,
        name,
        isLeaf,
        content,
        keywords,
        tags,
        scope,
        charId,
        source,
        status,
        now,
        now,
      ) as Record<string, unknown>
    return this.rowToNode(result)
  }

  /**
   * FTS5 Trigram 全文检索：BM25 排序，输出 score（越高越相关）与 bm25_rank。
   * P1-3 打分模型：
   *   - is_pinned = 1 的记忆在 SQL 层强制排在未置顶记忆之前（置顶语义落地）；
   *   - reinforce_count 纳入最终得分（score + min(count, 10) * REINFORCE_WEIGHT），
   *     让「召回即强化」的高频记忆在长期使用中自然获得更高权重，
   *     召回侧的每轮 reinforce 写入从此有了真实的排序收益。
   */
  public search(query: string, options: SearchOptions = {}): SearchResult[] {
    const cleanQuery = String(query ?? '').trim()
    if (!cleanQuery) return []

    const { treeType, pathPrefix, limit = 5, partitions, charId } = options

    // 多词自动拆解：模型经常整句塞进来（「上次说的橡木蛋糕卷在哪」），
    // Trigram 短语匹配会把整句当成一个 token 导致零命中。拆成核心词后用 OR
    // 连接，命中任一核心词即召回，再由 bm25 列权重排序决定相关性。
    const terms = splitQueryTerms(cleanQuery)
    const longTerms = terms.filter((t) => [...t].length >= 3)
    const shortTerms = terms.filter((t) => [...t].length < 3)

    // FTS5 Trigram 最小检索粒度为 3 字符，1–2 字关键词会静默零命中：
    // 短词降级为 LIKE 模糊匹配（name / content / keywords 三列）兜底
    if (longTerms.length === 0) {
      return this.searchByLike(terms.length > 0 ? terms : [cleanQuery], options)
    }

    // 将查询包裹为短语查询，规避 FTS5 语法注入并兼容中英文混排 Trigram 匹配
    const matchQuery = longTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')

    // M1 待确认区隔离：pending 记忆不参与任何检索召回（切断脏记忆自我强化的
    // 注入通道）；看板的树读取（getNodes*）不受影响，由看板展示待确认徽标。
    const where: string[] = ["memory_fts MATCH ?", MERGED_EXCLUDED_SQL]
    const params: unknown[] = [matchQuery]
    if (treeType) {
      where.push('n.tree_type = ?')
      params.push(treeType)
    }
    if (pathPrefix) {
      where.push(`n.path LIKE ? ESCAPE '\\'`)
      params.push(`${escapeLikePattern(pathPrefix)}%`)
    }
    appendPartitionFilter(where, params, partitions, charId)
    params.push(limit)

    // bm25 列权重（列序 tree_type, path, name, content, keywords, tags）：
    // tags 最高（人手/规则强制的检索锚点），path 次之（分区即语义），
    // tree_type 最低（它几乎是常量，权重高只会放大噪声）。
    const rows = this.db
      .prepare(`
        SELECT n.*, bm25(memory_fts, 0.2, 2.0, 1.5, 1.0, 1.5, 3.0) AS bm25_score
        FROM memory_fts
        JOIN nodes n ON n.id = memory_fts.rowid
        WHERE ${where.join(' AND ')}
        ORDER BY n.is_pinned DESC, bm25_score
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>

    const scored = rows.map((row) => {
      const node = this.rowToNode(row)
      const bm25 = Number(row.bm25_score ?? 0)
      const reinforceBonus = Math.min(node.reinforce_count, REINFORCE_SCORE_CAP) * REINFORCE_WEIGHT
      return {
        ...node,
        score: Math.round((-bm25 + reinforceBonus) * 100) / 100,
        bm25_rank: 0,
      } satisfies SearchResult
    })

    // 混排补齐：长词走完 FTS 后，短词（「流萤」这类 <3 字人名）仍要能命中，
    // 否则「橡木蛋糕卷 流萤」会因为短词被丢弃而丢掉一半召回面。
    if (shortTerms.length > 0) {
      const likeHits = this.searchByLike(shortTerms, { ...options, limit })
      const seen = new Set(scored.map((r) => r.id))
      for (const hit of likeHits) {
        if (seen.has(hit.id)) continue
        seen.add(hit.id)
        scored.push(hit)
      }
    }

    return scored
      .sort((a, b) => {
        if (a.is_pinned !== b.is_pinned) return b.is_pinned - a.is_pinned
        return b.score - a.score
      })
      .slice(0, limit)
      .map((row, index) => ({ ...row, bm25_rank: index + 1 }))
  }

  /**
   * 短词（<3 字符）LIKE 回退检索：Trigram 索引无法命中的最小粒度问题在此兜底。
   * score 给固定基线（LIKE 无相关性排序语义），按强化计数与更新时间排序。
   */
  private searchByLike(terms: string | string[], options: SearchOptions): SearchResult[] {
    const { treeType, pathPrefix, limit = 5, partitions, charId } = options
    const list = (Array.isArray(terms) ? terms : [terms])
      .map((t) => String(t ?? '').trim())
      .filter(Boolean)
    if (list.length === 0) return []

    // 每个短词独立展开成一个 4 列 OR 组，词与词之间再 OR：
    // 「流萤 萨姆」只要命中任一词即召回（召回优先，排序交给后面的打分）。
    // 注意把 tags 也纳入 LIKE —— 短词的标签永远进不了 trigram 倒排，
    // 但它们在 tags 列里仍然存在，不看这一列等于白白丢掉一条命中路径。
    const termGroups: string[] = []
    const params: unknown[] = []
    for (const term of list) {
      const like = `%${escapeLikePattern(term)}%`
      termGroups.push('(n.name LIKE ? OR n.content LIKE ? OR n.keywords LIKE ? OR n.tags LIKE ?)')
      params.push(like, like, like, like)
    }

    // M1 待确认区隔离：与 FTS 路径一致，pending 不进 LIKE 兜底召回
    const where: string[] = [`(${termGroups.join(' OR ')})`, MERGED_EXCLUDED_SQL]
    if (treeType) {
      where.push('n.tree_type = ?')
      params.push(treeType)
    }
    if (pathPrefix) {
      where.push(`n.path LIKE ? ESCAPE '\\'`)
      params.push(`${escapeLikePattern(pathPrefix)}%`)
    }
    appendPartitionFilter(where, params, partitions, charId)
    params.push(limit)

    const rows = this.db
      .prepare(`
        SELECT n.* FROM nodes n
        WHERE ${where.join(' AND ')}
        ORDER BY n.is_pinned DESC, n.reinforce_count DESC, n.updated_at DESC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>

    return rows.map((row, index) => {
      const node = this.rowToNode(row)
      const reinforceBonus = Math.min(node.reinforce_count, REINFORCE_SCORE_CAP) * REINFORCE_WEIGHT
      return {
        ...node,
        score: Math.round((LIKE_FALLBACK_SCORE + reinforceBonus) * 100) / 100,
        bm25_rank: index + 1,
      } satisfies SearchResult
    })
  }

  /**
   * 置顶记忆读取（RP 态每轮无条件注入）。
   *
   * 与 search 的分工：这里**不做相关性筛选**，只按分区与角色取 pinned=1 的行。
   * 它服务的是「必须每轮都在场」的信息（当前角色的核心羁绊、用户画像）。
   * 一旦让这类信息参与检索，措辞稍变就会消失 —— 那正是人设崩坏的起点。
   */
  public listPinned(partitions: string[] = [], charId = '', limit = 6): MemoryNode[] {
    const where: string[] = ['n.is_pinned = 1', 'n.is_leaf = 1', MERGED_EXCLUDED_SQL]
    const params: unknown[] = []
    appendPartitionFilter(where, params, partitions, charId)
    params.push(limit)
    const rows = this.db
      .prepare(`
        SELECT n.* FROM nodes n
        WHERE ${where.join(' AND ')}
        ORDER BY n.updated_at DESC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>
    return rows.map((row) => this.rowToNode(row))
  }

  /** 分区统计：scope × char_id 的节点 / 叶子 / 置顶计数（取证与看板共用） */
  public partitionStats(): Array<{
    scope: string
    char_id: string
    total: number
    leaves: number
    pinned: number
  }> {
    const rows = this.db
      .prepare(`
        SELECT scope,
               char_id,
               COUNT(*) AS total,
               SUM(CASE WHEN is_leaf = 1 THEN 1 ELSE 0 END) AS leaves,
               SUM(CASE WHEN is_pinned = 1 THEN 1 ELSE 0 END) AS pinned
        FROM nodes
        GROUP BY scope, char_id
        ORDER BY scope, char_id
      `)
      .all() as Array<Record<string, unknown>>
    return rows.map((row) => ({
      scope: String(row.scope ?? ''),
      char_id: String(row.char_id ?? ''),
      total: Number(row.total ?? 0),
      leaves: Number(row.leaves ?? 0),
      pinned: Number(row.pinned ?? 0),
    }))
  }

  public getAllNodes(treeType?: string): MemoryNode[] {
    const rows = treeType
      ? this.db.prepare('SELECT * FROM nodes WHERE tree_type = ? ORDER BY tree_type, path, name').all(treeType)
      : this.db.prepare('SELECT * FROM nodes ORDER BY tree_type, path, name').all()
    return (rows as Array<Record<string, unknown>>).map((row) => this.rowToNode(row))
  }

  /** 精确作用域取节点（scope 即 tree_type 原文，例如 'global' / 'repo:1a2b3c4d5e6f'） */
  public getNodesByScope(scope: string): MemoryNode[] {
    return this.getAllNodes(scope)
  }

  /**
   * 取工程树节点。传入 scope 时收敛到该工程；省略时返回**全部非全局**作用域，
   * 由调用方（看板下拉框）自行聚焦到所选工程。
   */
  public getProjectNodes(scope?: string): MemoryNode[] {
    if (scope) return this.getAllNodes(scope)
    const rows = this.db
      .prepare("SELECT * FROM nodes WHERE tree_type <> 'global' ORDER BY tree_type, path, name")
      .all()
    return (rows as Array<Record<string, unknown>>).map((row) => this.rowToNode(row))
  }

  /**
   * 按**物理分区**取节点（core / work / rp / lore），与 tree_type 正交。
   *
   * 为什么不能复用 getAllNodes：`tree_type` 是工程维度（repo:<hash> / global），而
   * `scope` 是记忆用途维度 —— 角色记忆（rp/lore）刻意落在 global 树下以便跨工程可见，
   * 因此「rp 分区」在 tree_type 上根本不存在，只能按 scope 列过滤。
   *
   * charId 传空串表示**不限角色**（core/work 没有角色归属）；传具体值则包含该角色
   * 的条目与共享层（char_id = ''）的条目，与检索侧 `appendPartitionFilter` 同一口径。
   */
  public getNodesByPartition(scope: string, charId = '', limit = 0): MemoryNode[] {
    const cleanScope = String(scope ?? '').trim()
    if (!cleanScope) return []
    const params: unknown[] = [cleanScope]
    let where = 'scope = ?'
    const cleanChar = normalizeCharId(charId)
    if (cleanChar) {
      where += " AND (char_id = ? OR char_id = '')"
      params.push(cleanChar)
    }
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
    const sql =
      `SELECT * FROM nodes WHERE ${where} ORDER BY path, name` + (cap > 0 ? ' LIMIT ?' : '')
    if (cap > 0) params.push(cap)
    const rows = this.db.prepare(sql).all(...params)
    return (rows as Array<Record<string, unknown>>).map((row) => this.rowToNode(row))
  }

  /**
   * 工程名唯一性查询：返回除 excludeScope 之外**占用该工程名**（忽略大小写）的工程。
   *
   * 为什么必须唯一：看板下拉框以工程名作为人的唯一线索，两个同名工程在界面上完全
   * 无法区分；且 findProjectScope 按名字解析时只能取其一（重名即歧义）。因此
   * 「注册」「重命名」两条写路径都必须先过这道闸。
   */
  public findProjectNameOwner(name: string, excludeScope?: string): { scope: string; name: string } | null {
    const key = String(name ?? '').trim()
    if (!key) return null
    const row = this.db
      .prepare('SELECT scope, name FROM projects WHERE lower(name) = lower(?) AND scope <> ? LIMIT 1')
      .get(key, excludeScope ?? '') as { scope: string; name: string } | undefined
    return row ?? null
  }

  /** 登记表里是否存在该 scope（用于「当前活跃工程登记项是否在位」的判定） */
  public hasProject(scope: string): boolean {
    const key = String(scope ?? '').trim()
    if (!key) return false
    return this.db.prepare('SELECT 1 AS ok FROM projects WHERE scope = ?').get(key) !== undefined
  }

  /**
   * 为工程作用域解析**不与他人重名**的工程名。
   *
   * 场景：两个不同路径的仓库目录同名（两台机器上的 TLToolBox、monorepo 里多个
   * 同名子包、目录改名后遗留的旧 scope），basename 天然撞车。此时给后来者追加
   * scope 短标识（如 `TLToolBox (a1b2c3)`），既保住人类可读前缀，又保证全局唯一。
   *
   * 自愈性：短标识是按需追加的 —— 冲突方被清理后再次调用会自动摘掉后缀，
   * 因此本函数幂等，可安全地在每次登记/兜底时重算。
   */
  private resolveUniqueProjectName(base: string, scope: string): string {
    const cleanBase = String(base ?? '').trim() || scope
    if (this.findProjectNameOwner(cleanBase, scope) === null) return cleanBase
    const tag = scopeTag(scope)
    const tagged = `${cleanBase} (${tag})`
    if (this.findProjectNameOwner(tagged, scope) === null) return tagged
    for (let i = 2; i < 100; i++) {
      const candidate = `${cleanBase} (${tag}-${i})`
      if (this.findProjectNameOwner(candidate, scope) === null) return candidate
    }
    // 理论不可达：兜底退化为以 scope 原文命名（scope 是主键，必然唯一）
    return scope
  }

  /**
   * 自动登记工程作用域（宿主装配时调用）。
   * 1. 若该 scope 已被用户手工命名（is_manual=1），保留用户命名不覆盖；
   * 2. 自动命名必须全局唯一 —— 与他人重名时自动追加 scope 短标识（见 resolveUniqueProjectName）。
   */
  public registerProject(scope: string, name: string, root?: string | null): void {
    const cleanScope = String(scope ?? '').trim()
    if (!cleanScope) return
    const cleanName = String(name ?? '').trim() || cleanScope
    const now = Date.now()
    const existing = this.db.prepare('SELECT is_manual FROM projects WHERE scope = ?').get(cleanScope) as
      | { is_manual: number }
      | undefined
    // 手工命名过的工程不参与自动重命名（名字由用户定），写入值会被下面的 CASE 忽略
    const autoName =
      existing?.is_manual === 1 ? cleanName : this.resolveUniqueProjectName(cleanName, cleanScope)
    this.db
      .prepare(`
        INSERT INTO projects (scope, name, root, is_manual, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET
          name = CASE WHEN projects.is_manual = 1 THEN projects.name ELSE excluded.name END,
          root = COALESCE(excluded.root, projects.root),
          updated_at = excluded.updated_at
      `)
      .run(cleanScope, autoName, root ?? null, now, now)
  }

  /**
   * 手工命名工程作用域：把历史遗留的 repo:<hash> 改成可读名字。
   * 置 is_manual=1 后自动登记不再覆盖。
   * **唯一性闸门**：目标名字若已被其它工程占用则拒绝（返回 false），
   * 由服务端转译为 409 并带上占用者名字，杜绝「看板出现两个同名工程」。
   */
  public renameProject(scope: string, name: string): boolean {
    const cleanScope = String(scope ?? '').trim()
    const cleanName = String(name ?? '').trim()
    if (!cleanScope || !cleanName) return false
    if (this.findProjectNameOwner(cleanName, cleanScope) !== null) return false
    const now = Date.now()
    const result = this.db
      .prepare(`
        INSERT INTO projects (scope, name, root, is_manual, created_at, updated_at)
        VALUES (?, ?, NULL, 1, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET
          name = excluded.name,
          is_manual = 1,
          updated_at = excluded.updated_at
      `)
      .run(cleanScope, cleanName, now, now)
    return result.changes > 0
  }

  /**
   * 清理「没有任何记忆文件」的工程（看板里不再堆积历史遗留的空工程）。
   *
   * 判定的关键点：
   * 1. **有记忆的工程绝不剔除（第一铁律）**：只要该作用域在 nodes 里还有行 —— 哪怕
   *    只剩空目录骨架 —— 就不参与白名单剔除。白名单的职责是清理**空壳登记**，不是
   *    隐藏用户的记忆。v0.6.3 曾按「scope 是否在名单内」无条件剔除，配合 hash 规范化
   *    口径变更，把「名字对得上、hash 对不上」的存量工程连同真实记忆整棵删掉，
   *    这是「记忆看板归零」的事故根因，此处是修复点。
   * 2. 以**叶子节点**（is_leaf=1，即真正的记忆文件）为准判断「零记忆」，而不是 nodes
   *    总行数 —— 删除最后一条记忆时 deleteNode 只删子树、不剪父目录，若按 nodes 计数，
   *    该工程会残留一串空目录骨架而永远不算「空」；
   * 3. 清理是**连带**的：既然该工程已无记忆，其空目录骨架与登记项一并删除，
   *    否则 listProjects 仍会从 nodes 里把它们聚合回清单（删了等于没删）；
   * 4. **豁免 keepScope（宿主当前正在打开的合法工作区）**：它是「当前工程就绪、可随时
   *    新建沉淀」的心智锚点 —— 看板需要它常驻下拉框（标记为 0 条）以便随时切入空树后
   *    新建，因此零记忆也不清理（见 server 的 GET /api/projects 展示保证）；
   * 5. **同名对齐**：登记名与某个合法工作区标题同名的 scope 视同属于该工作区，
   *    与名单内作用域同等待遇（解决 hash 口径变更后存量工程的归属识别）。
   *
   * 候选集取「登记表 scope ∪ nodes 里出现过的 scope」的并集，覆盖
   * 「只登记过没写过」与「只写过没登记过（历史库）」两种遗留形态。
   * 返回被清理的 scope 列表；幂等，可安全重复调用。
   */
  public pruneEmptyProjects(options: ProjectPruneOptions = {}): string[] {
    const keep = String(options.keepScope ?? '').trim()
    const isScopeAllowed = options.isScopeAllowed ?? null
    const workspaceTitles = new Set(
      Array.from(options.workspaceTitles ?? [])
        .map((title) => String(title ?? '').trim().toLowerCase())
        .filter((title) => title.length > 0),
    )
    // 候选集（带节点/叶子计数，供「有记忆绝不剔除」与「零记忆」两条规则共用）
    const candidates = this.db
      .prepare(`
        SELECT s.scope AS scope,
               (SELECT COUNT(*) FROM nodes n WHERE n.tree_type = s.scope) AS node_count,
               (SELECT COUNT(*) FROM nodes n WHERE n.tree_type = s.scope AND n.is_leaf = 1) AS leaf_count
        FROM (
          SELECT scope FROM projects WHERE scope <> 'global'
          UNION
          SELECT DISTINCT tree_type AS scope FROM nodes WHERE tree_type <> 'global'
        ) s
      `)
      .all() as Array<{ scope: string; node_count: number; leaf_count: number }>
    if (candidates.length === 0) return []

    // 同名对齐：登记名 == 某合法工作区标题 ⇒ 视同属于该工作区
    const alignedScopes = new Set<string>()
    if (workspaceTitles.size > 0) {
      const rows = this.db.prepare('SELECT scope, name FROM projects').all() as Array<{
        scope: string
        name: string
      }>
      for (const row of rows) {
        if (workspaceTitles.has(String(row.name ?? '').trim().toLowerCase())) alignedScopes.add(row.scope)
      }
    }

    const doomed: string[] = []
    for (const row of candidates) {
      const scope = String(row.scope ?? '').trim()
      if (!scope || scope === 'global') continue
      const nodeCount = Number(row.node_count ?? 0)
      const leafCount = Number(row.leaf_count ?? 0)
      if (isScopeAllowed !== null && !isScopeAllowed(scope) && !alignedScopes.has(scope)) {
        // 第一铁律：库里还有节点 ⇒ 绝不剔除（哪怕 scope 不在名单内）
        if (nodeCount > 0) continue
        doomed.push(scope)
        continue
      }
      // 名单内（或已对齐）：豁免宿主当前活跃工程（零记忆也留作看板锚点），其余零记忆者清理
      if (keep && scope === keep) continue
      if (leafCount > 0) continue
      doomed.push(scope)
    }
    if (doomed.length === 0) return []
    // 叶子删除经 trg_nodes_ad 触发器同步清理 FTS5 索引，不留孤立句柄
    const removeNodes = this.db.prepare('DELETE FROM nodes WHERE tree_type = ?')
    const removeRegistry = this.db.prepare('DELETE FROM projects WHERE scope = ?')
    this.withTransaction(() => {
      for (const scope of doomed) {
        removeNodes.run(scope)
        removeRegistry.run(scope)
      }
    })
    return doomed
  }

  /**
   * 孤儿工程热归并（v0.6.6 作用域防漂移核心）：把白名单之外 scope 的**全部记忆**
   * 迁入合法工作区，随后删除源 scope 的节点树与登记项。
   *
   * 为什么必须先归并再收紧展示：v0.6.5 的「有记忆的工程绝不隐藏」让误存进
   * `C:\Users\ZhuanZ` 的记忆作为幽灵工程在看板常驻 —— 铁律本身没错，错在记忆
   * 的归属。归并是铁律的演进：记忆一条不少，但家要搬回合法工作区。
   *
   * 迁移算法（单事务、幂等）：
   * 1. 候选 = `projects` 登记表 ∪ `nodes` 出现过的 scope（排除 global 与 keepScope）；
   * 2. 目标解析：scope 在白名单 → 原样保留；否则工程名与某工作区标题同名（同名对齐）
   *    → 迁入该工作区的权威 scope；再否则 → 迁入 fallbackScope（无从判定则跳过，
   *    绝不清空记忆）；
   * 3. 逐节点重建：按物化路径深度升序（父目录先于子节点），parent_id 按新旧 id
   *    映射重挂；目录已存在即复用；叶子同位冲突按「reinforce_count 取大、is_pinned
   *    取或、content/keywords 新者胜、pending→confirmed 单向升级、created_at 取早、
   *    updated_at 取晚」收敛 —— 与 UNIQUE(tree_type, path, name) 约束天然兼容；
   * 4. 删除源 scope 全部节点（trg_nodes_ad 触发器同步清 FTS5）与登记项；
   *    目标 scope 的登记项由调用方（index/server）负责补齐可读名。
   *
   * FTS5 全程由触发器自动重索引，无需手工重建。
   */
  public mergeOrphanScopes(options: OrphanMergeOptions = {}): OrphanMergeResult[] {
    const keep = String(options.keepScope ?? '').trim()
    const isScopeAllowed = options.isScopeAllowed ?? null
    const titleToScope = options.titleToScope ?? null
    const fallback = String(options.fallbackScope ?? '').trim() || null
    // 完全无从判定（无白名单、无标题投影、无兜底目标）：关闭归并，绝不凭空搬记忆
    if (isScopeAllowed === null && (titleToScope === null || titleToScope.size === 0) && fallback === null) {
      return []
    }

    const candidates = this.db
      .prepare(
        `SELECT scope FROM (
           SELECT scope FROM projects WHERE scope <> 'global'
           UNION
           SELECT DISTINCT tree_type AS scope FROM nodes WHERE tree_type <> 'global'
         ) WHERE TRIM(scope) <> ''`,
      )
      .all() as Array<{ scope: string }>
    if (candidates.length === 0) return []

    const projectNames = new Map(
      (this.db.prepare('SELECT scope, name FROM projects').all() as Array<{ scope: string; name: string }>).map(
        (r) => [r.scope, r.name],
      ),
    )

    const plan: Array<{ from: string; to: string }> = []
    for (const { scope } of candidates) {
      const clean = String(scope ?? '').trim()
      if (!clean || clean === 'global' || clean === keep) continue
      if (isScopeAllowed !== null && isScopeAllowed(clean)) continue
      // 同名对齐：工程名与某合法工作区标题同名 → 迁入该工作区的权威 scope
      let target: string | null = null
      const projectName = projectNames.get(clean)
      if (projectName && titleToScope !== null) {
        const aligned = titleToScope.get(String(projectName).trim().toLowerCase())
        if (aligned && aligned !== clean) target = aligned
      }
      if (!target) target = fallback
      if (!target || target === clean) continue
      plan.push({ from: clean, to: target })
    }
    if (plan.length === 0) return []

    const results: OrphanMergeResult[] = []
    this.withTransaction(() => {
      for (const { from, to } of plan) {
        const merged = this.mergeSingleScope(from, to)
        if (merged !== null) results.push(merged)
      }
    })
    return results
  }

  /**
   * 把单个源 scope 的记忆树整体迁入目标 scope（仅供 mergeOrphanScopes 在事务内调用）。
   * 源树为空（零节点）时仍删除其登记项，返回 movedNodes=0 的结果。
   */
  private mergeSingleScope(from: string, to: string): OrphanMergeResult | null {
    if (from === to) return null
    const now = Date.now()

    // 父目录先于子节点：按路径分段深度升序（物化路径以 '/' 计段），同深度按 path 字典序
    const rows = this.db
      .prepare(
        `SELECT * FROM nodes WHERE tree_type = ?
         ORDER BY (LENGTH(path) - LENGTH(REPLACE(path, '/', ''))) ASC, path ASC, name ASC`,
      )
      .all(from) as Array<Record<string, unknown>>

    // 源节点 id → 目标树新 id 的映射（目录复用既有行；根节点 parent 为 null）
    const idMap = new Map<number, number>()
    let movedNodes = 0
    let mergedLeaves = 0

    const insertDir = this.db.prepare(`
      INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, NULL, NULL, 1, 0, ?, 'confirmed', ?, ?)
    `)
    const findDir = this.db.prepare('SELECT id FROM nodes WHERE tree_type = ? AND path = ? AND name = ?')
    const mergeLeaf = this.db.prepare(`
      UPDATE nodes SET
        is_leaf = 1,
        reinforce_count = MAX(reinforce_count, @reinforce_count),
        is_pinned = MAX(is_pinned, @is_pinned),
        content = CASE WHEN @updated_at >= updated_at THEN @content ELSE content END,
        keywords = CASE WHEN @updated_at >= updated_at THEN @keywords ELSE keywords END,
        status = CASE WHEN status = 'pending' AND @status = 'confirmed' THEN 'confirmed' ELSE status END,
        last_injected_at = MAX(last_injected_at, @last_injected_at),
        created_at = MIN(created_at, @created_at),
        updated_at = MAX(updated_at, @updated_at)
      WHERE id = @id
    `)
    const insertLeaf = this.db.prepare(`
      INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    for (const row of rows) {
      const sourceId = Number(row.id)
      const sourceParentId = row.parent_id == null ? null : Number(row.parent_id)
      const targetParentId = sourceParentId === null ? null : (idMap.get(sourceParentId) ?? null)
      const nodePath = String(row.path)
      const nodeName = String(row.name)

      if (Number(row.is_leaf ?? 0) === 1) {
        const existing = findDir.get(to, nodePath, nodeName) as { id: number } | undefined
        if (existing) {
          // 同位冲突：按取大合并语义收敛进既有叶子（FTS 由 trg_nodes_au 重索引）
          mergeLeaf.run({
            reinforce_count: Number(row.reinforce_count ?? 1),
            is_pinned: Number(row.is_pinned ?? 0),
            content: row.content ?? null,
            keywords: row.keywords ?? null,
            status: String(row.status ?? 'confirmed'),
            // 注入痕迹保真：合并后的身份曾有过注入即为有过（取大，与 reinforce 同语义）
            last_injected_at: Number(row.last_injected_at ?? 0),
            created_at: Number(row.created_at ?? now),
            updated_at: Number(row.updated_at ?? now),
            id: Number(existing.id),
          })
          idMap.set(sourceId, Number(existing.id))
          mergedLeaves += 1
        } else {
          const inserted = insertLeaf.run(
            to,
            targetParentId,
            nodePath,
            nodeName,
            row.content ?? null,
            row.keywords ?? null,
            Number(row.reinforce_count ?? 1),
            Number(row.is_pinned ?? 0),
            String(row.source ?? 'manual'),
            String(row.status ?? 'confirmed'),
            // 注入痕迹保真：搬家不该抹掉「这条记忆曾被注入过」的审计事实
            Number(row.last_injected_at ?? 0),
            Number(row.created_at ?? now),
            Number(row.updated_at ?? now),
          )
          idMap.set(sourceId, Number(inserted.lastInsertRowid))
        }
      } else {
        // 目录：已存在即复用（不覆盖、不递增强化计数），否则原样重建
        const existing = findDir.get(to, nodePath, nodeName) as { id: number } | undefined
        if (existing) {
          idMap.set(sourceId, Number(existing.id))
        } else {
          const inserted = insertDir.run(
            to,
            targetParentId,
            nodePath,
            nodeName,
            // 保真：原样搬运 source。旧实现硬编码 'manual'，会把提炼链路建的
            // auto 目录在归并后悄悄改写为 manual —— 既丢审计信息，也让
            // 「source=auto」计数在归并后无故缩水，污染行为检测基线。
            String(row.source ?? 'manual'),
            Number(row.created_at ?? now),
            now,
          )
          idMap.set(sourceId, Number(inserted.lastInsertRowid))
        }
      }
      movedNodes += 1
    }

    // 叶子删除经 trg_nodes_ad 触发器同步清理 FTS5 索引；登记项一并移除
    this.db.prepare('DELETE FROM nodes WHERE tree_type = ?').run(from)
    this.db.prepare('DELETE FROM projects WHERE scope = ?').run(from)
    return { from, to, movedNodes, mergedLeaves }
  }

  /**
   * 某个作用域下的节点总数（含空目录骨架）。
   * 供服务端判定「这个工程到底有没有数据」—— 有数据的工程绝不在清单里被隐藏。
   */
  public countNodes(scope: string): number {
    const key = String(scope ?? '').trim()
    if (!key) return 0
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE tree_type = ?').get(key) as
      | { n: number }
      | undefined
    return Number(row?.n ?? 0)
  }

  /**
   * 同名工程自愈：历史库可能已存在重名（新登记已由 registerProject 拦截）。
   * 同一名字（忽略大小写）被多个 scope 持有时，按
   * 「手工命名 > 记忆条数多 > 最近更新」选出保留原名者，其余追加 scope 短标识。
   * 返回改动明细；幂等（重名消失后不再改动）。
   */
  public normalizeDuplicateNames(): Array<{ scope: string; from: string; to: string }> {
    const rows = this.db
      .prepare(`
        SELECT p.scope AS scope,
               p.name AS name,
               p.is_manual AS is_manual,
               p.updated_at AS updated_at,
               (SELECT COUNT(*) FROM nodes n WHERE n.tree_type = p.scope AND n.is_leaf = 1) AS leaf_count
        FROM projects p
      `)
      .all() as Array<{ scope: string; name: string; is_manual: number; updated_at: number; leaf_count: number }>

    const groups = new Map<string, typeof rows>()
    for (const row of rows) {
      const key = row.name.trim().toLowerCase()
      const bucket = groups.get(key)
      if (bucket) bucket.push(row)
      else groups.set(key, [row])
    }

    // 名字占用计数：改名过程中实时维护，保证生成的新名字本身也不与他人冲突
    const held = new Map<string, number>()
    const bump = (name: string, delta: number): void => {
      const key = name.trim().toLowerCase()
      const next = (held.get(key) ?? 0) + delta
      if (next <= 0) held.delete(key)
      else held.set(key, next)
    }
    for (const row of rows) bump(row.name, 1)

    const changes: Array<{ scope: string; from: string; to: string }> = []
    const update = this.db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE scope = ?')
    this.withTransaction(() => {
      for (const bucket of groups.values()) {
        if (bucket.length < 2) continue
        const ranked = [...bucket].sort(
          (a, b) =>
            b.is_manual - a.is_manual ||
            Number(b.leaf_count ?? 0) - Number(a.leaf_count ?? 0) ||
            b.updated_at - a.updated_at ||
            a.scope.localeCompare(b.scope),
        )
        const winner = ranked[0]
        for (const loser of ranked.slice(1)) {
          const baseName = winner.name.trim() || winner.scope
          const tag = scopeTag(loser.scope)
          bump(loser.name, -1)
          let candidate = `${baseName} (${tag})`
          let i = 2
          while (held.has(candidate.trim().toLowerCase())) {
            candidate = `${baseName} (${tag}-${i})`
            i += 1
          }
          bump(candidate, 1)
          update.run(candidate, Date.now(), loser.scope)
          changes.push({ scope: loser.scope, from: loser.name, to: candidate })
        }
      }
    })
    return changes
  }

  /**
   * 工程清单自愈维护：先清理「零节点空壳」与「名单内零记忆工程」（豁免宿主当前活跃的
   * 合法工作区），再消除同名工程。幂等，可在插件启动与每次清单读取前安全重复调用。
   *
   * **有记忆的工程永远不会被这里清掉** —— 白名单只作用于空壳，详见 pruneEmptyProjects。
   * keepScope 传宿主当前工程 scope；isScopeAllowed 传宿主工作区白名单判定；
   * workspaceTitles 传宿主工作区标题集合（供存量数据「同名对齐」）。
   */
  public maintainProjects(options: ProjectPruneOptions = {}): ProjectMaintenance {
    return {
      purgedScopes: this.pruneEmptyProjects(options),
      renamed: this.normalizeDuplicateNames(),
    }
  }

  /**
   * 列出所有工程作用域：以「库里真实存在的记忆记录」为准（按 tree_type 去重聚合），
   * 并补上仅在登记表中存在、尚无记忆的已登记工程（含宿主当前工程）。
   *
   * `workspaceNames` 是宿主工作区白名单的「scope → 工作区标题」投影，用于给每条
   * 清单项带上 `workspaceName`，让看板能显示「工程名 [工作区名] (N条)」；传 null
   * 表示无从判定（宿主登记表不可读），此时 workspaceName 一律为 null。
   *
   * 注意：本方法只做聚合、不改数据，也**不做任何过滤** —— 过滤与归属补全由调用方
   * （server 的 GET /api/projects）负责，且必须以「有记忆的工程绝不隐藏」为前提。
   */
  public listProjects(workspaceNames: ReadonlyMap<string, string> | null = null): ProjectSummary[] {
    const rows = this.db
      .prepare(`
        SELECT tree_type AS scope,
               COUNT(*) AS node_count,
               SUM(CASE WHEN is_leaf = 1 THEN 1 ELSE 0 END) AS leaf_count,
               MAX(updated_at) AS updated_at
        FROM nodes
        WHERE tree_type <> 'global'
        GROUP BY tree_type
      `)
      .all() as Array<{ scope: string; node_count: number; leaf_count: number; updated_at: number }>

    const registry = this.db.prepare('SELECT scope, name, root FROM projects').all() as Array<{
      scope: string
      name: string
      root: string | null
    }>
    const registryMap = new Map(registry.map((r) => [r.scope, r]))

    const merged = new Map<string, ProjectSummary>()
    for (const row of rows) {
      const meta = registryMap.get(row.scope)
      merged.set(row.scope, {
        scope: row.scope,
        name: meta?.name || row.scope,
        root: meta?.root ?? null,
        workspaceName: workspaceNames?.get(row.scope) ?? null,
        nodeCount: Number(row.node_count ?? 0),
        leafCount: Number(row.leaf_count ?? 0),
        updatedAt: Number(row.updated_at ?? 0),
      })
    }
    for (const meta of registry) {
      if (merged.has(meta.scope)) continue
      merged.set(meta.scope, {
        scope: meta.scope,
        name: meta.name || meta.scope,
        root: meta.root ?? null,
        workspaceName: workspaceNames?.get(meta.scope) ?? null,
        nodeCount: 0,
        leafCount: 0,
        updatedAt: 0,
      })
    }

    return Array.from(merged.values()).sort((a, b) => {
      if (b.leafCount !== a.leafCount) return b.leafCount - a.leafCount
      return a.name.localeCompare(b.name)
    })
  }

  /**
   * 把「工程名或 scope 原文」解析为确定的 scope。
   * 依次尝试：scope 原文命中登记表 → scope 原文在 nodes 中存在 → 登记名匹配（忽略大小写）。
   * 解析不出来返回 null，由调用方决定 404 还是回退全量。
   */
  public findProjectScope(nameOrScope: string): string | null {
    const key = String(nameOrScope ?? '').trim()
    if (!key) return null

    const byScope = this.db.prepare('SELECT scope FROM projects WHERE scope = ?').get(key) as
      | { scope: string }
      | undefined
    if (byScope) return byScope.scope

    const inNodes = this.db.prepare('SELECT 1 AS ok FROM nodes WHERE tree_type = ? LIMIT 1').get(key)
    if (inNodes) return key

    const byName = this.db
      .prepare('SELECT scope FROM projects WHERE lower(name) = lower(?) ORDER BY updated_at DESC LIMIT 1')
      .get(key) as { scope: string } | undefined
    return byName ? byName.scope : null
  }

  /**
   * 人工剪枝：删除指定节点并级联移除其全部后代（沿 parent_id 外键链递归收敛），
   * 每行删除均经 trg_nodes_ad 触发器同步清理 FTS5 索引，杜绝孤立句柄残留。
   * P2-8：非法 id（非整数 / 非正数）直接返回 false —— 此前 Number('abc') 得到 NaN
   * 并被当作参数绑定，驱动抛错后被服务端转成 500，错误语义失真。校验先于驱动执行，
   * 与底层引擎对 NaN 的具体绑定策略无关。
   */
  public deleteNode(id: string): boolean {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false
    const result = this.db
      .prepare(`
        WITH RECURSIVE subtree(id) AS (
          SELECT id FROM nodes WHERE id = ?
          UNION ALL
          SELECT n.id FROM nodes n JOIN subtree s ON n.parent_id = s.id
        )
        DELETE FROM nodes WHERE id IN (SELECT id FROM subtree)
      `)
      .run(numericId)
    return result.changes > 0
  }

  /** 读取单个节点（编辑保存回显与服务端 404 判定共用） */
  public getNode(id: string): MemoryNode | null {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return null
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(numericId) as
      | Record<string, unknown>
      | undefined
    return row ? this.rowToNode(row) : null
  }

  /**
   * 向量索引重建的输入源：所有**可召回**的叶子节点。
   *
   * 与 `search()` 的口径严格对齐：`MERGED_EXCLUDED_SQL` 排除 pending / merged /
   * superseded —— 这四个状态本来就不进召回，给它们算 embedding 只会让
   * `node_vec` 里堆一堆永远不可能被命中的行。
   */
  public listLeafEmbeddingSources(): Array<{
    id: number
    tree_type: string
    path: string
    name: string
    content: string
    keywords: string
    tags: string
    scope: string
    char_id: string
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, tree_type, path, name, COALESCE(content, '') AS content,
                COALESCE(keywords, '') AS keywords, COALESCE(tags, '') AS tags,
                scope, char_id
         FROM nodes n
         WHERE n.is_leaf = 1 AND ${MERGED_EXCLUDED_SQL}`,
      )
      .all() as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: Number(row.id),
      tree_type: String(row.tree_type),
      path: String(row.path),
      name: String(row.name),
      content: String(row.content),
      keywords: String(row.keywords),
      tags: String(row.tags),
      scope: String(row.scope ?? ''),
      char_id: String(row.char_id ?? ''),
    }))
  }

  /**
   * 混合召回用：按 id 批量取节点（向量通道只给出 id 与余弦分，正文仍从 nodes 读）。
   *
   * 分区/角色过滤在这里做，而不是在向量侧做：`node_vec` 只存 id / tree_type，
   * 过滤口径必须与 FTS 路径的 `appendPartitionFilter` 完全一致，否则同一条查询
   * 会在两条通道上看到不同的可见集（这是最容易被忽略的越权/漏召回归）。
   */
  public getNodesByIds(
    ids: number[],
    options: { partitions?: string[]; charId?: string } = {},
  ): MemoryNode[] {
    const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))]
    if (unique.length === 0) return []
    const partitions = options.partitions && options.partitions.length > 0 ? new Set(options.partitions) : null
    const charId = String(options.charId ?? '')
    const stmt = this.db.prepare(
      `SELECT * FROM nodes n WHERE n.id = ? AND ${MERGED_EXCLUDED_SQL}`,
    )
    const out: MemoryNode[] = []
    for (const id of unique) {
      const row = stmt.get(id) as Record<string, unknown> | undefined
      if (!row) continue
      const node = this.rowToNode(row)
      if (partitions && !partitions.has(node.scope)) continue
      if (charId && node.char_id !== '' && node.char_id !== charId) continue
      out.push(node)
    }
    return out
  }

  /**
   * 在线编辑记忆节点（看板详情抽屉「保存」入口）。
   * 支持 title（标题）、content（正文）与 path（目录迁移）的任意组合；
   * 更新语句命中 trg_nodes_au 触发器，FTS5 分词索引自动同步重建。
   * 目录迁移时同步修正全部后代节点的物化路径前缀，并剪枝遗留的空目录链。
   * 返回更新后的完整节点；目标 id 不存在返回 null；同目录同名冲突抛 Error。
   */
  public updateNode(
    id: string,
    patch: { title?: string; content?: string; path?: string },
  ): MemoryNode | null {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return null
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(numericId) as
      | Record<string, unknown>
      | undefined
    if (!row) return null
    const current = this.rowToNode(row)

    const newName = patch.title !== undefined ? sanitizeManualName(patch.title) : current.name
    if (!newName) throw new Error('记忆标题不能为空')
    const newContent = patch.content !== undefined ? String(patch.content ?? '').trim() : current.content
    if (current.is_leaf === 1 && String(newContent ?? '').trim() === '') {
      throw new Error('记忆正文不能为空')
    }

    let targetPath = current.path
    let targetParentId: string | null = current.parent_id
    const originalPath = current.path
    const originalParentId = current.parent_id

    if (patch.path !== undefined) {
      const segments = parsePathSegments(patch.path)
      const fallbackSegments = segments.length > 0 ? segments : ['未分类']
      let parentId: number | null = null
      let fullPath = ''
      for (const seg of fallbackSegments) {
        fullPath += `/${seg}`
        parentId = this.ensureDirectory(current.tree_type, parentId, `${fullPath}/`, seg)
      }
      targetPath = `${fullPath}/`
      targetParentId = parentId == null ? null : String(parentId)
    }

    // P1-7 事务包裹：「更新自身 → 重写后代 path → 剪枝空目录」三步必须在同一
    // 原子单元内完成，中途失败/断电由事务回滚兜底，物化路径链不再可能断裂。
    return this.withTransaction(() => {
      // UNIQUE(tree_type, path, name) 冲突前置显式检查，给出可读错误而非 SQLite 原生报错
      const conflict = this.db
        .prepare('SELECT id FROM nodes WHERE tree_type = ? AND path = ? AND name = ? AND id <> ?')
        .get(current.tree_type, targetPath, newName, numericId) as { id: number } | undefined
      if (conflict) throw new Error('同目录下已存在同名记忆，请换一个标题')

      this.db
        .prepare('UPDATE nodes SET parent_id = ?, path = ?, name = ?, content = ?, updated_at = ? WHERE id = ?')
        .run(
          targetParentId == null ? null : Number(targetParentId),
          targetPath,
          newName,
          newContent,
          Date.now(),
          numericId,
        )

      // 目录迁移：沿旧物化路径前缀重写全部后代节点（FTS 由触发器自动重索引）
      if (targetPath !== originalPath) {
        this.db
          .prepare(
            `UPDATE nodes SET path = ? || substr(path, ?)
             WHERE tree_type = ? AND path LIKE ? ESCAPE '\\' AND id <> ?`,
          )
          .run(
            targetPath,
            originalPath.length + 1,
            current.tree_type,
            `${escapeLikePattern(originalPath)}%`,
            numericId,
          )
        // 旧目录链空壳剪枝（自原父节点向上逐层收敛，仅删除零子代的目录）
        this.pruneEmptyDirectoryChain(originalParentId)
      }

      const updated = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(numericId) as Record<string, unknown>
      return this.rowToNode(updated)
    })
  }

  /** 自底向上剪枝零子代目录链：迁移 / 重命名遗留的空目录逐层收敛删除 */
  private pruneEmptyDirectoryChain(parentId: string | null): void {
    let cursor: string | null = parentId
    while (cursor !== null) {
      const row = this.db.prepare('SELECT id, parent_id, is_leaf FROM nodes WHERE id = ?').get(Number(cursor)) as
        | { id: number; parent_id: number | null; is_leaf: number }
        | undefined
      if (!row || Number(row.is_leaf) === 1) break
      const hasChild = this.db.prepare('SELECT 1 AS ok FROM nodes WHERE parent_id = ? LIMIT 1').get(row.id)
      if (hasChild) break
      this.db.prepare('DELETE FROM nodes WHERE id = ?').run(row.id)
      cursor = row.parent_id == null ? null : String(row.parent_id)
    }
  }

  /**
   * M1 待确认区审核：把节点状态在 confirmed / pending 之间切换（看板「确认 /
   * 拒绝」入口），语义校验不通过的沉淀条目经用户确认后重新进入召回。
   * 非法状态值与不存在的 id 返回 false（→ 服务端 400 / 404 语义）。
   */
  public setStatus(id: string, status: string): boolean {
    if (status !== 'confirmed' && status !== 'pending') return false
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false
    const result = this.db
      .prepare('UPDATE nodes SET status = ? WHERE id = ?')
      .run(status, numericId)
    return result.changes > 0
  }

  /**
   * 自动淘汰：旧结论被新结论推翻时，不再进「待确认区」等人审，而是直接退出召回。
   *
   * 语义与归并（merged）区分开：merged 是「多条合成一条摘要」，superseded 是
   * 「这一条被那一条取代」。两者都保留原文、看板可见，`merged_into` 记录取代者 id，
   * 因此可以逐条 `restoreSuperseded` 回滚，不需要人工审核环节。
   *
   * 自我取代、跨树取代、id 非法一律拒绝（返回 false），避免把记忆写成环或串树。
   */
  public supersede(oldId: string, newId: string, reason?: string): boolean {
    const oldNumeric = Number(oldId)
    const newNumeric = Number(newId)
    if (!Number.isInteger(oldNumeric) || oldNumeric <= 0) return false
    if (!Number.isInteger(newNumeric) || newNumeric <= 0) return false
    if (oldNumeric === newNumeric) return false
    const oldNode = this.db.prepare('SELECT tree_type, status FROM nodes WHERE id = ?').get(oldNumeric) as
      | { tree_type: string; status: string }
      | undefined
    const newNode = this.db.prepare('SELECT tree_type FROM nodes WHERE id = ?').get(newNumeric) as
      | { tree_type: string }
      | undefined
    if (oldNode === undefined || newNode === undefined) return false
    if (oldNode.tree_type !== newNode.tree_type) return false
    if (oldNode.status === 'merged' || oldNode.status === 'superseded') return false
    this.db
      .prepare("UPDATE nodes SET status = 'superseded', merged_into = ?, updated_at = ? WHERE id = ?")
      .run(newNumeric, Date.now(), oldNumeric)
    if (reason !== undefined && reason.trim()) {
      this.db
        .prepare('INSERT INTO merges (tree_type, summary_node_id, source_ids, summary, created_at, reverted_at) VALUES (?,?,?,?,?,NULL)')
        .run(oldNode.tree_type, newNumeric, JSON.stringify([oldNumeric]), reason.trim(), Date.now())
    }
    return true
  }

  /** 撤销自动淘汰：恢复 confirmed 与召回资格（`merges` 审计行同时标记已回滚） */
  public restoreSuperseded(id: string): boolean {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false
    const row = this.db.prepare('SELECT status, merged_into FROM nodes WHERE id = ?').get(numericId) as
      | { status: string; merged_into: number | null }
      | undefined
    if (row === undefined || row.status !== 'superseded') return false
    this.db.prepare("UPDATE nodes SET status = 'confirmed', merged_into = NULL, updated_at = ? WHERE id = ?").run(Date.now(), numericId)
    this.db
      .prepare("UPDATE merges SET reverted_at = ? WHERE reverted_at IS NULL AND source_ids = ?")
      .run(Date.now(), JSON.stringify([numericId]))
    return true
  }

  /**
   * 召回强化：命中的记忆叶子断言计数 +1（记忆被检索调用即视为被强化）。
   * 供召回引擎在最终命中集合上调用；非法 id 自动过滤，全非法输入零开销返回。
   */
  public reinforceByIds(ids: Array<string | number>): void {
    const numericIds = [...new Set(ids.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))]
    if (numericIds.length === 0) return
    const placeholders = numericIds.map(() => '?').join(', ')
    this.db
      .prepare(`UPDATE nodes SET reinforce_count = reinforce_count + 1, updated_at = ? WHERE id IN (${placeholders})`)
      .run(Date.now(), ...numericIds)
  }

  /**
   * 注入指示器刷新（行为检测取证用，**全库唯一写入点**）。
   *
   * 为什么需要它：`reinforce_count` 虽是「读取面写副作用」，却同时被
   * `upsertNode` 的 ON CONFLICT 重沉淀分支、`extractor` 的近似去重强化
   * （两者都 +1）以及 `decayStaleReinforce`（减半）改写，因此**增减都不能
   * 单独归因于注入**，用它判定会出现假阳性与假阴性。
   *
   * 本方法只做一件事：把「该叶子断言此刻被真实召回并注入系统提示词切片」这一
   * 事实写成一个**单调、只增不减**的时间戳。判定方式因此从「增量比较」变成
   * 「是否晚于某个时刻」，对衰减、重沉淀、去重强化全都免疫。
   *
   * 仅接受 `is_leaf = 1` 的行（目录节点不进召回，也不该留下注入痕迹）；
   * 真值取 `max(现值, now)`，保证即使系统时钟回拨也不会退化为非单调。
   *
   * @param ids 命中的叶子节点 id（允许混入非法值，自动过滤）
   * @returns 实际刷新的行数
   */
  public markInjected(ids: Array<string | number>): number {
    const numericIds = [...new Set(ids.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))]
    if (numericIds.length === 0) return 0
    const placeholders = numericIds.map(() => '?').join(', ')
    const result = this.db
      .prepare(
        `UPDATE nodes SET last_injected_at = MAX(last_injected_at, ?)
         WHERE is_leaf = 1 AND id IN (${placeholders})`,
      )
      .run(Date.now(), ...numericIds)
    return result.changes
  }

  /**
   * M3 强化衰减：长期未被命中（updated_at 早于衰减窗口）的叶子记忆
   * reinforce_count 减半（下限 1）。updated_at 由召回强化与沉淀写入共同刷新，
   * 因此该条件等价于「超过衰减窗口没有任何触碰」。返回受影响行数。
   */
  public decayStaleReinforce(olderThanMs: number): number {
    const cutoff = Date.now() - olderThanMs
    const result = this.db
      .prepare(`
        UPDATE nodes
        SET reinforce_count = MAX(1, CAST(reinforce_count / 2 AS INTEGER))
        WHERE is_leaf = 1 AND reinforce_count > 1 AND updated_at < ?
      `)
      .run(cutoff)
    return result.changes
  }

  /**
   * M3 矛盾检测批量取数：取指定时间点之后入库的 auto 来源、confirmed 状态的
   * 记忆叶子（compaction 的「本批新记忆」）。
   */
  public listLeavesCreatedSince(sinceTs: number, limit = 10): MemoryNode[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM nodes
        WHERE is_leaf = 1 AND source = 'auto' AND status = 'confirmed' AND created_at >= ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(sinceTs, limit) as Array<Record<string, unknown>>
    return rows.map((row) => this.rowToNode(row))
  }

  /**
   * 归并候选全集（跨所有树）：只取「可折叠」的叶子 —— 已确认、未 pin、未折叠、内容非空。
   * 折叠状态由 status='merged' 表达，因此这里用 `merged_into IS NULL` 之外还要排 status。
   */
  public listMergeCandidates(): MergeCandidate[] {
    const rows = this.db
      .prepare(`
        SELECT id, tree_type, path, name, content, keywords FROM nodes
        WHERE is_leaf = 1
          AND status = 'confirmed'
          AND merged_into IS NULL
          AND is_pinned = 0
          AND content IS NOT NULL AND content <> ''
        ORDER BY tree_type ASC, path ASC, name ASC
      `)
      .all() as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: String(row.id),
      tree_type: String(row.tree_type),
      path: String(row.path),
      name: String(row.name),
      content: String(row.content),
      keywords: row.keywords == null ? '' : String(row.keywords),
    }))
  }

  /** 某棵树已存在的全部路径（去重），供提炼期做路径归一，避免继续制造近义路径 */
  public listDistinctPaths(treeType: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT path FROM nodes WHERE tree_type = ? ORDER BY path ASC')
      .all(treeType) as Array<{ path: string }>
    return rows.map((row) => String(row.path))
  }

  /** 归并审计记录（按时间倒序）；reverted_at 非空表示该次归并已被撤销 */
  public listMergeRecords(limit = 20): Array<{
    id: number
    tree_type: string
    summary_node_id: number
    source_ids: string[]
    summary: string
    created_at: number
    reverted_at: number | null
  }> {
    const rows = this.db
      .prepare('SELECT * FROM merges ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.trunc(limit))) as Array<Record<string, unknown>>
    return rows.map((row) => {
      let ids: string[] = []
      try {
        const parsed: unknown = JSON.parse(String(row.source_ids ?? '[]'))
        if (Array.isArray(parsed)) ids = parsed.map((id) => String(id))
      } catch {
        ids = []
      }
      return {
        id: Number(row.id),
        tree_type: String(row.tree_type),
        summary_node_id: Number(row.summary_node_id),
        source_ids: ids,
        summary: String(row.summary ?? ''),
        created_at: Number(row.created_at ?? 0),
        reverted_at: row.reverted_at == null ? null : Number(row.reverted_at),
      }
    })
  }

  /**
   * 执行一次归并（父子结构）：
   *   1. 校验全部来源 id 都是「同树、已确认、未折叠、未 pin」的叶子 —— 任一不满足则整次放弃；
   *   2. 插入父节点（is_leaf=1，正常参与召回），路径取簇内公共路径；
   *   3. 来源叶子置 status='merged' + merged_into=父节点 id（原文保留，退出召回）；
   *   4. 写 merges 审计行。
   * 全程单事务：不允许「父节点已建、来源未折叠」的中间态。
   */
  public applyMerge(input: {
    treeType: string
    path: string
    name: string
    summary: string
    keywords: string
    sourceIds: string[]
    reinforceCount?: number
  }): MergeRecord | null {
    const ids = [...new Set(input.sourceIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))]
    if (ids.length < 2) return null
    const summary = String(input.summary ?? '').trim()
    if (summary.length < 4) return null

    const placeholders = ids.map(() => '?').join(', ')
    const rows = this.db
      .prepare(
        `SELECT id, tree_type, status, merged_into, is_pinned, is_leaf FROM nodes WHERE id IN (${placeholders})`,
      )
      .all(...ids) as Array<Record<string, unknown>>
    if (rows.length !== ids.length) return null
    for (const row of rows) {
      if (String(row.tree_type) !== input.treeType) return null
      if (String(row.status) !== 'confirmed') return null
      if (Number(row.is_leaf) !== 1) return null
      if (Number(row.is_pinned) !== 0) return null
      if (row.merged_into != null) return null
    }

    const now = Date.now()
    const parentPath = normalizeTreePath(input.path)
    const reinforce = Math.max(1, Math.trunc(input.reinforceCount ?? ids.length))

    return this.withTransaction(() => {
      // 目录链先落地（复用既有目录行），父节点挂到链尾 —— 与看板树渲染的
      // parent_id 契约保持一致，避免摘要节点成为「路径在树上、节点却无父」的孤儿。
      let parentId: number | null = null
      let walked = ''
      for (const seg of parsePathSegments(parentPath)) {
        walked += `/${seg}`
        parentId = this.ensureDirectory(input.treeType, parentId, `${walked}/`, seg, 'auto')
      }

      // 同名同路径冲突（父节点名与既有叶子撞名）时追加序号，绝不覆盖既有记忆
      let name = String(input.name ?? '').trim() || '归并摘要'
      const exists = this.db.prepare('SELECT 1 FROM nodes WHERE tree_type = ? AND path = ? AND name = ?')
      let suffix = 1
      while (exists.get(input.treeType, parentPath, name) !== undefined) {
        suffix += 1
        name = `${String(input.name ?? '归并摘要').trim() || '归并摘要'}（归并${suffix}）`
        if (suffix > 50) return null
      }

      const inserted = this.db
        .prepare(`
          INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?, 0, 'auto', 'confirmed', ?, ?)
        `)
        .run(input.treeType, parentId, parentPath, name, summary, input.keywords ?? '', reinforce, now, now)
      const summaryNodeId = Number(inserted.lastInsertRowid)

      const fold = this.db.prepare("UPDATE nodes SET status = 'merged', merged_into = ?, updated_at = ? WHERE id = ?")
      for (const id of ids) fold.run(summaryNodeId, now, id)

      const mergeInsert = this.db
        .prepare(
          'INSERT INTO merges (tree_type, summary_node_id, source_ids, summary, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(input.treeType, summaryNodeId, JSON.stringify(ids), summary, now)

      return {
        mergeId: Number(mergeInsert.lastInsertRowid),
        summaryNodeId: String(summaryNodeId),
        sourceIds: ids.map((id) => String(id)),
        summary,
      }
    })
  }

  /**
   * 撤销一次归并：来源叶子恢复 confirmed、解除 merged_into，父节点删除（含 FTS 行，
   * 由 AFTER DELETE 触发器维护）。merges 行保留并写 reverted_at 作为审计痕迹。
   * @returns 恢复的叶子数；记录不存在 / 已撤销过时返回 null
   */
  public revertMerge(mergeId: number): { restored: number; removedSummary: boolean } | null {
    const id = Number(mergeId)
    if (!Number.isInteger(id) || id <= 0) return null
    const record = this.db.prepare('SELECT * FROM merges WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    if (record === undefined || record.reverted_at != null) return null

    let sourceIds: number[] = []
    try {
      const parsed: unknown = JSON.parse(String(record.source_ids ?? '[]'))
      if (Array.isArray(parsed)) sourceIds = parsed.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
    } catch {
      sourceIds = []
    }
    const summaryNodeId = Number(record.summary_node_id)
    const now = Date.now()

    return this.withTransaction(() => {
      const restore = this.db.prepare(
        "UPDATE nodes SET status = 'confirmed', merged_into = NULL, updated_at = ? WHERE id = ? AND status = 'merged'",
      )
      let restored = 0
      for (const sid of sourceIds) {
        const result = restore.run(now, sid)
        restored += Number(result.changes ?? 0)
      }
      const removed = this.db.prepare('DELETE FROM nodes WHERE id = ?').run(summaryNodeId)
      this.db.prepare('UPDATE merges SET reverted_at = ? WHERE id = ?').run(now, id)
      return { restored, removedSummary: Number(removed.changes ?? 0) > 0 }
    })
  }

  /**
   * 自动进化 · 目录层归并：同一父目录下、名字近义的两个目录合成一个。
   *
   * 为什么需要：记忆沉淀时路径由模型给出，同一主题会被切成 `/部署运维/` 与
   * `/运维部署/`、`/配置/` 与 `/配置规约/` 这样的近义兄弟目录，树越用越散。
   * 归并只是**改挂父节点 + 重写子树路径**，不动任何 content，也不产生新节点，
   * 因此零 LLM 成本、可重复执行、随时可由用户手工再拆开。
   *
   * 冲突处理：目标目录下已存在同名子目录时跳过该对，避免把两棵同名子树叠在一起
   * 触发 `UNIQUE (tree_type, path, name)`。
   */
  public mergeSimilarDirectories(floor = 0.55): { mergedDirs: number; movedNodes: number } {
    interface DirRow {
      id: number
      tree_type: string
      parent_id: number | null
      path: string
      name: string
    }
    const dirs = this.db
      .prepare('SELECT id, tree_type, parent_id, path, name FROM nodes WHERE is_leaf = 0')
      .all() as unknown as DirRow[]
    if (dirs.length === 0) return { mergedDirs: 0, movedNodes: 0 }

    const groups = new Map<string, DirRow[]>()
    for (const dir of dirs) {
      const key = `${dir.tree_type}\u0000${dir.parent_id ?? 'root'}`
      const list = groups.get(key)
      if (list === undefined) groups.set(key, [dir])
      else list.push(dir)
    }

    const countUnder = this.db.prepare(
      "SELECT COUNT(*) AS n FROM nodes WHERE tree_type = ? AND path LIKE ? || '%'",
    )
    const sizeOf = (dir: DirRow): number =>
      Number((countUnder.get(dir.tree_type, dir.path) as { n: number } | undefined)?.n ?? 0)

    let mergedDirs = 0
    let movedNodes = 0
    for (const list of groups.values()) {
      if (list.length < 2) continue
      const ordered = [...list].sort((a, b) => sizeOf(b) - sizeOf(a) || a.id - b.id)
      const consumed = new Set<number>()
      for (let i = 0; i < ordered.length; i++) {
        const target = ordered[i]
        if (consumed.has(target.id)) continue
        for (let j = i + 1; j < ordered.length; j++) {
          const source = ordered[j]
          if (consumed.has(source.id)) continue
          if (segmentDice(target.name, source.name) < floor) continue
          const clash = this.db
            .prepare('SELECT 1 AS ok FROM nodes WHERE tree_type = ? AND path = ? AND name = ? AND is_leaf = 0')
            .get(target.tree_type, target.path, source.name)
          if (clash !== undefined) continue

          // 把 source 子树整体重挂到 target.path 下：路径前缀替换即可。
          // 注意叶子节点的 path 就是「所在目录」的路径（与目录节点同值），
          // 所以这里必须做**前缀替换**而不是拼接 source 名字，否则会拼出
          // `/部署运维/部署与运维/` 这种指向已删除目录的悬空路径。
          const oldPrefix = source.path
          const newPrefix = target.path
          const moved = this.db
            .prepare(
              'UPDATE nodes SET path = ? || substr(path, ?) WHERE tree_type = ? AND path LIKE ? || \'%\'',
            )
            .run(newPrefix, oldPrefix.length + 1, source.tree_type, oldPrefix)
          this.db
            .prepare('UPDATE nodes SET parent_id = ? WHERE tree_type = ? AND parent_id = ?')
            .run(target.id, source.tree_type, source.id)
          this.db.prepare('DELETE FROM nodes WHERE id = ?').run(source.id)
          consumed.add(source.id)
          mergedDirs += 1
          movedNodes += Number(moved.changes ?? 0)
        }
      }
    }
    return { mergedDirs, movedNodes }
  }

  public close(): void {
    if (this.db.open) this.db.close()
  }

  private rowToNode(row: Record<string, unknown>): MemoryNode {
    return {
      id: String(row.id),
      tree_type: String(row.tree_type),
      parent_id: row.parent_id == null ? null : String(row.parent_id),
      path: String(row.path),
      name: String(row.name),
      is_leaf: Number(row.is_leaf ?? 0),
      content: row.content == null ? null : String(row.content),
      keywords: row.keywords == null ? null : String(row.keywords),
      // 旧副本 / 未迁移库读不到这三列时回落到「从路径推导」的分区身份，
      // 而不是空串：空 scope 会让分区过滤把整行悄悄排除，看起来像「记忆丢了」。
      scope: (() => {
        const explicit = String(row.scope ?? '').trim()
        if (explicit) return explicit
        return derivePartition({
          treeType: String(row.tree_type ?? ''),
          dirPath: String(row.path ?? ''),
          name: String(row.name ?? ''),
        }).scope
      })(),
      char_id: (() => {
        const explicit = normalizeCharId(row.char_id)
        if (explicit) return explicit
        return derivePartition({
          treeType: String(row.tree_type ?? ''),
          dirPath: String(row.path ?? ''),
          name: String(row.name ?? ''),
        }).charId
      })(),
      tags: row.tags == null ? null : String(row.tags),
      reinforce_count: Number(row.reinforce_count ?? 0),
      is_pinned: Number(row.is_pinned ?? 0),
      source: String(row.source ?? 'manual'),
      status: String(row.status ?? 'confirmed'),
      // 缺省 0 而非 Date.now()：读不到该列（旧库/旧副本）时必须表现为「未观测到注入」，
      // 绝不能凭空造出一个「刚刚注入过」的时间戳 —— 那会让检测器误判注入生效。
      last_injected_at: Number(row.last_injected_at ?? 0),
      merged_into: row.merged_into == null ? null : Number(row.merged_into),
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    }
  }
}
