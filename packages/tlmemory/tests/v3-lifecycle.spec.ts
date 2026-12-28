import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryDB } from '../src/core/db.js'
import { OccupancyStore } from '../src/core/lifecycle/occupancy.js'
import { auditPersonaLeaks, scrubPersonaArtifacts } from '../src/core/lifecycle/persona-leak.js'
import { RecallStateStore } from '../src/core/lifecycle/recall-state.js'
import { redactSecrets, SECRET_KINDS } from '../src/core/lifecycle/redact.js'
import { prefixHash, RetainCursorStore } from '../src/core/lifecycle/retain-cursor.js'
import { RetireJournal } from '../src/core/lifecycle/retire-journal.js'
import { cleanupRetired, createVerifiedSnapshot, restoreSnapshot } from '../src/core/lifecycle/snapshot.js'
import { decodeMarkdownDoc, encodeMarkdownDoc, MarkdownStore } from '../src/core/markdown-store.js'

const tempDirs: string[] = []
const openDbs: MemoryDB[] = []

function makeTempDir(prefix = 'tlmem-v3-life-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackDb(db: MemoryDB): MemoryDB {
  openDbs.push(db)
  return db
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close()
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('redactSecrets', () => {
  it('exposes the 8 secret kinds and masks secrets without corrupting normal code/paths', () => {
    expect(SECRET_KINDS).toEqual([
      'PRIVATE_KEY',
      'API_KEY',
      'AUTH_TOKEN',
      'COOKIE',
      'CREDENTIAL',
      'BEARER',
      'BASIC_AUTH',
      'URL_SECRET',
    ])

    const fakeOpenAiKey = `sk-${'proj-AbCdEf1234567890GhIjKlMnOpQrSt'}`
    const fakeJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const fakePem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWy',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n')
    const fakeBasic = Buffer.from('alice:s3cr3tPass', 'utf8').toString('base64')

    const sample = [
      `OPENAI=${fakeOpenAiKey}`,
      `Authorization: Bearer ${fakeJwt}`,
      `Authorization: Basic ${fakeBasic}`,
      fakePem,
      'Cookie: session_id=abc123def456; theme=dark',
      'postgres://admin:supersecret@db.internal:5432/app?token=xyz987654',
      'access_token="tok_live_9876543210abcdef"',
      'password="correct-horse-battery-staple"',
    ].join('\n')

    const res = redactSecrets(sample)
    expect(res.text).toContain('[REDACTED:API_KEY]')
    expect(res.text).toContain('[REDACTED:BEARER]')
    expect(res.text).toContain('[REDACTED:BASIC_AUTH]')
    expect(res.text).toContain('[REDACTED:PRIVATE_KEY]')
    expect(res.text).toContain('[REDACTED:COOKIE]')
    expect(res.text).toContain('[REDACTED:URL_SECRET]')
    expect(res.text).toContain('[REDACTED:AUTH_TOKEN]')
    expect(res.text).toContain('[REDACTED:CREDENTIAL]')

    expect(res.text).not.toContain(fakeOpenAiKey)
    expect(res.text).not.toContain(fakeJwt)
    expect(res.text).not.toContain(fakeBasic)
    expect(res.text).not.toContain('MIIEowIBAAKCAQEA')
    expect(res.text).not.toContain('abc123def456')
    expect(res.text).not.toContain('supersecret')
    expect(res.text).not.toContain('xyz987654')
    expect(res.text).not.toContain('tok_live_9876543210abcdef')
    expect(res.text).not.toContain('correct-horse-battery-staple')

    expect(res.counts.API_KEY).toBeGreaterThanOrEqual(1)
    expect(res.counts.BEARER).toBeGreaterThanOrEqual(1)
    expect(res.counts.BASIC_AUTH).toBeGreaterThanOrEqual(1)
    expect(res.counts.PRIVATE_KEY).toBeGreaterThanOrEqual(1)
    expect(res.counts.COOKIE).toBeGreaterThanOrEqual(1)
    expect(res.counts.URL_SECRET).toBeGreaterThanOrEqual(2)
    expect(res.counts.AUTH_TOKEN).toBeGreaterThanOrEqual(1)
    expect(res.counts.CREDENTIAL).toBeGreaterThanOrEqual(1)

    const normalCode = [
      'const file = "D:\\\\Code\\\\my-dsh-plugins\\\\packages\\\\tlmemory\\\\src\\\\core\\\\db.ts"',
      'const url = "https://github.com/org/repo/blob/main/README.md?page=2"',
      'const cfg = { password: string; apiKey = process.env.OPENAI_API_KEY }',
      'const task = "run task-runner with basic configuration and Bearer authentication"',
    ].join('\n')
    const clean = redactSecrets(normalCode)
    expect(clean.text).toBe(normalCode)
    expect(Object.keys(clean.counts)).toHaveLength(0)
  })

  it('masks JSON-quoted credential keys and quoted secrets containing spaces', () => {
    const jsonPayload =
      '{"api_key": "1234567890", "access_token": "tok_12345678", "password": "secret", "Authorization": "Bearer bearer_token_12345", "Cookie": "sid=xyz987; path=/"}'
    const jsonRes = redactSecrets(jsonPayload)
    expect(jsonRes.text).toContain('"api_key": "[REDACTED:API_KEY]"')
    expect(jsonRes.text).toContain('"access_token": "[REDACTED:AUTH_TOKEN]"')
    expect(jsonRes.text).toContain('"password": "[REDACTED:CREDENTIAL]"')
    expect(jsonRes.text).toContain('"Authorization": "Bearer [REDACTED:BEARER]"')
    expect(jsonRes.text).toContain('"Cookie": "[REDACTED:COOKIE]"')
    expect(jsonRes.text).not.toContain('1234567890')
    expect(jsonRes.text).not.toContain('tok_12345678')
    expect(jsonRes.text).not.toContain('"secret"')
    expect(jsonRes.text).not.toContain('bearer_token_12345')
    expect(jsonRes.text).not.toContain('xyz987')

    const spaced = [
      'password="my secret phrase"',
      "api_key='spaced key value'",
      'access_token="space token value"',
    ].join('\n')
    const spacedRes = redactSecrets(spaced)
    expect(spacedRes.text).toBe(
      ['password="[REDACTED:CREDENTIAL]"', "api_key='[REDACTED:API_KEY]'", 'access_token="[REDACTED:AUTH_TOKEN]"'].join(
        '\n',
      ),
    )
  })
})

describe('persona-leak hygiene', () => {
  it('scrubs injected scaffolding artifacts and audits spirit terms read-only', () => {
    const raw =
      '<!-- tlmemory:meta -->\n<tlmemory_context>\ninjected block\n</tlmemory_context>\n\n\nPrefers TypeScript strict mode.   \n'
    expect(scrubPersonaArtifacts(raw)).toBe('Prefers TypeScript strict mode.')

    const nodes = [
      { id: '1', scope: 'work', family: 'work', name: 'note-a', content: 'Firefly appears in repo doc' },
      { id: '2', scope: 'core', family: 'chat', name: 'persona', content: 'User likes 流萤 voice line' },
      { id: '3', scope: 'rp', family: 'chat', name: 'scene', content: 'Firefly and 流萤 inside RP scope' },
      { id: '4', scope: 'lore', family: 'chat', name: 'entry', content: 'Firefly lore entry' },
    ]
    const snapshot = JSON.stringify(nodes)
    const findings = auditPersonaLeaks(nodes, ['Firefly', '流萤'])
    expect(JSON.stringify(nodes)).toBe(snapshot)
    expect(findings.map((f) => `${f.nodeId}:${f.term}`)).toEqual(['1:Firefly', '2:流萤'])
  })

  it('redacts full field text before slicing excerpt so boundary-straddling secrets never leak', () => {
    const boundarySecret = 'sk-proj-BOUNDARY1234567890SECRET987654'
    const leakNodes = [
      {
        id: '99',
        scope: 'work',
        family: 'work',
        name: 'boundary',
        content: `${boundarySecret} alpha beta Firefly tail`,
      },
    ]
    const findings = auditPersonaLeaks(leakNodes, ['Firefly'])
    expect(findings).toHaveLength(1)
    expect(findings[0]!.excerpt).toContain('[REDACTED:API_KEY]')
    expect(findings[0]!.excerpt).not.toContain('SECRET987654')
    expect(findings[0]!.excerpt).not.toContain('BOUNDARY')
    expect(findings[0]!.excerpt).not.toContain('sk-proj-')
  })
})

describe('RetireJournal', () => {
  it('persists manual and conflict hashes across reopen and ignores non-human reasons', () => {
    const dir = makeTempDir()
    const journalPath = path.join(dir, 'retire-journal.json')
    const j1 = new RetireJournal(journalPath)

    expect(j1.append({ contentHash: 'hash-manual-1', reason: 'manual', nodeId: '10', at: 100 })).toBe(true)
    expect(j1.append({ contentHash: 'hash-conflict-2', reason: 'conflict', extKey: 'k2', at: 200 })).toBe(true)
    // @ts-expect-error testing runtime guard against non-human reasons
    expect(j1.append({ contentHash: 'hash-auto-3', reason: 'auto' })).toBe(false)
    // @ts-expect-error testing runtime guard against non-human reasons
    expect(j1.append({ contentHash: 'hash-ttl-4', reason: 'ttl' })).toBe(false)

    expect(j1.has('hash-manual-1')).toBe(true)
    expect(j1.has('hash-conflict-2')).toBe(true)
    expect(j1.has('hash-auto-3')).toBe(false)

    const j2 = new RetireJournal(journalPath)
    expect(j2.has('hash-manual-1')).toBe(true)
    expect(j2.has('hash-conflict-2')).toBe(true)
    expect(j2.has('hash-auto-3')).toBe(false)
    expect(j2.all()).toEqual(new Set(['hash-manual-1', 'hash-conflict-2']))
  })

  it('degrades read-only on corrupt JSON without throwing or overwriting', () => {
    const dir = makeTempDir()
    const journalPath = path.join(dir, 'retire-journal.json')
    fs.writeFileSync(journalPath, '{not valid json', 'utf8')

    const j = new RetireJournal(journalPath)
    expect(j.isReadOnly()).toBe(true)
    expect(j.all().size).toBe(0)
    expect(j.append({ contentHash: 'abc', reason: 'manual' })).toBe(false)
    expect(fs.readFileSync(journalPath, 'utf8')).toBe('{not valid json')
  })
})

describe('snapshot and cleanupRetired', () => {
  it('supports dryRun, creates verified SHA-256 snapshot before purge, restores cleanly, and rejects traversal', () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'tlmemory.db')
    const backupRoot = path.join(dir, 'backups')
    const db = trackDb(new MemoryDB(dbPath))

    const active = db.upsertByExtKey({
      extKey: 'active-1',
      name: 'active-note',
      content: 'keep this active memory',
      scope: 'work',
    })
    const retired = db.upsertByExtKey({
      extKey: 'retired-1',
      name: 'retired-note',
      content: 'purge this retired memory',
      scope: 'work',
    })
    expect(db.softRetireNode(retired.id, 'manual delete', null, 'retired')).toBe(true)

    const dry = cleanupRetired(db, { dryRun: true, backupRoot })
    expect(dry).toEqual({ candidates: 1, deleted: 0 })
    expect(db.getNode(retired.id)).not.toBeNull()
    expect(fs.existsSync(backupRoot)).toBe(false)

    const purged = cleanupRetired(db, { dryRun: false, backupRoot })
    expect(purged.candidates).toBe(1)
    expect(purged.deleted).toBe(1)
    expect(typeof purged.snapshotDir).toBe('string')
    expect(db.getNode(retired.id)).toBeNull()
    expect(db.getNode(active.id)).not.toBeNull()

    const manifestPath = path.join(backupRoot, purged.snapshotDir!, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { aggregateSha256: string; files: unknown[] }
    expect(manifest.aggregateSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(manifest.files.length).toBeGreaterThanOrEqual(1)

    // Path traversal rejections
    expect(() => restoreSnapshot(backupRoot, '../escape', path.join(dir, 'out.db'))).toThrow()
    expect(() => restoreSnapshot(backupRoot, '..\\escape', path.join(dir, 'out.db'))).toThrow()
    expect(() => restoreSnapshot(backupRoot, 'C:evil', path.join(dir, 'out.db'))).toThrow()
    expect(() => restoreSnapshot(backupRoot, 'nested/dir', path.join(dir, 'out.db'))).toThrow()

    // Direct snapshot + restore recovers the retired row
    const restoredPath = path.join(dir, 'restored.db')
    restoreSnapshot(backupRoot, purged.snapshotDir!, restoredPath)
    const restoredDb = trackDb(new MemoryDB(restoredPath))
    expect(restoredDb.getNode(retired.id)).not.toBeNull()
    expect(restoredDb.getNode(active.id)).not.toBeNull()

    // Tampered snapshot file fails SHA-256 verification before overwriting target
    const snapMeta = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      files: Array<{ name: string; role: string }>
    }
    const dbSnapFile = snapMeta.files.find((f) => f.role === 'db')!
    const tamperedFilePath = path.join(backupRoot, purged.snapshotDir!, dbSnapFile.name)
    fs.appendFileSync(tamperedFilePath, Buffer.from('corrupt'))
    expect(() => restoreSnapshot(backupRoot, purged.snapshotDir!, path.join(dir, 'tampered.db'))).toThrow()

    // Standalone createVerifiedSnapshot rejects :memory:
    expect(() => createVerifiedSnapshot(':memory:', backupRoot)).toThrow()
  })
})

describe('OccupancyStore', () => {
  it('tracks live leases and prunes expired entries atomically', () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, 'occupancy.json')
    let now = 1_000
    const store = new OccupancyStore(filePath, { defaultTtlMs: 500, now: () => now })

    expect(store.acquire('agent-1', { pid: process.pid, harness: 'codex' })).toBe(true)
    expect(store.isOccupied()).toBe(true)
    now = 1_400
    expect(store.heartbeat('agent-1')).toBe(true)
    now = 1_800
    expect(store.isOccupied()).toBe(true)
    now = 2_000
    expect(store.isOccupied()).toBe(false)
    expect(store.pruneExpired()).toBe(1)
  })
})

describe('RetainCursorStore', () => {
  it('detects prefix-match append vs drift full replace, marks dirty before commit, and lists orphans', () => {
    const dir = makeTempDir()
    const cursorPath = path.join(dir, 'retain-cursor.json')
    const store = new RetainCursorStore(cursorPath)

    const baseContent = 'user: hello\nassistant: hi\n'
    expect(store.prefixHash(baseContent)).toBe(prefixHash(baseContent))

    const claimed = store.claimDirty('sess-1', ['scenes/work/a.md', 'pages/repo/b.md'])
    expect(claimed?.dirty).toBe(true)

    const reopened = new RetainCursorStore(cursorPath)
    expect(reopened.findOrphans().map((o) => ({ key: o.key, paths: o.paths }))).toEqual([
      { key: 'sess-1', paths: ['scenes/work/a.md', 'pages/repo/b.md'] },
    ])

    const committed = reopened.commit('sess-1', {
      content: baseContent,
      itemCount: 2,
      paths: ['scenes/work/a.md', 'pages/repo/b.md'],
      mode: 'replace',
    })
    expect(committed?.dirty).toBe(false)
    expect(reopened.findOrphans()).toEqual([])

    const appended = reopened.inspect('sess-1', `${baseContent}user: next\n`)
    expect(appended.mode).toBe('append')
    expect(appended.appendFromByte).toBe(Buffer.byteLength(baseContent, 'utf8'))
    expect(appended.appendFromIndex).toBe(2)

    const drifted = reopened.inspect('sess-1', 'user: rewritten\nassistant: hi\nuser: next\n')
    expect(drifted.mode).toBe('replace')
    expect(drifted.appendFromByte).toBe(0)
    expect(drifted.appendFromIndex).toBe(0)

    const truncated = reopened.inspect('sess-1', 'user: hello\n')
    expect(truncated.mode).toBe('replace')
  })
})

describe('RecallStateStore', () => {
  it('implements two-phase registerPending -> ack and clears dedupe on resetForCompact while keeping history', () => {
    const dir = makeTempDir()
    const statePath = path.join(dir, 'recall-state.json')
    let now = 10_000
    const store = new RecallStateStore(statePath, { now: () => now })

    store.registerPending('sess-a', ['n1', 'n2'])
    expect(store.isSent('sess-a', 'n1')).toBe(false)
    expect(store.isSent('sess-a', 'n2')).toBe(false)

    store.ack('sess-a', ['n1'])
    expect(store.isSent('sess-a', 'n1')).toBe(true)
    expect(store.isSent('sess-a', 'n2')).toBe(false)

    store.recordUsage('sess-a', ['n1'])
    store.recordSessionRecalled('sess-a', ['n1'])

    const reopened = new RecallStateStore(statePath, { now: () => now })
    expect(reopened.isSent('sess-a', 'n1')).toBe(true)
    expect(reopened.isSent('sess-a', 'n2')).toBe(false)

    reopened.resetForCompact('sess-a')
    expect(reopened.isSent('sess-a', 'n1')).toBe(false)
    expect(reopened.hasHistoryRecall('sess-a', 'n1')).toBe(true)
    const snap = reopened.getSession('sess-a')
    expect(snap?.recalledCount).toBe(1)
    expect(snap?.usage.n1).toBe(1)

    // Enforce 200-session cap and 90-day TTL
    for (let i = 0; i < 205; i += 1) {
      now += 1
      reopened.ack(`cap-${i}`, [`m-${i}`])
    }
    expect(reopened.getSession('cap-0')).toBeNull()
    expect(reopened.getSession('cap-204')).not.toBeNull()

    // Enforce 512 ID cap per session
    const manyIds = Array.from({ length: 520 }, (_, i) => `id-${i}`)
    reopened.ack('big-sess', manyIds)
    const big = reopened.getSession('big-sess')
    expect(Object.keys(big?.sent ?? {}).length).toBeLessThanOrEqual(512)

    // Enforce 90-day TTL expiry
    now += 90 * 24 * 60 * 60 * 1000 + 1
    expect(reopened.isSent('cap-204', 'm-204')).toBe(false)
    expect(reopened.getSession('cap-204')).toBeNull()
  })

  it('does not create or refresh sessions when ack() has empty targets', () => {
    const dir = makeTempDir()
    const statePath = path.join(dir, 'recall-empty-ack.json')
    let now = 1_000
    const store = new RecallStateStore(statePath, { ttlMs: 5_000, now: () => now })

    expect(store.ack('never-seen')).toBe(false)
    expect(store.ack('never-seen', [])).toBe(false)
    expect(store.getSession('never-seen')).toBeNull()
    expect(fs.existsSync(statePath)).toBe(false)

    expect(store.registerPending('exp-sess', ['n1'])).toBe(true)
    now = 10_000
    expect(store.ack('exp-sess')).toBe(false)
    expect(store.getSession('exp-sess')).toBeNull()
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { sessions: Record<string, { updatedAt: number }> }
    expect(raw.sessions['exp-sess']?.updatedAt).toBe(1_000)
  })
})

describe('sidecar persist-before-mutate atomicity', () => {
  it('leaves in-memory state unchanged when persist fails on OccupancyStore, RetainCursorStore, and RecallStateStore', () => {
    const dir = makeTempDir()
    let now = 1_000

    const occPath = path.join(dir, 'occ.json')
    const occ = new OccupancyStore(occPath, { defaultTtlMs: 1_000, now: () => now })
    expect(occ.acquire('agent-1', { pid: 100 })).toBe(true)
    const occBefore = occ.listActive()
    fs.unlinkSync(occPath)
    fs.mkdirSync(occPath)
    now = 1_500
    expect(() => occ.acquire('agent-2', { pid: 200 })).toThrow()
    expect(() => occ.heartbeat('agent-1')).toThrow()
    expect(() => occ.release('agent-1')).toThrow()
    expect(occ.listActive()).toEqual(occBefore)

    const curPath = path.join(dir, 'cur.json')
    const cur = new RetainCursorStore(curPath)
    cur.commit('k1', { content: 'abc', itemCount: 1, paths: ['a.md'], now: 1_000 })
    const curBefore = cur.get('k1')
    fs.unlinkSync(curPath)
    fs.mkdirSync(curPath)
    expect(() => cur.claimDirty('k1', ['b.md'])).toThrow()
    expect(() => cur.commit('k2', { content: 'xyz', itemCount: 1, paths: ['c.md'] })).toThrow()
    expect(() => cur.delete('k1')).toThrow()
    expect(cur.get('k1')).toEqual(curBefore)
    expect(cur.get('k2')).toBeNull()
    expect(cur.findOrphans()).toEqual([])

    const recPath = path.join(dir, 'rec.json')
    const rec = new RecallStateStore(recPath, { now: () => now })
    rec.registerPending('s1', ['p1'], 1_000)
    const recBefore = rec.getSession('s1')
    fs.unlinkSync(recPath)
    fs.mkdirSync(recPath)
    expect(() => rec.ack('s1', ['p1'], 2_000)).toThrow()
    expect(() => rec.registerPending('s1', ['p2'], 2_000)).toThrow()
    expect(() => rec.resetForCompact('s1', 2_000)).toThrow()
    expect(() => rec.recordUsage('s1', ['p1'], 2_000)).toThrow()
    expect(() => rec.recordSessionRecalled('s1', ['p1'], 2_000)).toThrow()
    expect(rec.isSent('s1', 'p1')).toBe(false)
    expect(rec.getSession('s1')).toEqual(recBefore)
  })
})

describe('MarkdownStore', () => {
  it('round-trips strict JSON frontmatter and keeps content-only hash invariant when id changes', () => {
    const dir = makeTempDir()
    const store = new MarkdownStore(dir)
    const body = 'Prefer pnpm over npm in this monorepo.\nKeep node:sqlite only.\n'

    const w1 = store.writeScene('work', 'pkg-manager', { id: 'node-1', tags: ['pnpm'] }, body)
    const w2 = store.writeScene('work', 'pkg-manager', { id: 'node-999', tags: ['other'] }, body)
    expect(w1.hash).toBe(w2.hash)
    expect(w1.path).toBe(path.join(dir, 'scenes', 'work', 'pkg-manager.md'))

    const loaded = store.readScene('work', 'pkg-manager')
    expect(loaded?.frontmatter.id).toBe('node-999')
    expect(loaded?.frontmatter.hash).toBe(w1.hash)
    expect(loaded?.body).toBe(body)

    const pChat = store.writePersona('chat', { id: 'pc-1', scope: 'core' }, 'User prefers concise replies.')
    expect(pChat.path).toBe(path.join(dir, 'persona-chat.md'))
    const pWork = store.writePersona('work', { id: 'pw-1', scope: 'work' }, 'Uses strict TypeScript.')
    expect(pWork.path).toBe(path.join(dir, 'persona-work.md'))
    expect(() => store.writePersona('chat', { id: 'bad-rp', scope: 'rp' }, 'rp secret')).toThrow()
    expect(() => store.writePersona('work', { id: 'bad-lore', scope: 'lore' }, 'lore secret')).toThrow()

    const page = store.writePage('repo:abcdef123456', 'overview', { id: 'pg-1' }, 'Repo overview.')
    expect(page.path.endsWith(path.join('pages', 'repo_abcdef123456', 'overview.md'))).toBe(true)
    expect(store.readPage('repo:abcdef123456', 'overview')?.body).toBe('Repo overview.')

    // Strict JSON frontmatter rejects YAML
    expect(() => decodeMarkdownDoc('---\ntitle: yaml value\n---\nbody')).toThrow()
    expect(() => store.writeScene('work', '../escape', { id: 'x' }, 'bad')).toThrow()

    const encoded = encodeMarkdownDoc({ id: 'a' }, 'hello')
    expect(decodeMarkdownDoc(encoded).frontmatter.id).toBe('a')
  })
})
