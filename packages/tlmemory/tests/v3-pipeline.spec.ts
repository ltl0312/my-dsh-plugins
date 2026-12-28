import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryDB, normalizedContentHash } from '../src/core/db.js'
import { RetireJournal } from '../src/core/lifecycle/retire-journal.js'
import { seedGitLog } from '../src/core/lifecycle/seed.js'
import { MarkdownStore } from '../src/core/markdown-store.js'
import { runCompaction } from '../src/core/pipeline/compactor.js'
import { MemoryConsolidatorV3 } from '../src/core/pipeline/consolidator.js'
import { buildL1SystemPrompt, runL1Distill } from '../src/core/pipeline/l1.js'
import { getL2PendingCount, l2PersonaSignalKey, runL2Scenes } from '../src/core/pipeline/l2.js'
import { runL3Persona } from '../src/core/pipeline/l3.js'
import {
  LlmClient,
  computeEffectiveMaxTokens,
  extractJsonPayload,
  isDegenerateRepetition,
  type LlmRouteConfig,
} from '../src/core/pipeline/llm-client.js'
import { ROUTE_HEALTH_TTL_MS, RouteHealthStore, routeHealthKey } from '../src/core/pipeline/route-health.js'
import { TriggerController } from '../src/core/pipeline/trigger.js'
import type { ReflectLlmClient } from '../src/core/reflect.js'
import * as searchMod from '../src/core/search.js'

const openDbs: MemoryDB[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeDb(): MemoryDB {
  const db = new MemoryDB(':memory:')
  openDbs.push(db)
  return db
}

function initTempGitRepo(): { dir: string; head: string } {
  const dir = makeTempDir('tlmem-gitlog-')
  const git = (args: string[]) =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()

  git(['init'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test User'])
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8')
  git(['add', 'README.md'])
  git(['commit', '-m', 'chore: initial commit'])
  const head = git(['rev-parse', 'HEAD'])
  return { dir, head }
}

afterEach(() => {
  vi.restoreAllMocks()
  while (openDbs.length > 0) openDbs.pop()?.close()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

describe('LlmClient', () => {
  it('is structurally compatible with ReflectLlmClient', () => {
    const client = new LlmClient({ distillChain: [] })
    const asReflect: ReflectLlmClient = client
    expect(typeof asReflect.complete).toBe('function')
  })

  it('gives each route its full timeoutMs independently', async () => {
    const db = makeDb()
    const started: string[] = []
    const hostCb = vi.fn(async (req: { route: LlmRouteConfig; signal: AbortSignal }) => {
      started.push(req.route.model ?? 'unknown')
      if (req.route.model === 'slow-route') {
        await new Promise<void>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('should have aborted')), 500)
          req.signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new DOMException('aborted', 'AbortError'))
          })
        })
      }
      // Second route takes ~35ms, which would fail if route 1's 45ms deadline were shared.
      await new Promise((resolve) => setTimeout(resolve, 35))
      return { text: '{"ok":true}', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } }
    })

    const client = new LlmClient({
      db,
      hostLlmCallback: hostCb,
      distillChain: [
        { kind: 'dsh', provider: 'p1', model: 'slow-route', timeoutMs: 45 },
        { kind: 'dsh', provider: 'p2', model: 'healthy-route', timeoutMs: 200 },
      ],
    })

    const res = await client.complete({
      layer: 'l1',
      system: 'sys',
      prompt: 'hi',
      bankId: 'repo:abc',
      harness: 'codex',
    })

    expect(started).toEqual(['slow-route', 'healthy-route'])
    expect(res.text).toBe('{"ok":true}')
    expect(res.model).toBe('healthy-route')
    expect(res.attempts).toBe(2)

    const summary = db.getCostSummary()
    expect(summary.totalCalls).toBe(1)
    expect(summary.inputTokens).toBe(12)
    expect(summary.outputTokens).toBe(8)
    expect(summary.totalTokens).toBe(20)
    expect(summary.byModel['healthy-route']?.calls).toBe(1)
    expect(summary.byKind.l1?.calls).toBe(1)
  })

  it('retries next route on 0-char and degenerate repeated outputs', async () => {
    const db = makeDb()
    const responses = ['   ', 'abc'.repeat(30), 'valid synthesized answer']
    let callIdx = 0
    const client = new LlmClient({
      db,
      hostLlmCallback: async () => responses[callIdx++] ?? '',
      layerRoutes: {
        l1: [
          { kind: 'dsh', provider: 'p1', model: 'empty-model' },
          { kind: 'dsh', provider: 'p2', model: 'loop-model' },
        ],
      },
      distillChain: [{ kind: 'dsh', provider: 'p3', model: 'good-model' }],
    })

    const res = await client.complete({ layer: 'l1', system: 's', prompt: 'p' })
    expect(callIdx).toBe(3)
    expect(res.text).toBe('valid synthesized answer')
    expect(res.model).toBe('good-model')
    expect(res.attempts).toBe(3)
    expect(isDegenerateRepetition('abc'.repeat(30))).toBe(true)
    expect(isDegenerateRepetition('normal output with varied words and structure')).toBe(false)
  })

  it('multiplies max_tokens by 4 for high/xhigh/max reasoningEffort and redacts apiKey on error', async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    const secretKey = 'sk-supersecretkey1234567890abcdef'
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')))
      if (capturedBodies.length === 1) {
        return new Response(`bad key ${secretKey}`, { status: 401 })
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'done' } }],
          usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const db = makeDb()
    const warnings: string[] = []
    const client = new LlmClient({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
      logger: { warn: (msg) => warnings.push(msg) },
      distillChain: [
        {
          kind: 'openai-compat',
          provider: 'bad',
          model: 'm1',
          baseUrl: 'https://example.invalid/v1',
          apiKey: secretKey,
          maxTokens: 500,
          reasoningEffort: 'high',
        },
        {
          kind: 'openai-compat',
          provider: 'good',
          model: 'm2',
          baseUrl: 'https://example.invalid/v1',
          apiKey: secretKey,
          maxTokens: 500,
          reasoningEffort: 'xhigh',
        },
      ],
    })

    const res = await client.complete({ layer: 'l2', system: 'sys', prompt: 'prompt' })
    expect(res.text).toBe('done')
    expect(capturedBodies[0]?.max_tokens).toBe(2000)
    expect(capturedBodies[1]?.max_tokens).toBe(2000)
    expect(computeEffectiveMaxTokens(500, 'max')).toBe(2000)
    expect(computeEffectiveMaxTokens(500, 'medium')).toBe(500)
    expect(warnings.join('\n')).not.toContain(secretKey)
    expect(db.getCostSummary().totalTokens).toBe(125)
  })

  it('extracts JSON payloads from fenced prose and ignores non-JSON prefixes', () => {
    const raw = 'Sure! [step 1]\n```json\n{"memories":[{"name":"a","content":"b"}]}\n```\nDone.'
    expect(extractJsonPayload(raw)).toBe('{"memories":[{"name":"a","content":"b"}]}')
  })
})

describe('RouteHealthStore', () => {
  it('shrinks monotonically and ignores records older than 7 days', () => {
    const dir = makeTempDir('tlmem-rh-')
    const file = path.join(dir, 'route-health.json')
    let now = 1_700_000_000_000
    const key = routeHealthKey('OpenAI', 'GPT-5')
    const store = new RouteHealthStore(file, { now: () => now })

    expect(store.getLastGoodChunkChars(key, 12_000)).toBe(12_000)
    expect(store.recordSuccess(key, 10_000)).toBe(10_000)
    expect(store.recordSuccess(key, 4_000)).toBe(4_000)
    // Larger success must NOT grow lastGoodChunkChars back up.
    expect(store.recordSuccess(key, 8_000)).toBe(4_000)
    expect(store.recordFailure(key, 4_000, 0.5, 'timeout')).toBe(2_000)

    const reloaded = new RouteHealthStore(file, { now: () => now })
    expect(reloaded.getLastGoodChunkChars(key, 12_000)).toBe(2_000)

    // Advance past 7-day TTL: stale record is ignored.
    now += ROUTE_HEALTH_TTL_MS + 1_000
    expect(reloaded.get(key)).toBeNull()
    expect(reloaded.getLastGoodChunkChars(key, 12_000)).toBe(12_000)
    expect(reloaded.recordSuccess(key, 9_000)).toBe(9_000)
  })
})

describe('TriggerController', () => {
  it('progresses warmup 1 -> 2 -> 4 -> 6 -> 0 and backs off 60s -> 120s -> ... -> 1800s', () => {
    const ctrl = new TriggerController({ minMessages: 6, idleFlushMs: 300_000 })
    const expectedThresholds = [1, 2, 4, 6, 0]
    let now = 1_000_000

    for (const threshold of expectedThresholds) {
      expect(ctrl.currentThreshold()).toBe(threshold)
      if (threshold > 0) {
        for (let i = 0; i < threshold - 1; i++) {
          ctrl.recordMessage(now)
          expect(ctrl.shouldTrigger(now).trigger).toBe(false)
        }
        ctrl.recordMessage(now)
        expect(ctrl.shouldTrigger(now)).toEqual({ trigger: true, reason: 'warmup' })
        ctrl.recordSuccess(now)
      } else {
        ctrl.recordMessage(now)
        expect(ctrl.shouldTrigger(now).trigger).toBe(false)
        expect(ctrl.shouldTrigger(now + 299_999).trigger).toBe(false)
        expect(ctrl.shouldTrigger(now + 300_000)).toEqual({ trigger: true, reason: 'idle' })
      }
    }

    const expectedBackoffs = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]
    for (const delay of expectedBackoffs) {
      expect(ctrl.recordFailure(now)).toBe(delay)
      expect(ctrl.shouldTrigger(now + delay - 1)).toEqual({ trigger: false, reason: 'backoff' })
      now += delay
    }
    expect(ctrl.shouldTrigger(now).trigger).toBe(true)
  })
})

describe('runL1Distill, runL2Scenes, runL3Persona', () => {
  it('excludes external_fact from the L1 extract prompt enum', () => {
    const prompt = buildL1SystemPrompt()
    expect(prompt).not.toContain('external_fact')
    expect(prompt).toContain('project_architecture')
  })

  it('commits chunk 1 when chunk 2 fails, redacts secrets before LLM, skips tombstones, and dedups with forDedup: true', async () => {
    const db = makeDb()
    const dir = makeTempDir('tlmem-l1-')
    const journal = new RetireJournal(path.join(dir, 'retire-journal.json'))
    const tombstonedContent = 'Never enable legacy sync mode in production'
    journal.append({ contentHash: normalizedContentHash(tombstonedContent), reason: 'manual' })

    const existingOld = db.upsertByExtKey({
      extKey: 'existing-old',
      bankId: 'repo:one',
      scope: 'work',
      family: 'work',
      memType: 'project_rule',
      name: 'Use pnpm exclusively',
      content: 'Always use pnpm exclusively in this repository',
      source: 'auto',
    })
    expect(existingOld.id).toBeTruthy()

    const spyHybrid = vi.spyOn(searchMod, 'hybridSearch')
    const seenPrompts: string[] = []
    let llmCall = 0
    const secret = 'sk-proj-abc123456789012345678901234567890'

    const res = await runL1Distill(
      {
        db,
        retireJournal: journal,
        routeHealth: new RouteHealthStore(path.join(dir, 'rh.json')),
        llm: {
          complete: async (req) => {
            seenPrompts.push(req.prompt)
            llmCall += 1
            if (llmCall === 1) {
              return {
                text: JSON.stringify({
                  memories: [
                    {
                      name: 'SQLite Driver Rule',
                      mem_type: 'project_rule',
                      scene: 'storage',
                      content: 'Use node:sqlite via sqlite.ts exclusively',
                      keywords: ['sqlite', 'storage'],
                    },
                    {
                      name: 'Retired Rule',
                      mem_type: 'project_rule',
                      scene: 'sync',
                      content: tombstonedContent,
                      keywords: ['sync'],
                    },
                    {
                      name: 'Duplicate Rule',
                      mem_type: 'project_rule',
                      scene: 'tooling',
                      content: 'Always use pnpm exclusively in this repository',
                      keywords: ['pnpm'],
                    },
                    {
                      name: 'External Fact Should Skip',
                      mem_type: 'external_fact',
                      scene: 'import',
                      content: 'Do not accept external_fact from LLM output',
                      keywords: ['external'],
                    },
                  ],
                }),
                attempts: 1,
              }
            }
            throw new Error('chunk 2 route failure')
          },
        },
      },
      {
        bankId: 'repo:one',
        harness: 'codex',
        source: 'session-end',
        branch: 'feat/v3',
        sessionId: 'sess-1',
        turnKey: 'turn-1',
        defaultChunkChars: 600,
        messages: [
          { role: 'user', content: `Our API key is ${secret} and we use node:sqlite via sqlite.ts only.` },
          { role: 'assistant', content: 'Acknowledged! ' + 'Second chunk content discussing deployment pipelines and rollbacks. '.repeat(12) },
        ],
      },
    )

    expect(seenPrompts.join('\n')).not.toContain(secret)
    expect(seenPrompts[0]).toContain('[REDACTED:API_KEY]')
    expect(res.chunkCount).toBeGreaterThanOrEqual(2)
    expect(res.committedChunks).toBe(1)
    expect(res.failedChunks).toBeGreaterThanOrEqual(1)
    expect(res.status).toBe('partial')
    expect(res.insertedIds).toHaveLength(1)
    expect(res.skippedTombstones).toBe(1)
    expect(res.skippedDuplicates).toBe(1)
    expect(res.redactedSecrets).toBeGreaterThanOrEqual(1)

    expect(spyHybrid).toHaveBeenCalled()
    expect(spyHybrid.mock.calls.some((call) => call[3]?.forDedup === true)).toBe(true)

    const saved = db.getNode(res.insertedIds[0]!)
    expect(saved).not.toBeNull()
    expect(saved?.tags).toContain('harness:codex')
    expect(saved?.tags).toContain('source:session-end')
    expect(saved?.tags).toContain('branch:feat-v3')
    expect(saved?.branch).toBe('feat/v3')
    expect(saved?.metadata?.observationScopes).toBe('shared')

    // Receipt persisted in l1_receipts
    const receiptRow = (db as unknown as { db: { prepare: (s: string) => { get: (id: string) => { status: string } } } }).db
      .prepare('SELECT status FROM l1_receipts WHERE receipt_id = ?')
      .get(res.receiptId)
    expect(receiptRow?.status).toBe('partial')

    // Graph projection ran
    const gnodes = (db as unknown as { db: { prepare: (s: string) => { all: () => unknown[] } } }).db
      .prepare('SELECT id FROM graph_nodes')
      .all()
    expect(gnodes.length).toBeGreaterThan(0)
  })

  it('rejects rp/lore from L2 scenes and L3 personas while distilling work scenes and personas', async () => {
    const db = makeDb()
    const mdDir = makeTempDir('tlmem-md-')
    const mdStore = new MarkdownStore(mdDir)

    // Seed an isolated rp node that MUST never appear in L2/L3 prompts.
    db.upsertByExtKey({
      extKey: 'rp-secret',
      bankId: 'repo:work',
      scope: 'rp',
      family: 'chat',
      memType: 'episodic',
      name: 'RP Secret Character',
      content: 'SECRET_RP_SPELL_WORD_999 belongs to rp tavern lore',
      source: 'auto',
    })

    // Seed 5 work nodes to satisfy L2 threshold.
    const workIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      const node = db.upsertByExtKey({
        extKey: `work-fact-${i}`,
        bankId: 'repo:work',
        scope: 'work',
        family: 'work',
        memType: 'project_architecture',
        sceneName: 'architecture',
        name: `Work Fact ${i}`,
        content: `Service component ${i} uses SQLite WAL mode`,
        keywords: ['sqlite', 'wal', 'architecture'],
        source: 'auto',
      })
      workIds.push(node.id)
    }

    // Seed 4 existing scenes so L2 picks top 3 by BM25.
    mdStore.writeScene('work', 'sqlite-wal', { slug: 'sqlite-wal', title: 'SQLite WAL', scope: 'work' }, 'SQLite WAL concurrency notes')
    mdStore.writeScene('work', 'arch-core', { slug: 'arch-core', title: 'Core Architecture', scope: 'work' }, 'Service component architecture layout')
    mdStore.writeScene('work', 'storage-ops', { slug: 'storage-ops', title: 'Storage Ops', scope: 'work' }, 'SQLite storage backup component')
    mdStore.writeScene('work', 'frontend-css', { slug: 'frontend-css', title: 'Frontend CSS', scope: 'work' }, 'Color tokens and button hover')

    // Explicit rp/lore scope rejected before hitting LLM.
    const l2Rp = await runL2Scenes(
      { db, markdownStore: mdStore, llm: { complete: async () => ({ text: '{}', attempts: 1 }) } },
      'chat',
      'repo:work',
      { force: true, scope: 'rp' },
    )
    expect(l2Rp.ran).toBe(false)
    expect(l2Rp.skippedReason).toBe('isolated_scope')

    const l3Lore = await runL3Persona(
      { db, markdownStore: mdStore, llm: { complete: async () => ({ text: 'x', attempts: 1 }) } },
      'chat',
      { force: true, scope: 'lore' },
    )
    expect(l3Lore.ran).toBe(false)
    expect(l3Lore.skippedReason).toBe('isolated_scope')

    // L2 runs with threshold met, excludes rp/lore, sends top-3 BM25 scenes, writes file + pages + persona signal.
    let l2Prompt = ''
    const l2Res = await runL2Scenes(
      {
        db,
        markdownStore: mdStore,
        llm: {
          complete: async (req) => {
            l2Prompt = req.prompt
            return {
              text: JSON.stringify({
                scenes: [
                  {
                    slug: 'sqlite-wal',
                    title: 'SQLite WAL',
                    body: 'Services standardize on SQLite WAL mode.',
                    tags: ['sqlite'],
                    source_node_ids: [workIds[0], '99999'],
                  },
                ],
              }),
              attempts: 1,
            }
          },
        },
      },
      'work',
      'repo:work',
      { newMemoriesSinceL2: 5 },
    )

    expect(l2Res.ran).toBe(true)
    expect(l2Res.updatedSlugs).toEqual(['sqlite-wal'])
    expect(l2Res.personaUpdateRequested).toBe(true)
    expect(l2Prompt).not.toContain('SECRET_RP_SPELL_WORD_999')
    expect(l2Prompt).toContain('sqlite-wal')
    expect(l2Prompt).not.toContain('frontend-css')
    expect(db.getMeta(l2PersonaSignalKey('work'))).toBeTruthy()
    expect(mdStore.readScene('work', 'sqlite-wal')?.body).toContain('SQLite WAL mode')
    const pages = db.listPages({ bankId: 'repo:work' })
    expect(pages.some((p) => p.slug === 'sqlite-wal' && p.source_node_ids.length === 1)).toBe(true)
    expect(getL2PendingCount(db, 'work', 'repo:work')).toBe(0)

    // L3 runs on missing file / L2 request, excludes rp/lore, writes persona-work.md.
    let l3Prompt = ''
    const l3First = await runL3Persona(
      {
        db,
        markdownStore: mdStore,
        llm: {
          complete: async (req) => {
            l3Prompt = req.prompt
            return { text: 'Prefers SQLite WAL mode and deterministic pipelines.', attempts: 1 }
          },
        },
      },
      'work',
      { bankId: 'repo:work' },
    )
    expect(l3First.ran).toBe(true)
    expect(l3First.reason).toBe('missing_file')
    expect(l3Prompt).not.toContain('SECRET_RP_SPELL_WORD_999')
    expect(mdStore.readPersona('work')?.body).toContain('SQLite WAL mode')

    // Subsequent call with no signal and < 20 pending skips.
    const l3Skip = await runL3Persona(
      { db, markdownStore: mdStore, llm: { complete: async () => ({ text: 'nope', attempts: 1 }) } },
      'work',
      { memoriesSinceL3: 19 },
    )
    expect(l3Skip.ran).toBe(false)
    expect(l3Skip.skippedReason).toBe('not_due')

    // At memoriesSinceL3 >= 20, L3 triggers again.
    const l3Threshold = await runL3Persona(
      { db, markdownStore: mdStore, llm: { complete: async () => ({ text: 'Updated work persona.', attempts: 1 }) } },
      'work',
      { memoriesSinceL3: 20 },
    )
    expect(l3Threshold.ran).toBe(true)
    expect(l3Threshold.reason).toBe('threshold')
  })
})

describe('runCompaction', () => {
  it('decays stale reinforce, soft-supersedes conflicts reversibly, merges similar dirs, and runs consolidator', async () => {
    const db = makeDb()
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...args: unknown[]) => void } } }).db
    const oldTs = Date.now() - 31 * 24 * 60 * 60 * 1000

    const stale = db.upsertByExtKey({
      extKey: 'stale-port',
      bankId: 'repo:compact',
      scope: 'work',
      family: 'work',
      path: '/work/部署运维/',
      name: '旧服务端口',
      content: 'Server listens on port 3000',
      keywords: 'server port 3000',
      source: 'auto',
    })
    raw.prepare('UPDATE nodes SET reinforce_count = 6, updated_at = ?, created_at = ? WHERE id = ?').run(oldTs, oldTs, Number(stale.id))

    const fresh = db.upsertByExtKey({
      extKey: 'fresh-port',
      bankId: 'repo:compact',
      scope: 'work',
      family: 'work',
      path: '/work/部署与运维/',
      name: '新服务端口',
      content: 'Server listens on port 4890',
      keywords: 'server port 4890',
      source: 'auto',
    })

    const m1 = db.upsertByExtKey({
      extKey: 'cluster-1',
      bankId: 'repo:compact',
      scope: 'work',
      family: 'work',
      path: '/work/缓存策略/',
      name: '缓存TTL配置',
      content: 'Cache TTL is 60s for local hits',
      keywords: 'cache ttl local',
      source: 'auto',
    })
    const m2 = db.upsertByExtKey({
      extKey: 'cluster-2',
      bankId: 'repo:compact',
      scope: 'work',
      family: 'work',
      path: '/work/缓存策略/',
      name: '缓存TTL说明',
      content: 'Cache TTL caps stale entries at 60s',
      keywords: 'cache ttl stale',
      source: 'auto',
    })
    expect(m1.id).not.toBe(m2.id)

    const consolidator = new MemoryConsolidatorV3(
      {
        complete: async () => ({
          text: JSON.stringify({
            summaries: [
              {
                cluster_id: `repo:compact|/work/缓存策略/|${[m1.id, m2.id].sort((a, b) => Number(a) - Number(b)).join(',')}`,
                name: '缓存TTL规则汇总',
                summary: '本地缓存统一采用 60 秒 TTL；用于限制陈旧条目停留时间并保持读性能稳定。',
              },
            ],
          }),
          attempts: 1,
        }),
      },
      db,
    )

    const report = await runCompaction(
      {
        db,
        consolidator,
        llm: {
          complete: async (req) => {
            if (req.layer === 'compact') {
              return {
                text: JSON.stringify({
                  conflicts: [{ old_id: stale.id, new_id: fresh.id, reason: '端口已从 3000 变更为 4890' }],
                }),
                attempts: 1,
              }
            }
            return { text: '{"summaries":[]}', attempts: 1 }
          },
        },
      },
      'repo:compact',
      { sinceTs: Date.now() - 60_000 },
    )

    expect(report.errors).toEqual([])
    expect(report.decayed).toBeGreaterThanOrEqual(1)
    expect(report.conflicts).toBe(1)
    expect(report.mergedDirs).toBeGreaterThanOrEqual(1)
    expect(report.consolidatedClusters).toBe(1)
    expect(report.foldedNodes).toBe(2)

    const afterStale = db.getNode(stale.id)
    expect(afterStale?.reinforce_count).toBe(3)
    expect(afterStale?.status).toBe('superseded')
    expect(afterStale?.merged_into).toBe(fresh.id)
    // Reversible soft-supersede:
    expect(db.restoreSuperseded(stale.id)).toBe(true)
    expect(db.getNode(stale.id)?.status).toBe('confirmed')
  })
})

describe('seedGitLog', () => {
  it('seeds a temp git repo once and is a no-op on rerun at same HEAD', async () => {
    const db = makeDb()
    const { dir, head } = initTempGitRepo()

    const first = await seedGitLog(db, dir, 'repo:demo', 50)
    expect(first.seeded).toBe(true)
    expect(first.skipped).toBe(false)
    expect(first.docId).toBe('gitlog:repo:demo')
    expect(first.head).toBe(head)
    expect(first.commitCount).toBe(1)

    const doc1 = db.getIngestDoc('gitlog:repo:demo')
    expect(doc1).not.toBeNull()
    expect(doc1?.metadata.head).toBe(head)

    // Rerun at same HEAD is a no-op.
    const second = await seedGitLog(db, dir, 'repo:demo', 50)
    expect(second.seeded).toBe(false)
    expect(second.skipped).toBe(true)
    expect(second.reason).toBe('already_seeded_at_head')
    expect(db.getIngestDoc('gitlog:repo:demo')?.updated_at).toBe(doc1?.updated_at)

    // Advancing HEAD triggers a re-seed.
    fs.writeFileSync(path.join(dir, 'README.md'), 'hello v2\n', 'utf8')
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', 'add', 'README.md'], { cwd: dir, windowsHide: true })
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', 'commit', '-m', 'feat: second commit'], { cwd: dir, windowsHide: true })
    const newHead = execFileSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', windowsHide: true }).trim()

    const third = await seedGitLog(db, dir, 'repo:demo', 50)
    expect(third.seeded).toBe(true)
    expect(third.head).toBe(newHead)
    expect(third.commitCount).toBe(2)

    // Non-git directory returns cleanly without throwing.
    const nonGit = makeTempDir('tlmem-nongit-')
    const skipped = await seedGitLog(db, nonGit, 'repo:empty', 50)
    expect(skipped.seeded).toBe(false)
    expect(skipped.skipped).toBe(true)
  }, 15_000)
})

describe('Task 6 review regressions', () => {
  it('isolates global L2 scenes from repo-specific bank memories', async () => {
    const db = makeDb()
    const mdStore = new MarkdownStore(makeTempDir('tlmem-l2-global-'))

    db.upsertByExtKey({
      extKey: 'repo-only-1',
      bankId: 'repo:private',
      scope: 'work',
      family: 'work',
      memType: 'project_rule',
      name: 'Repo Only Rule',
      content: 'REPO_ONLY_FACT_XYZ stays inside repo:private',
      source: 'auto',
    })

    for (let i = 1; i <= 5; i++) {
      db.upsertByExtKey({
        extKey: `global-fact-${i}`,
        bankId: 'global',
        visibility: 'global',
        scope: 'work',
        family: 'work',
        memType: 'project_rule',
        name: `Global Rule ${i}`,
        content: `Global convention ${i} applies across repositories`,
        source: 'auto',
      })
    }

    let seenPrompt = ''
    const res = await runL2Scenes(
      {
        db,
        markdownStore: mdStore,
        llm: {
          complete: async (req) => {
            seenPrompt = req.prompt
            return {
              text: JSON.stringify({
                scenes: [{ slug: 'global-conventions', title: 'Global Conventions', body: 'Cross-repo rules.' }],
              }),
              attempts: 1,
            }
          },
        },
      },
      'work',
      'global',
      { newMemoriesSinceL2: 5 },
    )

    expect(res.ran).toBe(true)
    expect(seenPrompt).toContain('Global convention 1')
    expect(seenPrompt).not.toContain('REPO_ONLY_FACT_XYZ')
  })

  it('does not poison route-health on short turns, unparseable JSON, missing keys, or non-shrinking no-ops', async () => {
    const db = makeDb()
    const dir = makeTempDir('tlmem-rh-reg-')
    let now = 1_700_000_000_000
    const rh = new RouteHealthStore(path.join(dir, 'rh.json'), { now: () => now })
    const key = routeHealthKey('p1', 'm1')
    rh.recordSuccess(key, 4_000)

    // Short 80-char turn must NOT shrink lastGoodChunkChars from 4000 to 500.
    await runL1Distill(
      {
        db,
        routeHealth: rh,
        llm: { complete: async () => ({ text: '{"memories":[]}', attempts: 1 }) },
      },
      {
        bankId: 'repo:rh',
        harness: 'codex',
        routeKey: key,
        messages: [{ role: 'user', content: 'Short turn discussing pnpm build flags briefly.' }],
      },
    )
    expect(rh.getLastGoodChunkChars(key, 12_000)).toBe(4_000)

    // Unparseable JSON on a full-size chunk must NOT shrink budget either.
    await runL1Distill(
      {
        db,
        routeHealth: rh,
        llm: { complete: async () => ({ text: 'not valid json at all', attempts: 1 }) },
      },
      {
        bankId: 'repo:rh',
        harness: 'codex',
        routeKey: key,
        defaultChunkChars: 4_000,
        messages: [{ role: 'user', content: 'x'.repeat(4_100) }],
      },
    )
    expect(rh.getLastGoodChunkChars(key, 12_000)).toBe(4_000)

    // Missing routeKey and missing provider/model must NOT create a 'default' entry.
    await runL1Distill(
      {
        db,
        routeHealth: rh,
        llm: { complete: async () => ({ text: '{"memories":[]}', attempts: 1 }) },
      },
      {
        bankId: 'repo:rh',
        harness: 'codex',
        defaultChunkChars: 1_000,
        messages: [{ role: 'user', content: 'y'.repeat(1_200) }],
      },
    )
    expect(rh.all().default).toBeUndefined()

    // Non-shrinking recordSuccess at day 6 must NOT refresh updatedAt (expires after day 7).
    now += 6 * 24 * 60 * 60 * 1000
    expect(rh.recordSuccess(key, 8_000)).toBe(4_000)
    now += 2 * 24 * 60 * 60 * 1000
    expect(rh.get(key)).toBeNull()
  })

  it('accepts pretty-printed 6-item JSON without false-positive repetition while rejecting loops', async () => {
    const prettyJson = JSON.stringify(
      {
        memories: Array.from({ length: 6 }, (_, idx) => ({
          name: `Engineering Rule ${idx + 1}`,
          mem_type: 'project_rule',
          scene: 'standards',
          content: `Unique engineering guideline number ${idx + 1} with distinct rationale.`,
          fact_kind: 'observation',
          priority: 0,
        })),
      },
      null,
      2,
    )
    expect(isDegenerateRepetition(prettyJson)).toBe(false)

    const loopingLines = 'The model is stuck repeating this exact sentence over and over again.\n'.repeat(6)
    expect(isDegenerateRepetition(loopingLines)).toBe(true)

    let call = 0
    const client = new LlmClient({
      hostLlmCallback: async () => (++call === 1 ? loopingLines : prettyJson),
      distillChain: [
        { kind: 'dsh', provider: 'p1', model: 'looping' },
        { kind: 'dsh', provider: 'p2', model: 'pretty' },
      ],
    })
    const res = await client.complete({ layer: 'l1', system: 's', prompt: 'p' })
    expect(res.model).toBe('pretty')
    expect(res.text).toBe(prettyJson)
  })

  it('excludes custom-path rp nodes and never merges core with work in consolidator', async () => {
    const db = makeDb()
    db.upsertByExtKey({
      extKey: 'custom-rp-1',
      bankId: 'repo:mix',
      scope: 'rp',
      family: 'chat',
      path: '/custom/tavern/',
      name: 'Tavern Note Alpha',
      content: 'Roleplay tavern event alpha',
      keywords: 'tavern event alpha',
      source: 'auto',
    })
    db.upsertByExtKey({
      extKey: 'custom-rp-2',
      bankId: 'repo:mix',
      scope: 'rp',
      family: 'chat',
      path: '/custom/tavern/',
      name: 'Tavern Note Beta',
      content: 'Roleplay tavern event beta',
      keywords: 'tavern event beta',
      source: 'auto',
    })

    db.upsertByExtKey({
      extKey: 'core-item',
      bankId: 'repo:mix',
      scope: 'core',
      family: 'chat',
      path: '/shared/prefs/',
      name: 'Editor Theme Pref',
      content: 'Prefers dark mode in general chat',
      keywords: 'editor theme dark',
      source: 'auto',
    })
    db.upsertByExtKey({
      extKey: 'work-item',
      bankId: 'repo:mix',
      scope: 'work',
      family: 'work',
      path: '/shared/prefs/',
      name: 'Editor Theme Rule',
      content: 'Prefers dark mode in project workspace',
      keywords: 'editor theme dark',
      source: 'auto',
    })

    const llmComplete = vi.fn(async () => ({ text: '{"summaries":[]}', attempts: 1 }))
    const consolidator = new MemoryConsolidatorV3({ complete: llmComplete }, db)
    const report = await consolidator.consolidate({ bankId: 'repo:mix', dryRun: true })

    expect(report.clusters).toEqual([])
    expect(llmComplete).not.toHaveBeenCalled()
  })

  it('does not starve target-bank conflict detection behind newer rp or other-bank rows', async () => {
    const db = makeDb()
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...args: unknown[]) => void } } }).db
    const baseTs = Date.now() - 60_000

    const stale = db.upsertByExtKey({
      extKey: 'target-stale',
      bankId: 'repo:target',
      scope: 'work',
      family: 'work',
      path: '/work/server/',
      name: 'Old API Port',
      content: 'API listens on port 3000',
      keywords: 'api port listen',
      source: 'auto',
    })
    raw.prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE id = ?').run(baseTs - 10_000, baseTs - 10_000, Number(stale.id))

    const fresh = db.upsertByExtKey({
      extKey: 'target-fresh',
      bankId: 'repo:target',
      scope: 'work',
      family: 'work',
      path: '/work/server/',
      name: 'New API Port',
      content: 'API listens on port 4890',
      keywords: 'api port listen',
      source: 'auto',
    })
    raw.prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE id = ?').run(baseTs + 1_000, baseTs + 1_000, Number(fresh.id))

    // Seed 25 newer rp rows in repo:target and 25 newer work rows in repo:other (50 distractions).
    for (let i = 0; i < 25; i++) {
      const rpNode = db.upsertByExtKey({
        extKey: `rp-noise-${i}`,
        bankId: 'repo:target',
        scope: 'rp',
        family: 'chat',
        name: `RP Noise ${i}`,
        content: `RP tavern chatter ${i}`,
        source: 'auto',
      })
      const otherNode = db.upsertByExtKey({
        extKey: `other-noise-${i}`,
        bankId: 'repo:other',
        scope: 'work',
        family: 'work',
        name: `Other Noise ${i}`,
        content: `Other repo work note ${i}`,
        source: 'auto',
      })
      const newerTs = baseTs + 10_000 + i * 100
      raw.prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE id = ?').run(newerTs, newerTs, Number(rpNode.id))
      raw.prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE id = ?').run(newerTs, newerTs, Number(otherNode.id))
    }

    const report = await runCompaction(
      {
        db,
        llm: {
          complete: async () => ({
            text: JSON.stringify({
              conflicts: [{ old_id: stale.id, new_id: fresh.id, reason: 'port moved 3000 -> 4890' }],
            }),
            attempts: 1,
          }),
        },
      },
      'repo:target',
      { sinceTs: baseTs, enableAutoEvolve: false, enableAutoMerge: false },
    )

    expect(report.errors).toEqual([])
    expect(report.conflicts).toBe(1)
    expect(db.getNode(stale.id)?.status).toBe('superseded')
    expect(db.getNode(stale.id)?.merged_into).toBe(fresh.id)
  })
})
