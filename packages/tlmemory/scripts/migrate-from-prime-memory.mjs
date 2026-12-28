#!/usr/bin/env node
// packages/tlmemory/scripts/migrate-from-prime-memory.mjs
// Lossless, idempotent migration from dsh-prime-memory + legacy tlmemory.db into tlmemory v3.
// Reuses compiled core helpers from dist/migrate-core.js (zero duplicated schema v3 DDL).
// Hard constraints: node:sqlite only, readOnly source DBs, atomic 0600 config/token, zero secret echoing.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const CORE_MODULE_PATH = path.resolve(__dirname, '..', 'dist', 'migrate-core.js')

if (!fs.existsSync(CORE_MODULE_PATH)) {
  process.stderr.write(
    `Missing compiled core bundle: ${CORE_MODULE_PATH}\nRun "pnpm --filter dsh-plugin-tlmemory build" first.\n`,
  )
  process.exit(2)
}

const {
  MemoryDB,
  normalizedContentHash,
  sanitizeSegment,
  buildSyntheticPath,
  disambiguateName,
  resolveBank,
  RetireJournal,
  redactSecrets,
  MarkdownStore,
  decodeMarkdownDoc,
  defaultHomeDir,
  ensureAuthToken,
  savePrivateConfig,
  openDatabase,
  familyOfType,
  isKnownMemoryType,
  DOWNGRADE_TARGET,
  derivePartition,
  isPartition,
  normalizeCharId,
  normalizeRoot,
} = await import(pathToFileURL(CORE_MODULE_PATH).href)

const HISTORICAL_STATUSES = new Set(['retired', 'superseded', 'merged'])
const SECRET_KEY_RE = /(api[_-]?key|secret|token|password|passwd|credential)/i
const REPO_SCOPE_RE = /^repo:[0-9a-f]{12}$/i
const TLMEMORY_EXT_RE = /^tlmemory:(\d+)$/i
const FRONTMATTER_BLOCK_RE = /^---(?:json)?\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    sourceMemory: path.join(os.homedir(), '.dsh', 'memory'),
    targetDb: path.join(os.homedir(), '.dsh', 'tlmemory.db'),
    home: '',
    cordisPatch: path.join(os.homedir(), '.dsh', 'cordis.patch.yml'),
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--source-memory' && argv[i + 1]) {
      opts.sourceMemory = path.resolve(argv[i + 1])
      i += 1
    } else if (arg === '--target-db' && argv[i + 1]) {
      opts.targetDb = path.resolve(argv[i + 1])
      i += 1
    } else if (arg === '--home' && argv[i + 1]) {
      opts.home = path.resolve(argv[i + 1])
      i += 1
    } else if (arg === '--cordis-patch' && argv[i + 1]) {
      opts.cordisPatch = path.resolve(argv[i + 1])
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/migrate-from-prime-memory.mjs [--dry-run] [--source-memory <dir>] [--target-db <path>] [--home <dir>] [--cordis-patch <path>]\n',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  opts.home = defaultHomeDir(opts.home || undefined)
  return opts
}

function makeScrubber() {
  const literals = new Set()
  return {
    add(value) {
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed.length >= 4) literals.add(trimmed)
      }
    },
    scrub(text) {
      let out = String(text ?? '')
      for (const secret of literals) {
        if (out.includes(secret)) out = out.split(secret).join('[REDACTED]')
      }
      return redactSecrets(out).text
    },
  }
}

function atomicWriteBuffer(filePath, content) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmpPath, content)
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* ignore cleanup error */
    }
    throw err
  }
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath)
  return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length }
}

function computeAggregateSha256(entries) {
  const payload = [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => `${e.name}:${e.sha256}\n`)
    .join('')
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex')
}

function quickCheckDb(filePath) {
  if (!fs.existsSync(filePath)) return 'missing'
  const db = new DatabaseSync(filePath, { readOnly: true })
  try {
    const rows = db.prepare('PRAGMA quick_check').all()
    if (!Array.isArray(rows) || rows.length === 0) return 'empty'
    const vals = rows.map((r) => String(Object.values(r)[0] ?? ''))
    return vals.every((v) => v === 'ok') ? 'ok' : vals.join('; ')
  } finally {
    db.close()
  }
}

function copyTreeVerified(srcRoot, dstRoot, labelPrefix, entries) {
  if (!fs.existsSync(srcRoot)) return
  const walk = (dir) => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const srcPath = path.join(dir, dirent.name)
      const rel = path.relative(srcRoot, srcPath).replace(/\\/g, '/')
      const dstPath = path.join(dstRoot, rel)
      if (dirent.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true })
        walk(srcPath)
      } else if (dirent.isFile()) {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true })
        const srcHash = sha256File(srcPath)
        fs.copyFileSync(srcPath, dstPath)
        const dstHash = sha256File(dstPath)
        if (srcHash.sha256 !== dstHash.sha256 || srcHash.size !== dstHash.size) {
          throw new Error(`Backup SHA-256 verification failed for ${labelPrefix}/${rel}`)
        }
        entries.push({
          name: `${labelPrefix}/${rel}`,
          size: dstHash.size,
          sha256: dstHash.sha256,
        })
      }
    }
  }
  fs.mkdirSync(dstRoot, { recursive: true })
  walk(srcRoot)
}

function createMigrationBackup(sourceMemoryDir, targetDbPath, homeDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const rand = crypto.randomBytes(3).toString('hex')
  const backupDir = path.join(homeDir, 'backups', `migration-${stamp}-${rand}`)
  fs.mkdirSync(backupDir, { recursive: true })

  const entries = []
  try {
    const memoryBackupDir = path.join(backupDir, 'memory')
    copyTreeVerified(sourceMemoryDir, memoryBackupDir, 'memory', entries)

    const targetBackupName = path.basename(targetDbPath) || 'tlmemory.db'
    for (const suffix of ['', '-wal', '-shm']) {
      const srcFile = `${targetDbPath}${suffix}`
      if (!fs.existsSync(srcFile) || !fs.statSync(srcFile).isFile()) continue
      const dstName = `${targetBackupName}${suffix}`
      const dstFile = path.join(backupDir, dstName)
      const srcHash = sha256File(srcFile)
      fs.copyFileSync(srcFile, dstFile)
      const dstHash = sha256File(dstFile)
      if (srcHash.sha256 !== dstHash.sha256 || srcHash.size !== dstHash.size) {
        throw new Error(`Backup SHA-256 verification failed for ${dstName}`)
      }
      entries.push({ name: dstName, size: dstHash.size, sha256: dstHash.sha256 })
    }

    const memQuick = quickCheckDb(path.join(memoryBackupDir, 'memory.db'))
    const tlQuick = quickCheckDb(path.join(backupDir, targetBackupName))
    if (memQuick !== 'missing' && memQuick !== 'ok') {
      throw new Error(`Backup memory.db failed PRAGMA quick_check: ${memQuick}`)
    }
    if (tlQuick !== 'missing' && tlQuick !== 'ok') {
      throw new Error(`Backup tlmemory.db failed PRAGMA quick_check: ${tlQuick}`)
    }

    const aggregateSha256 = computeAggregateSha256(entries)
    const manifest = {
      version: 1,
      createdAt: Date.now(),
      backupDir,
      quickCheck: {
        memoryDb: memQuick,
        tlmemoryDb: tlQuick,
      },
      aggregateSha256,
      files: entries,
    }
    atomicWriteBuffer(path.join(backupDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    return manifest
  } catch (err) {
    fs.rmSync(backupDir, { recursive: true, force: true })
    throw err
  }
}

function stripYamlInlineComment(raw) {
  let quote = ''
  let escaped = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      escaped = true
      continue
    }
    if ((ch === '"' || ch === "'") && !quote) {
      quote = ch
      continue
    }
    if (ch === quote) {
      quote = ''
      continue
    }
    if (ch === '#' && !quote && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim()
    }
  }
  return raw.trim()
}

function parseYamlScalar(rawValue) {
  const cleaned = stripYamlInlineComment(String(rawValue ?? ''))
  if (cleaned === '' || cleaned === 'null' || cleaned === '~') return null
  if (cleaned === 'true') return true
  if (cleaned === 'false') return false
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    try {
      return JSON.parse(cleaned)
    } catch {
      return cleaned.slice(1, -1)
    }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return cleaned.slice(1, -1).replace(/''/g, "'")
  }
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned)
    if (Number.isFinite(num)) return num
  }
  return cleaned
}

function parseIndentedYamlMap(lines, startIndex, baseIndent) {
  const out = {}
  let i = startIndex
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1
      continue
    }
    const indent = line.search(/\S/)
    if (indent < baseIndent) break
    if (trimmed.startsWith('- ')) break
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) {
      i += 1
      continue
    }
    const key = trimmed.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, '')
    const rest = trimmed.slice(colonIdx + 1).trim()
    if (rest === '' || rest.startsWith('#')) {
      let nextIdx = i + 1
      while (nextIdx < lines.length && (!lines[nextIdx].trim() || lines[nextIdx].trim().startsWith('#'))) {
        nextIdx += 1
      }
      if (nextIdx < lines.length && lines[nextIdx].search(/\S/) > indent) {
        if (!lines[nextIdx].trim().startsWith('- ')) {
          const nested = parseIndentedYamlMap(lines, nextIdx, lines[nextIdx].search(/\S/))
          out[key] = nested.value
          i = nested.nextIndex
        } else {
          // Skip nested YAML sequence items cleanly so sibling keys below it still parse
          out[key] = null
          i = nextIdx
          while (i < lines.length) {
            const seqTrim = lines[i].trim()
            if (!seqTrim || seqTrim.startsWith('#')) {
              i += 1
              continue
            }
            if (lines[i].search(/\S/) <= indent) break
            i += 1
          }
        }
      } else {
        out[key] = null
        i += 1
      }
    } else {
      out[key] = parseYamlScalar(rest)
      i += 1
    }
  }
  return { value: out, nextIndex: i }
}

function isPrimeMemoryIdentifier(val) {
  if (typeof val !== 'string') return false
  const norm = val.trim().toLowerCase()
  return (
    norm === 'dsh-memory' ||
    norm === 'dsh-prime-memory' ||
    norm.endsWith('/dsh-memory') ||
    norm.endsWith('/dsh-prime-memory')
  )
}

/** Extracts `dsh-memory` config block from cordis.patch.yml without ever echoing raw lines/secrets. */
function extractDshMemoryYamlConfig(patchPath) {
  if (!patchPath || !fs.existsSync(patchPath)) return { found: false, raw: {} }
  const text = fs.readFileSync(patchPath, 'utf8')
  const lines = text.replace(/\r\n/g, '\n').split('\n')

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.search(/\S/)

    // Form 1: list item `- id: dsh-memory` or `- name: dsh-prime-memory`
    const itemMatch = /^-\s+(id|name)\s*:\s*(.+)$/.exec(trimmed)
    if (itemMatch && isPrimeMemoryIdentifier(parseYamlScalar(itemMatch[2]))) {
      const parsed = parseIndentedYamlMap(lines, i + 1, indent + 1)
      const cfg =
        parsed.value && typeof parsed.value.config === 'object' && parsed.value.config !== null
          ? parsed.value.config
          : parsed.value
      return { found: true, raw: cfg }
    }

    // Form 2: mapping key `dsh-memory:` / `dsh-prime-memory:`
    const keyMatch = /^['"]?([^'":]+)['"]?\s*:\s*$/.exec(trimmed)
    if (keyMatch && isPrimeMemoryIdentifier(keyMatch[1])) {
      let nextIdx = i + 1
      while (nextIdx < lines.length && (!lines[nextIdx].trim() || lines[nextIdx].trim().startsWith('#'))) {
        nextIdx += 1
      }
      if (nextIdx < lines.length && lines[nextIdx].search(/\S/) > indent) {
        const parsed = parseIndentedYamlMap(lines, nextIdx, lines[nextIdx].search(/\S/))
        const cfg =
          parsed.value && typeof parsed.value.config === 'object' && parsed.value.config !== null
            ? parsed.value.config
            : parsed.value
        return { found: true, raw: cfg }
      }
      return { found: true, raw: {} }
    }
  }
  return { found: false, raw: {} }
}

function buildConfigPatchFromPrimeYaml(raw, scrubber) {
  // dsh-prime-memory nests runtime settings (directBaseURL, directApiKey, embedRemoteBaseURL, ...) under `config.live`.
  // Overlay only non-empty outer keys from `raw` so blank placeholders never shadow populated `raw.live` values.
  const hasLive = raw && typeof raw.live === 'object' && raw.live !== null && !Array.isArray(raw.live)
  let effective = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
  if (hasLive) {
    effective = { ...raw.live }
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'live') continue
      if (v !== undefined && v !== null && v !== '') effective[k] = v
    }
  }
  const patch = {}
  const distill = {}
  const embedding = {}
  const secretFields = []

  const directCopy = [
    'serverHost',
    'serverPort',
    'maxRecallCount',
    'maxRecallTokens',
    'enableAutoReflection',
    'compactionInterval',
    'enableAutoMerge',
    'enableAutoEvolve',
    'requireReview',
    'logLevel',
    'dbPath',
  ]
  for (const key of directCopy) {
    if (effective[key] !== undefined && effective[key] !== null) patch[key] = effective[key]
  }
  if (effective.bankMap && typeof effective.bankMap === 'object' && !Array.isArray(effective.bankMap)) {
    patch.bankMap = effective.bankMap
  }

  const distillMap = {
    directBaseURL: 'baseUrl',
    directBaseUrl: 'baseUrl',
    distillBaseURL: 'baseUrl',
    distillBaseUrl: 'baseUrl',
    directModel: 'model',
    distillModel: 'model',
    directProvider: 'provider',
    distillProvider: 'provider',
    directKind: 'kind',
    distillKind: 'kind',
    directApiKeyEnv: 'apiKeyEnv',
    distillApiKeyEnv: 'apiKeyEnv',
    directApiKey: 'apiKey',
    distillApiKey: 'apiKey',
    distillTimeoutMs: 'timeoutMs',
    reasoningEffort: 'reasoningEffort',
  }
  for (const [srcKey, dstKey] of Object.entries(distillMap)) {
    const val = effective[srcKey]
    if (val === undefined || val === null || val === '') continue
    distill[dstKey] = val
    if (dstKey === 'apiKey' && typeof val === 'string') {
      scrubber.add(val)
      secretFields.push(srcKey)
    }
  }
  if (Object.keys(distill).length > 0) {
    if (!distill.kind && (distill.baseUrl || distill.apiKey)) distill.kind = 'openai-compat'
    patch.distill = distill
  }

  const embedMap = {
    embedRemoteBaseURL: 'baseUrl',
    embedRemoteBaseUrl: 'baseUrl',
    embedBaseURL: 'baseUrl',
    embedBaseUrl: 'baseUrl',
    embedRemoteModel: 'model',
    embedModel: 'model',
    embedRemoteDimensions: 'dimensions',
    embedDimensions: 'dimensions',
    embedRemoteApiKeyEnv: 'apiKeyEnv',
    embedApiKeyEnv: 'apiKeyEnv',
    embedRemoteApiKey: 'apiKey',
    embedApiKey: 'apiKey',
    embedEnabled: 'enabled',
  }
  for (const [srcKey, dstKey] of Object.entries(embedMap)) {
    const val = effective[srcKey]
    if (val === undefined || val === null || val === '') continue
    embedding[dstKey] = val
    if (dstKey === 'apiKey' && typeof val === 'string') {
      scrubber.add(val)
      secretFields.push(srcKey)
    }
  }
  if (Object.keys(embedding).length > 0) {
    if (embedding.enabled === undefined && (embedding.baseUrl || embedding.model || embedding.apiKey)) {
      embedding.enabled = true
    }
    patch.embedding = embedding
  }

  // Register any additional secret-shaped raw/live keys with the scrubber.
  for (const source of [hasLive ? raw.live : null, raw, effective]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue
    for (const [k, v] of Object.entries(source)) {
      if (SECRET_KEY_RE.test(k) && typeof v === 'string' && v.trim()) {
        scrubber.add(v)
        if (!secretFields.includes(k)) secretFields.push(k)
      }
    }
  }

  return { patch, secretFields }
}

function tableExists(db, tableName) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1")
    .get(tableName)
  return row !== undefined
}

function getTableColumns(db, tableName) {
  if (!tableExists(db, tableName)) return new Set()
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all()
  return new Set(rows.map((r) => String(r.name)))
}

function parseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function parseJsonStringArray(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? '').trim()).filter(Boolean)
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map((x) => String(x ?? '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function toEpochMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
  }
  const str = String(value).trim()
  if (!str) return null
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const num = Number(str)
    if (!Number.isFinite(num)) return null
    return num > 0 && num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num)
  }
  const parsed = Date.parse(str)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null
}

function parseJsonValue(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return trimmed
  }
}

function isPlainNonEmptyObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
}

function isTruthyFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true'
}

function extractSupersededRef(meta) {
  const dshObj =
    meta.dsh_superseded && typeof meta.dsh_superseded === 'object' && !Array.isArray(meta.dsh_superseded)
      ? meta.dsh_superseded
      : null
  const supObj =
    meta.superseded && typeof meta.superseded === 'object' && !Array.isArray(meta.superseded)
      ? meta.superseded
      : null
  return String(
    dshObj?.by ?? supObj?.by ?? meta.dsh_superseded_by ?? meta.superseded_by ?? '',
  ).trim()
}

function isSupersededRecord(row, meta) {
  if (row.status === 'superseded') return true
  if (isTruthyFlag(meta.dsh_superseded) || isTruthyFlag(meta.superseded)) return true
  if (isPlainNonEmptyObject(meta.dsh_superseded) || isPlainNonEmptyObject(meta.superseded)) return true
  if (meta.status === 'superseded') return true
  for (const key of ['dsh_superseded_by', 'superseded_by', 'dsh_superseded_at', 'superseded_at', 'supersededAt']) {
    const v = meta[key]
    if (typeof v === 'string' && v.trim()) return true
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return true
  }
  return false
}

function parseRetireJournalFile(filePath) {
  if (!fs.existsSync(filePath)) return []
  const raw = fs.readFileSync(filePath, 'utf8').trim()
  if (!raw) return []

  const entries = []
  const pushItem = (item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return
    const hash = String(item.contentHash ?? item.content_hash ?? item.hash ?? '').trim().toLowerCase()
    if (!hash) return
    const rawReason = String(item.reason ?? 'manual').trim().toLowerCase()
    const reason = rawReason === 'conflict' ? 'conflict' : 'manual'
    const nodeId = item.nodeId ?? item.node_id ?? item.record_id
    const extKey = item.extKey ?? item.ext_key
    const at = toEpochMs(item.at ?? item.ts ?? item.timestamp) ?? 0
    entries.push({
      contentHash: hash,
      reason,
      ...(nodeId !== undefined && nodeId !== null ? { nodeId: String(nodeId) } : {}),
      ...(extKey !== undefined && extKey !== null ? { extKey: String(extKey) } : {}),
      at,
    })
  }

  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) pushItem(item)
      return entries
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) pushItem(item)
      return entries
    }
    pushItem(parsed)
    return entries
  } catch {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        pushItem(JSON.parse(trimmed))
      } catch {
        /* skip malformed line without aborting migration */
      }
    }
    return entries
  }
}

function parseMarkdownInput(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n')
  const match = FRONTMATTER_BLOCK_RE.exec(text)
  if (!match) return { frontmatter: {}, body: text }
  try {
    const doc = decodeMarkdownDoc(text)
    return { frontmatter: doc.frontmatter, body: doc.body }
  } catch {
    const parsed = parseIndentedYamlMap(match[1].split('\n'), 0, 0).value
    const body = text.slice(match[0].length)
    return { frontmatter: parsed, body }
  }
}

let activeScrubber = null

function extractMarkdownTitle(frontmatter, body, fallback) {
  if (typeof frontmatter.title === 'string' && frontmatter.title.trim()) {
    return frontmatter.title.trim().slice(0, 120)
  }
  const headingMatch = /^#\s+(.+)$/m.exec(String(body ?? ''))
  if (headingMatch && headingMatch[1].trim()) return headingMatch[1].trim().slice(0, 120)
  return fallback
}

function sanitizeMarkdownSlug(raw) {
  const cleaned = String(raw ?? '')
    .replace(/\.md$/i, '')
    .replace(/[^A-Za-z0-9_\u4e00-\u9fa5.-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80)
  return cleaned || 'untitled'
}

function collectMarkdownAssets(sourceMemoryDir) {
  const scenes = []
  const scenesRoot = path.join(sourceMemoryDir, 'scenes')
  if (fs.existsSync(scenesRoot) && fs.statSync(scenesRoot).isDirectory()) {
    const walk = (dir) => {
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, dirent.name)
        if (dirent.isDirectory()) {
          walk(full)
        } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
          const rel = path.relative(scenesRoot, full).replace(/\\/g, '/')
          const parts = rel.split('/')
          const raw = fs.readFileSync(full, 'utf8')
          const { frontmatter, body } = parseMarkdownInput(raw)
          let family = 'work'
          if (parts[0] === 'chat' || parts[0] === 'work') {
            family = parts[0]
          } else if (frontmatter.family === 'chat' || frontmatter.family === 'work') {
            family = frontmatter.family
          }
          const slug = sanitizeMarkdownSlug(path.basename(dirent.name, '.md'))
          scenes.push({ srcPath: full, family, slug, frontmatter, body })
        }
      }
    }
    walk(scenesRoot)
  }

  const personas = []
  for (const kind of ['chat', 'work']) {
    const fileName = kind === 'chat' ? 'persona-chat.md' : 'persona-work.md'
    const full = path.join(sourceMemoryDir, fileName)
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const { frontmatter, body } = parseMarkdownInput(fs.readFileSync(full, 'utf8'))
      personas.push({ srcPath: full, kind, fileName, frontmatter, body })
    }
  }
  return { scenes, personas }
}

function normalizeRouteHealthFile(rawText) {
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const sourceRoutes =
    parsed.version === 1 && parsed.routes && typeof parsed.routes === 'object' && !Array.isArray(parsed.routes)
      ? parsed.routes
      : parsed
  const routes = {}
  for (const [key, val] of Object.entries(sourceRoutes)) {
    if (!key || !val || typeof val !== 'object' || Array.isArray(val)) continue
    const chars = Number(val.lastGoodChunkChars ?? val.chunkChars ?? val.last_good_chunk_chars)
    const updatedAt = toEpochMs(val.updatedAt ?? val.updated_at) ?? Date.now()
    if (!Number.isFinite(chars) || chars <= 0) continue
    routes[key.toLowerCase()] = {
      lastGoodChunkChars: Math.max(500, Math.trunc(chars)),
      updatedAt,
      ...(toEpochMs(val.lastFailureAt ?? val.last_failure_at)
        ? { lastFailureAt: toEpochMs(val.lastFailureAt ?? val.last_failure_at) }
        : {}),
      ...(typeof (val.lastError ?? val.last_error) === 'string' && (val.lastError ?? val.last_error)
        ? { lastError: String(val.lastError ?? val.last_error).slice(0, 240) }
        : {}),
    }
  }
  return { version: 1, routes }
}

function createBankResolver(bankMap) {
  const cache = new Map()
  let missingCount = 0
  let existingCount = 0
  return {
    resolve(rawWorkspaceId) {
      const key = String(rawWorkspaceId ?? '').trim()
      if (cache.has(key)) return cache.get(key)
      let res
      if (!key || key.toLowerCase() === 'global') {
        res = { bankId: 'global', repoKey: 'global', workspaceId: null, isGit: false, missing: false }
      } else if (REPO_SCOPE_RE.test(key)) {
        const lower = key.toLowerCase()
        res = { bankId: lower, repoKey: lower, workspaceId: null, isGit: false, missing: false }
      } else {
        const exists = fs.existsSync(key)
        const resolved = resolveBank(key, { bankMap })
        res = { ...resolved, missing: !exists }
        if (exists) existingCount += 1
        else missingCount += 1
      }
      cache.set(key, res)
      return res
    },
    stats() {
      return { unique: cache.size, existing: existingCount, missing: missingCount }
    },
  }
}

function selectAllRows(db, tableName, orderBy = '') {
  if (!db || !tableExists(db, tableName)) return []
  const sql = `SELECT * FROM ${tableName}${orderBy ? ` ORDER BY ${orderBy}` : ''}`
  return db.prepare(sql).all().map((row) => ({ ...row }))
}

function resolveUniqueNodeName(db, treeType, dirPath, baseName, extKey, excludeId) {
  const taken = db.prepare(
    'SELECT 1 FROM nodes WHERE tree_type = ? AND path = ? AND name = ? AND id <> ? LIMIT 1',
  )
  const cleanBase = sanitizeSegment(baseName) || 'memory'
  if (taken.get(treeType, dirPath, cleanBase, excludeId) === undefined) return cleanBase
  const shortId = crypto.createHash('sha256').update(extKey).digest('hex').slice(0, 8)
  const candidate = disambiguateName(cleanBase, shortId)
  if (taken.get(treeType, dirPath, candidate, excludeId) === undefined) return candidate
  for (let i = 2; i < 1000; i += 1) {
    const next = disambiguateName(cleanBase, `${shortId.slice(0, 5)}${i}`)
    if (taken.get(treeType, dirPath, next, excludeId) === undefined) return next
  }
  return disambiguateName(cleanBase, crypto.randomBytes(4).toString('hex'))
}

function ensureDirectoryChain(db, treeType, dirPath, source, visibility, family, nowMs) {
  const segments = dirPath.split('/').filter(Boolean)
  let parentId = null
  let walked = ''
  const findStmt = db.prepare('SELECT id FROM nodes WHERE tree_type = ? AND path = ? AND name = ? LIMIT 1')
  const insertStmt = db.prepare(`
    INSERT INTO nodes (
      tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id,
      visibility, family, reinforce_count, is_pinned, source, status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, ?, ?, 1, 0, ?, 'confirmed', ?, ?)
  `)
  for (const seg of segments) {
    walked += `/${seg}`
    const fullDir = `${walked}/`
    const existing = findStmt.get(treeType, fullDir, seg)
    if (existing) {
      parentId = Number(existing.id)
      continue
    }
    const ident = derivePartition({ treeType, dirPath: fullDir, name: seg })
    const res = insertStmt.run(
      treeType,
      parentId,
      fullDir,
      seg,
      ident.scope,
      ident.charId,
      visibility,
      family,
      source,
      nowMs,
      nowMs,
    )
    parentId = Number(res.lastInsertRowid)
  }
  return parentId
}

function mapSourceRecordIds(rawJson, recordIdToNodeId, validNodeIds) {
  const rawIds = parseJsonStringArray(rawJson)
  const mapped = []
  const unmapped = []
  const seen = new Set()
  for (const rid of rawIds) {
    const resolved = recordIdToNodeId.get(rid)
    if (resolved !== undefined) {
      const s = String(resolved)
      if (!seen.has(s)) {
        seen.add(s)
        mapped.push(s)
      }
    } else if (/^\d+$/.test(rid) && validNodeIds.has(Number(rid))) {
      if (!seen.has(rid)) {
        seen.add(rid)
        mapped.push(rid)
      }
    } else {
      unmapped.push(rid)
    }
  }
  mapped.sort()
  return { mapped, unmapped }
}

function normalizeTokenCostRow(row, bankResolver) {
  const ts = toEpochMs(row.ts) ?? 0
  const kind = String(row.kind ?? row.layer ?? 'unknown').trim() || 'unknown'
  const model = row.model ?? null
  const provider = row.provider ?? null
  const harness = row.harness ?? 'dsh'
  const bankId = row.bank_id ? bankResolver.resolve(row.bank_id).bankId : null
  const hasInputTokens = row.input_tokens !== undefined && row.input_tokens !== null && row.input_tokens !== ''
  const hasInputChars = row.input_chars !== undefined && row.input_chars !== null && row.input_chars !== ''
  const inTok = hasInputTokens
    ? Math.max(0, Math.trunc(Number(row.input_tokens) || 0))
    : hasInputChars
      ? Math.max(0, Math.trunc(Number(row.input_chars) || 0))
      : 0
  const outTok = Math.max(0, Math.trunc(Number(row.output_tokens ?? 0) || 0))
  const reasoningTok = Math.max(0, Math.trunc(Number(row.reasoning_tokens ?? 0) || 0))
  const hasExplicitTotal = row.total_tokens !== undefined && row.total_tokens !== null && row.total_tokens !== ''
  const totTok = hasExplicitTotal
    ? Math.max(0, Math.trunc(Number(row.total_tokens) || 0))
    : inTok + outTok + reasoningTok
  const costUsd = Math.max(0, Number(row.cost_usd ?? 0) || 0)
  return {
    ts,
    kind,
    model,
    provider,
    harness,
    bankId,
    inTok,
    outTok,
    reasoningTok,
    totTok,
    costUsd,
    hasInputChars,
    inputChars: hasInputChars ? Math.max(0, Math.trunc(Number(row.input_chars) || 0)) : null,
  }
}

function tokenCostSignature(norm) {
  return JSON.stringify([
    norm.ts,
    norm.kind,
    norm.model,
    norm.provider,
    norm.harness,
    norm.bankId,
    norm.inTok,
    norm.outTok,
    norm.totTok,
    Math.round(norm.costUsd * 1e9),
  ])
}

function computePlan({ opts, scrubber, bankResolver, sourceMemDb, targetReadDb, sourceJournalEntries, assets }) {
  const existingJournalPath = path.join(opts.home, 'retire-journal.jsonl')
  const existingJournalEntries = parseRetireJournalFile(existingJournalPath)
  const existingHashes = new Set(existingJournalEntries.map((e) => e.contentHash))
  const tombstoneHashes = new Set(existingHashes)
  let newJournalEntries = 0
  for (const entry of sourceJournalEntries) {
    if (!tombstoneHashes.has(entry.contentHash)) {
      tombstoneHashes.add(entry.contentHash)
      newJournalEntries += 1
    }
  }

  const targetLeaves = []
  if (targetReadDb && tableExists(targetReadDb, 'nodes')) {
    const cols = getTableColumns(targetReadDb, 'nodes')
    const extSel = cols.has('ext_key') ? 'ext_key' : 'NULL AS ext_key'
    const rows = targetReadDb
      .prepare(`SELECT id, tree_type, status, content, ${extSel} FROM nodes WHERE is_leaf = 1 ORDER BY id ASC`)
      .all()
    for (const r of rows) targetLeaves.push({ ...r })
  }

  const leafById = new Map(targetLeaves.map((r) => [Number(r.id), r]))
  const leafByExtKey = new Map()
  for (const r of targetLeaves) {
    if (typeof r.ext_key === 'string' && r.ext_key.trim()) leafByExtKey.set(r.ext_key.trim(), r)
  }

  const records = selectAllRows(sourceMemDb, 'l1_records', 'record_id ASC')
  const touchedIds = new Set()
  const claimedLegacyIds = new Set()
  let reconciled = 0
  let alreadyMigrated = 0
  let inserted = 0
  let superseded = 0
  let skippedTombstones = 0
  let resurrectedTombstones = 0
  let duplicateLegacyExtKeys = 0

  for (const row of records) {
    const recordId = String(row.record_id ?? '').trim()
    if (!recordId) continue
    const primeExtKey = `prime:${recordId}`
    const meta = parseJsonObject(row.metadata_json)
    const contentHash = normalizedContentHash(String(row.content ?? ''))
    const metaHash = typeof meta.content_hash === 'string' ? meta.content_hash.trim().toLowerCase() : ''
    const isSup = isSupersededRecord(row, meta)
    bankResolver.resolve(row.workspace_id)

    const existingByPrime = leafByExtKey.get(primeExtKey)
    if (existingByPrime) {
      const pid = Number(existingByPrime.id)
      touchedIds.add(pid)
      claimedLegacyIds.add(pid)
      reconciled += 1
      alreadyMigrated += 1
      const existingHash = normalizedContentHash(String(existingByPrime.content ?? ''))
      const isTomb = tombstoneHashes.has(contentHash) || tombstoneHashes.has(existingHash) || (metaHash && tombstoneHashes.has(metaHash))
      if (isTomb && !HISTORICAL_STATUSES.has(String(existingByPrime.status))) {
        skippedTombstones += 1
      } else if (isSup || existingByPrime.status === 'superseded') {
        superseded += 1
      }
      continue
    }

    const legacyMatch = TLMEMORY_EXT_RE.exec(String(row.ext_key ?? '').trim())
    const legacyTarget = legacyMatch ? leafById.get(Number(legacyMatch[1])) : undefined
    if (legacyTarget) {
      const lid = Number(legacyTarget.id)
      if (!claimedLegacyIds.has(lid)) {
        claimedLegacyIds.add(lid)
        touchedIds.add(lid)
        reconciled += 1
        const existingHash = normalizedContentHash(String(legacyTarget.content ?? ''))
        const isTomb = tombstoneHashes.has(contentHash) || tombstoneHashes.has(existingHash) || (metaHash && tombstoneHashes.has(metaHash))
        if (isTomb) skippedTombstones += 1
        if (isSup || legacyTarget.status === 'superseded') superseded += 1
        continue
      }
      // Duplicate tlmemory:<id> claimed by another l1_records row: treat as distinct prime:* leaf.
      duplicateLegacyExtKeys += 1
    }

    if (tombstoneHashes.has(contentHash) || (metaHash && tombstoneHashes.has(metaHash))) {
      skippedTombstones += 1
      continue
    }

    inserted += 1
    if (isSup) superseded += 1
  }

  const legacyOnly = targetLeaves.length - touchedIds.size
  const total = reconciled + inserted + legacyOnly

  const graphNodesCount = sourceMemDb && tableExists(sourceMemDb, 'graph_nodes')
    ? Number(sourceMemDb.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get().c)
    : 0
  const graphEdgesCount = sourceMemDb && tableExists(sourceMemDb, 'graph_edges')
    ? Number(sourceMemDb.prepare('SELECT COUNT(*) AS c FROM graph_edges').get().c)
    : 0
  const graphConceptsCount = sourceMemDb && tableExists(sourceMemDb, 'graph_concepts')
    ? Number(sourceMemDb.prepare('SELECT COUNT(*) AS c FROM graph_concepts').get().c)
    : 0
  const receiptsCount = sourceMemDb && tableExists(sourceMemDb, 'l1_receipts')
    ? Number(sourceMemDb.prepare('SELECT COUNT(*) AS c FROM l1_receipts').get().c)
    : 0
  const tokenCostCount = sourceMemDb && tableExists(sourceMemDb, 'token_cost')
    ? Number(sourceMemDb.prepare('SELECT COUNT(*) AS c FROM token_cost').get().c)
    : 0

  return {
    records,
    tombstoneHashes,
    newJournalEntries,
    counts: {
      reconciled,
      alreadyMigrated,
      superseded,
      inserted,
      legacyOnly,
      total,
      skippedTombstones,
      resurrectedTombstones,
      duplicateLegacyExtKeys,
      scenes: assets.scenes.length,
      personas: assets.personas.length,
      graphNodes: graphNodesCount,
      graphEdges: graphEdgesCount,
      graphConcepts: graphConceptsCount,
      l1Receipts: receiptsCount,
      tokenCost: tokenCostCount,
    },
    scrubber,
  }
}

function classifyPrimeRow(row, bankResolver) {
  const rawType = String(row.type ?? '').trim()
  const memType = rawType && isKnownMemoryType(rawType) ? rawType : rawType || DOWNGRADE_TARGET
  const rawFamily = String(row.family ?? '').trim().toLowerCase()
  const family = rawFamily === 'chat' || rawFamily === 'work' ? rawFamily : familyOfType(memType)
  const rawWs = String(row.workspace_id ?? '').trim()
  const rawScope = String(row.scope ?? '').trim().toLowerCase()
  const resolved = bankResolver.resolve(rawWs)
  const isGlobal = !rawWs || rawWs.toLowerCase() === 'global' || (rawScope === 'global' && family === 'chat')
  const treeType = isGlobal ? 'global' : resolved.bankId
  const visibility = treeType === 'global' ? 'global' : 'workspace'
  const partition = isPartition(rawScope) ? rawScope : family === 'work' ? 'work' : 'core'
  const sceneName = String(row.scene_name ?? '').trim() || 'general'
  return { memType, family, resolved, treeType, visibility, partition, sceneName }
}

function mergePrimeMetadata(existingJson, primeMeta, row, rawValidFrom, rawValidTo) {
  const existing = parseJsonObject(existingJson)
  const merged = { ...existing, ...primeMeta }
  merged.prime_record_id = String(row.record_id)
  if (row.version !== undefined && row.version !== null) merged.prime_version = row.version
  if (rawValidFrom) merged.prime_valid_from = rawValidFrom
  if (rawValidTo) merged.prime_valid_to = rawValidTo
  if (row.repo_key_name) merged.repo_key_name = String(row.repo_key_name)
  if (row.repo_key_owner) merged.repo_key_owner = String(row.repo_key_owner)
  // Preserve existing reserved tl_* keys from legacy metadata.
  for (const [k, v] of Object.entries(existing)) {
    if (k.startsWith('tl_')) merged[k] = v
  }
  return JSON.stringify(merged)
}

function formatReport(opts, counts, bankStats, secretFields, backupInfo, yamlFound, scrubber) {
  const lines = [
    `=== tlmemory v3 Migration Report (${opts.dryRun ? 'DRY RUN' : 'APPLIED'}) ===`,
    `Source memory: ${opts.sourceMemory}`,
    `Target DB:     ${opts.targetDb}`,
    `Home dir:      ${opts.home}`,
    `Cordis patch:  ${yamlFound ? 'dsh-memory block detected' : 'none detected'}`,
    `Secret fields: ${secretFields.length > 0 ? secretFields.map((k) => `${k}=[REDACTED]`).join(', ') : 'none'}`,
    `Auth token:    ${opts.dryRun ? '[would ensure 0600]' : '[ensured 0600]'}`,
    `Workspaces:    ${bankStats.unique} unique (${bankStats.existing} existing, ${bankStats.missing} missing hashed)`,
    `Leaves:        ${counts.reconciled} reconciled (${counts.superseded} superseded), ${counts.inserted} inserted, ${counts.legacyOnly} legacy-only, ${counts.total} total`,
    `Tombstones:    ${counts.skippedTombstones} tombstones skipped, ${counts.resurrectedTombstones} tombstones resurrected`,
    ...(counts.duplicateLegacyExtKeys > 0
      ? [`Duplicate refs: ${counts.duplicateLegacyExtKeys} duplicate tlmemory:<id> inserted as distinct prime:* leaves`]
      : []),
    `Assets:        ${counts.scenes} scenes, ${counts.personas} personas`,
    `Aux tables:    ${counts.graphNodes} graph_nodes, ${counts.graphEdges} graph_edges, ${counts.graphConcepts} graph_concepts, ${counts.l1Receipts} l1_receipts, ${counts.tokenCost} token_cost`,
  ]
  if (backupInfo) {
    lines.push(
      `Backup dir:    ${backupInfo.backupDir}`,
      `Backup check:  memory.db=${backupInfo.quickCheck.memoryDb}, tlmemory.db=${backupInfo.quickCheck.tlmemoryDb}, sha256=${backupInfo.aggregateSha256}`,
    )
  }
  return scrubber.scrub(`${lines.join('\n')}\n`)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const scrubber = makeScrubber()
  activeScrubber = scrubber
  const sourceMemoryDbPath = path.join(opts.sourceMemory, 'memory.db')

  // Extract cordis.patch.yml config without ever logging raw secret values.
  const yamlInfo = extractDshMemoryYamlConfig(opts.cordisPatch)
  const { patch: configPatch, secretFields } = buildConfigPatchFromPrimeYaml(yamlInfo.raw, scrubber)
  const bankMap = configPatch.bankMap && typeof configPatch.bankMap === 'object' ? configPatch.bankMap : {}
  const bankResolver = createBankResolver(bankMap)

  const sourceJournalEntries = parseRetireJournalFile(path.join(opts.sourceMemory, 'retire-journal.jsonl'))
  const assets = collectMarkdownAssets(opts.sourceMemory)

  const sourceMemDb = fs.existsSync(sourceMemoryDbPath)
    ? new DatabaseSync(sourceMemoryDbPath, { readOnly: true })
    : null
  const targetReadDb = fs.existsSync(opts.targetDb)
    ? new DatabaseSync(opts.targetDb, { readOnly: true })
    : null

  let plan
  try {
    plan = computePlan({ opts, scrubber, bankResolver, sourceMemDb, targetReadDb, sourceJournalEntries, assets })
  } finally {
    if (opts.dryRun) {
      sourceMemDb?.close()
      targetReadDb?.close()
    } else {
      targetReadDb?.close()
    }
  }

  if (opts.dryRun) {
    process.stdout.write(formatReport(opts, plan.counts, bankResolver.stats(), secretFields, null, yamlInfo.found, scrubber))
    return
  }

  let backupInfo = null
  try {
    // 1. Read-only snapshot backup + PRAGMA quick_check + SHA-256 manifest.
    backupInfo = createMigrationBackup(opts.sourceMemory, opts.targetDb, opts.home)

    // 2. Private 0600 config.json + auth.token (never logged).
    if (yamlInfo.found && Object.keys(configPatch).length > 0) {
      savePrivateConfig(configPatch, opts.home)
    } else if (!fs.existsSync(path.join(opts.home, 'config.json'))) {
      savePrivateConfig({ dbPath: opts.targetDb }, opts.home)
    }
    const token = ensureAuthToken(opts.home)
    scrubber.add(token)

    // 3. Import retire-journal.jsonl first (tombstones block resurrection; fail loudly if read-only/corrupt).
    const journalPath = path.join(opts.home, 'retire-journal.jsonl')
    const journal = new RetireJournal(journalPath)
    if (journal.isReadOnly()) {
      throw new Error(`Refusing migration: retire journal is read-only or corrupt (${journalPath})`)
    }
    for (const entry of sourceJournalEntries) {
      if (!journal.has(entry.contentHash)) {
        const ok = journal.append(entry)
        if (!ok) {
          throw new Error(`Failed to persist tombstone entry to retire journal (${journalPath})`)
        }
      }
    }
    const tombstoneHashes = new Set([...plan.tombstoneHashes, ...journal.all()])

    // 4. Initialize v3 schema using MemoryDB (zero duplicated DDL), then close before atomic write transaction.
    const schemaDb = new MemoryDB(opts.targetDb)
    schemaDb.close()

    const targetDb = openDatabase(opts.targetDb)
    targetDb.pragma('foreign_keys = ON')
    targetDb.pragma('busy_timeout = 5000')

    const nowMs = Date.now()
    let graphSkippedEdges = 0
    let graphSkippedConceptEdges = 0
    let graphSkippedMissingRefEdges = 0

    try {
      targetDb.transaction(() => {
        const existingLeaves = targetDb
          .prepare('SELECT * FROM nodes WHERE is_leaf = 1 ORDER BY id ASC')
          .all()
        const leafById = new Map(existingLeaves.map((r) => [Number(r.id), r]))
        const leafByExtKey = new Map()
        const validNodeIds = new Set(existingLeaves.map((r) => Number(r.id)))
        for (const r of existingLeaves) {
          if (typeof r.ext_key === 'string' && r.ext_key.trim()) leafByExtKey.set(r.ext_key.trim(), r)
        }

        const recordIdToNodeId = new Map()
        const nodeIdToBank = new Map(existingLeaves.map((r) => [Number(r.id), String(r.tree_type ?? 'global')]))
        const claimedLegacyIds = new Set()
        const pendingSupersededRefs = []

        const updateOverlapStmt = targetDb.prepare(`
          UPDATE nodes SET
            ext_key = ?, visibility = ?, family = ?, mem_type = ?, priority = ?,
            scene_name = ?, workspace_id = ?, repo_key = ?, applicability = ?,
            harness = ?, session_id = ?, content_hash = ?, valid_from = ?, valid_to = ?,
            persistence = ?, metadata_json = ?, status = ?, updated_at = ?
          WHERE id = ?
        `)

        const insertLeafStmt = targetDb.prepare(`
          INSERT INTO nodes (
            tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id,
            reinforce_count, is_pinned, source, status, ext_key,
            visibility, family, mem_type, fact_kind, priority, scene_name,
            workspace_id, repo_key, applicability, harness, branch, session_id,
            content_hash, valid_from, valid_to, persistence, metadata_json,
            created_at, updated_at
          )
          VALUES (
            ?, ?, ?, ?, 1, ?, ?, ?, ?, ?,
            1, 0, ?, ?, ?,
            ?, ?, ?, NULL, ?, ?,
            ?, ?, ?, ?, NULL, ?,
            ?, ?, ?, ?, ?,
            ?, ?
          )
        `)

        for (const row of plan.records) {
          const recordId = String(row.record_id ?? '').trim()
          if (!recordId) continue
          const primeExtKey = `prime:${recordId}`
          const meta = parseJsonObject(row.metadata_json)
          const rawValidFrom = typeof row.valid_from === 'string' && row.valid_from.trim() ? row.valid_from.trim() : null
          const rawValidTo = typeof row.valid_to === 'string' && row.valid_to.trim() ? row.valid_to.trim() : null
          const validFrom = toEpochMs(row.valid_from)
          const validTo = toEpochMs(row.valid_to)
          const incomingContent = String(row.content ?? '')
          const incomingHash = normalizedContentHash(incomingContent)
          const metaHash = typeof meta.content_hash === 'string' ? meta.content_hash.trim().toLowerCase() : ''
          const isSup = isSupersededRecord(row, meta)
          const info = classifyPrimeRow(row, bankResolver)
          const priority = Number.isFinite(Number(row.priority)) ? Math.trunc(Number(row.priority)) : 0
          const supRef = extractSupersededRef(meta)

          const existingPrime = leafByExtKey.get(primeExtKey)
          const legacyMatch = TLMEMORY_EXT_RE.exec(String(row.ext_key ?? '').trim())
          const legacyCandidate = legacyMatch ? leafById.get(Number(legacyMatch[1])) : undefined
          const targetRow =
            existingPrime ??
            (legacyCandidate && !claimedLegacyIds.has(Number(legacyCandidate.id)) ? legacyCandidate : undefined)

          if (targetRow) {
            const nodeId = Number(targetRow.id)
            claimedLegacyIds.add(nodeId)
            const preservedContent = String(targetRow.content ?? '').trim() ? String(targetRow.content) : incomingContent
            const preservedHash = normalizedContentHash(preservedContent)
            const isTomb =
              tombstoneHashes.has(incomingHash) ||
              tombstoneHashes.has(preservedHash) ||
              (metaHash && tombstoneHashes.has(metaHash))
            const currentStatus = String(targetRow.status ?? 'confirmed')
            let nextStatus = currentStatus
            if (isSup && currentStatus !== 'retired') {
              nextStatus = 'superseded'
            } else if (isTomb && !HISTORICAL_STATUSES.has(currentStatus)) {
              nextStatus = 'retired'
            }
            const nextUpdatedAt = Math.max(
              Number(targetRow.updated_at ?? 0) || 0,
              toEpochMs(row.updated_time) ?? 0,
            ) || nowMs
            const nextMeta = mergePrimeMetadata(targetRow.metadata_json, meta, row, rawValidFrom, rawValidTo)
            const preservedVisibility =
              targetRow.visibility && String(targetRow.visibility).trim()
                ? String(targetRow.visibility)
                : targetRow.tree_type === 'global'
                  ? 'global'
                  : 'workspace'
            const preservedFamily =
              targetRow.scope === 'rp' || targetRow.scope === 'lore'
                ? 'chat'
                : info.family

            updateOverlapStmt.run(
              primeExtKey,
              preservedVisibility,
              preservedFamily,
              info.memType,
              priority,
              info.sceneName,
              info.resolved.workspaceId ?? (row.workspace_id ? String(row.workspace_id) : null),
              info.resolved.repoKey,
              row.applicability ? String(row.applicability) : null,
              targetRow.harness ? String(targetRow.harness) : 'dsh',
              row.session_id ? String(row.session_id) : null,
              preservedHash,
              validFrom,
              validTo,
              row.persistence ? String(row.persistence) : null,
              nextMeta,
              nextStatus,
              nextUpdatedAt,
              nodeId,
            )

            recordIdToNodeId.set(recordId, nodeId)
            leafByExtKey.set(primeExtKey, { ...targetRow, ext_key: primeExtKey, status: nextStatus, metadata_json: nextMeta })
            if (supRef) pendingSupersededRefs.push({ oldId: nodeId, refRecordId: supRef })
            continue
          }

          if (tombstoneHashes.has(incomingHash) || (metaHash && tombstoneHashes.has(metaHash))) {
            continue
          }

          const dirPath = buildSyntheticPath(info.family, info.sceneName, info.memType)
          const parentId = ensureDirectoryChain(
            targetDb,
            info.treeType,
            dirPath,
            'prime-migrate',
            info.visibility,
            info.family,
            nowMs,
          )
          const baseName = sanitizeSegment(row.name || info.sceneName || recordId.slice(0, 12)) || 'memory'
          const finalName = resolveUniqueNodeName(targetDb, info.treeType, dirPath, baseName, primeExtKey, -1)
          const createdAt = toEpochMs(row.created_time) ?? toEpochMs(row.timestamp_start) ?? nowMs
          const updatedAt = toEpochMs(row.updated_time) ?? createdAt
          const status = isSup ? 'superseded' : 'confirmed'
          const metaJson = mergePrimeMetadata(null, meta, row, rawValidFrom, rawValidTo)
          const keywords = [info.memType, info.sceneName].map(sanitizeSegment).filter(Boolean).join(' ')
          const tags = [info.family, sanitizeSegment(info.sceneName)].filter(Boolean).join(' ')
          const res = insertLeafStmt.run(
            info.treeType,
            parentId,
            dirPath,
            finalName,
            incomingContent.trim(),
            keywords,
            tags,
            info.partition,
            '',
            'prime-migrate',
            status,
            primeExtKey,
            info.visibility,
            info.family,
            info.memType,
            priority,
            info.sceneName,
            info.resolved.workspaceId ?? (row.workspace_id ? String(row.workspace_id) : null),
            info.resolved.repoKey,
            row.applicability ? String(row.applicability) : null,
            'dsh',
            row.session_id ? String(row.session_id) : null,
            incomingHash,
            validFrom,
            validTo,
            row.persistence ? String(row.persistence) : null,
            metaJson,
            createdAt,
            updatedAt,
          )
          const newId = Number(res.lastInsertRowid)
          validNodeIds.add(newId)
          nodeIdToBank.set(newId, info.treeType)
          recordIdToNodeId.set(recordId, newId)
          leafByExtKey.set(primeExtKey, { id: newId, tree_type: info.treeType, ext_key: primeExtKey, status })
          if (supRef) pendingSupersededRefs.push({ oldId: newId, refRecordId: supRef })
        }

        // Link superseded_by / merged_into references when resolvable inside the same bank.
        if (pendingSupersededRefs.length > 0) {
          const getBank = targetDb.prepare('SELECT tree_type FROM nodes WHERE id = ?')
          const setMerged = targetDb.prepare('UPDATE nodes SET merged_into = ? WHERE id = ?')
          for (const ref of pendingSupersededRefs) {
            const newId = recordIdToNodeId.get(ref.refRecordId)
            if (newId === undefined || newId === ref.oldId) continue
            const oldRow = getBank.get(ref.oldId)
            const newRow = getBank.get(newId)
            if (oldRow && newRow && oldRow.tree_type === newRow.tree_type) {
              setMerged.run(newId, ref.oldId)
            }
          }
        }

        // Migrate graph_nodes, graph_edges, graph_concepts supporting exact live dsh-prime-memory columns.
        const graphNodeIdMap = new Map()
        for (const gn of selectAllRows(sourceMemDb, 'graph_nodes')) {
          const srcId = String(gn.node_id ?? gn.id ?? '').trim()
          const name = String(gn.name ?? '').trim()
          if (!srcId || !name) continue
          const resolvedBank = gn.bank_id
            ? bankResolver.resolve(gn.bank_id)
            : gn.workspace_id
              ? bankResolver.resolve(gn.workspace_id)
              : { bankId: 'global' }
          const bankId = resolvedBank.bankId || 'global'
          const kind = String(gn.type ?? gn.kind ?? 'entity').trim() || 'entity'
          const normName = String(gn.norm_name ?? name).trim().toLowerCase()
          const families = parseJsonStringArray(gn.families_json)
          const family =
            gn.family === 'chat'
              ? 'chat'
              : gn.family === 'work'
                ? 'work'
                : families.includes('work')
                  ? 'work'
                  : families.includes('chat')
                    ? 'chat'
                    : 'work'
          const scope = isPartition(gn.scope) ? gn.scope : family === 'chat' ? 'core' : 'work'
          const summary = gn.current_state ?? gn.summary ?? null
          const props = parseJsonObject(gn.props_json)
          const remapped = mapSourceRecordIds(
            gn.source_record_ids_json ?? gn.node_ids_json ?? props.sourceNodeIds,
            recordIdToNodeId,
            validNodeIds,
          )
          props.sourceNodeIds = remapped.mapped
          if (remapped.unmapped.length > 0) props.legacySourceRecordIds = remapped.unmapped
          if (gn.aliases_json !== undefined) props.aliases = parseJsonStringArray(gn.aliases_json)
          if (gn.tags_json !== undefined) props.tags = parseJsonStringArray(gn.tags_json)
          if (gn.facts_json !== undefined) props.facts = parseJsonValue(gn.facts_json)
          if (gn.status !== undefined && gn.status !== null) props.status = String(gn.status)
          if (gn.confidence !== undefined && gn.confidence !== null && Number.isFinite(Number(gn.confidence))) {
            props.confidence = Number(gn.confidence)
          }
          if (gn.families_json !== undefined) props.families = families
          const existing = targetDb
            .prepare('SELECT id FROM graph_nodes WHERE bank_id = ? AND kind = ? AND norm_name = ? LIMIT 1')
            .get(bankId, kind, normName)
          let targetId = existing ? String(existing.id) : srcId
          if (!existing) {
            const pkTaken = targetDb.prepare('SELECT 1 FROM graph_nodes WHERE id = ? LIMIT 1').get(targetId)
            if (pkTaken !== undefined) {
              targetId = `prime:${srcId}:${crypto.createHash('sha256').update(`${bankId}\0${kind}\0${normName}`).digest('hex').slice(0, 8)}`
            }
          }
          const createdAt = toEpochMs(gn.created_time ?? gn.created_at) ?? nowMs
          const updatedAt = toEpochMs(gn.updated_time ?? gn.updated_at) ?? createdAt
          targetDb
            .prepare(`
              INSERT INTO graph_nodes (id, bank_id, scope, family, char_id, kind, name, norm_name, summary, props_json, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(bank_id, kind, norm_name) DO UPDATE SET
                name = excluded.name,
                scope = excluded.scope,
                family = excluded.family,
                summary = COALESCE(excluded.summary, graph_nodes.summary),
                props_json = excluded.props_json,
                updated_at = excluded.updated_at
            `)
            .run(
              targetId,
              bankId,
              scope,
              family,
              normalizeCharId(gn.char_id),
              kind,
              name,
              normName,
              summary,
              JSON.stringify(props),
              createdAt,
              updatedAt,
            )
          graphNodeIdMap.set(srcId, targetId)
        }

        const conceptRows = selectAllRows(sourceMemDb, 'graph_concepts')
        const conceptNodeIds = new Set(
          conceptRows.map((gc) => String(gc.concept_id ?? gc.id ?? '').trim()).filter(Boolean),
        )
        const edgeStatusRank = (row) => {
          const st = String(row?.status ?? '').trim().toLowerCase()
          if (st === 'active') return 2
          if (st === 'superseded' || st === 'archived') return 0
          return 1
        }
        // Sort active edges last so ON CONFLICT DO UPDATE preserves active edges over superseded/archived duplicates.
        const sortedGraphEdges = selectAllRows(sourceMemDb, 'graph_edges').slice().sort((a, b) => {
          const rankDiff = edgeStatusRank(a) - edgeStatusRank(b)
          if (rankDiff !== 0) return rankDiff
          const aTs = toEpochMs(a.updated_time ?? a.updated_at) ?? 0
          const bTs = toEpochMs(b.updated_time ?? b.updated_at) ?? 0
          return aTs - bTs
        })
        for (const ge of sortedGraphEdges) {
          const edgeId = String(ge.edge_id ?? ge.id ?? '').trim()
          const rawSrcId = String(ge.from_node_id ?? ge.src_id ?? '').trim()
          const rawDstId = String(ge.to_node_id ?? ge.dst_id ?? '').trim()
          const srcMapped = graphNodeIdMap.get(rawSrcId)
          const dstMapped = graphNodeIdMap.get(rawDstId)
          if (!edgeId || !srcMapped || !dstMapped) {
            graphSkippedEdges += 1
            if (conceptNodeIds.has(rawSrcId) || conceptNodeIds.has(rawDstId)) {
              graphSkippedConceptEdges += 1
            } else {
              graphSkippedMissingRefEdges += 1
            }
            continue
          }
          const bankId = ge.bank_id ? bankResolver.resolve(ge.bank_id).bankId : 'global'
          const relation = String(ge.relation ?? 'related').trim() || 'related'
          const rawWeight = ge.confidence ?? ge.weight
          const weight = Number.isFinite(Number(rawWeight)) ? Number(rawWeight) : 1.0
          const props = parseJsonObject(ge.props_json)
          const remapped = mapSourceRecordIds(
            ge.source_record_ids_json ?? props.sourceNodeIds,
            recordIdToNodeId,
            validNodeIds,
          )
          props.sourceNodeIds = remapped.mapped
          if (remapped.unmapped.length > 0) props.legacySourceRecordIds = remapped.unmapped
          if (ge.status !== undefined && ge.status !== null) props.status = String(ge.status)
          if (ge.valid_from !== undefined && ge.valid_from !== null && String(ge.valid_from).trim() !== '') {
            props.valid_from = String(ge.valid_from).trim()
          }
          if (ge.valid_to !== undefined && ge.valid_to !== null && String(ge.valid_to).trim() !== '') {
            props.valid_to = String(ge.valid_to).trim()
          }
          if (ge.confidence !== undefined && ge.confidence !== null && Number.isFinite(Number(ge.confidence))) {
            props.confidence = Number(ge.confidence)
          }
          const existingEdge = targetDb
            .prepare('SELECT id FROM graph_edges WHERE bank_id = ? AND src_id = ? AND dst_id = ? AND relation = ? LIMIT 1')
            .get(bankId, srcMapped, dstMapped, relation)
          let targetEdgeId = existingEdge ? String(existingEdge.id) : edgeId
          if (!existingEdge) {
            const pkTaken = targetDb.prepare('SELECT 1 FROM graph_edges WHERE id = ? LIMIT 1').get(targetEdgeId)
            if (pkTaken !== undefined) {
              targetEdgeId = `prime:${edgeId}:${crypto.createHash('sha256').update(`${bankId}\0${srcMapped}\0${dstMapped}\0${relation}`).digest('hex').slice(0, 8)}`
            }
          }
          const sourceNodeId = remapped.mapped.length > 0 ? Number(remapped.mapped[0]) : null
          const createdAt = toEpochMs(ge.created_time ?? ge.created_at) ?? nowMs
          const updatedAt = toEpochMs(ge.updated_time ?? ge.updated_at) ?? createdAt
          targetDb
            .prepare(`
              INSERT INTO graph_edges (id, bank_id, src_id, dst_id, relation, weight, source_node_id, props_json, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(bank_id, src_id, dst_id, relation) DO UPDATE SET
                weight = excluded.weight,
                source_node_id = COALESCE(excluded.source_node_id, graph_edges.source_node_id),
                props_json = excluded.props_json,
                updated_at = excluded.updated_at
            `)
            .run(targetEdgeId, bankId, srcMapped, dstMapped, relation, weight, sourceNodeId, JSON.stringify(props), createdAt, updatedAt)
        }

        for (const gc of conceptRows) {
          const cid = String(gc.concept_id ?? gc.id ?? '').trim()
          const name = String(gc.name ?? '').trim()
          if (!cid || !name) continue
          const bankId = gc.bank_id ? bankResolver.resolve(gc.bank_id).bankId : 'global'
          const normName = String(gc.norm_name ?? name).trim().toLowerCase()
          const remapped = mapSourceRecordIds(
            gc.source_record_ids_json ?? gc.node_ids_json,
            recordIdToNodeId,
            validNodeIds,
          )
          const baseDesc = String(gc.definition ?? gc.description ?? '').trim()
          const extras = {}
          if (gc.category !== undefined && gc.category !== null && String(gc.category).trim()) extras.category = String(gc.category)
          if (gc.aliases_json !== undefined) extras.aliases = parseJsonStringArray(gc.aliases_json)
          if (gc.facts_json !== undefined) extras.facts = parseJsonValue(gc.facts_json)
          if (gc.status !== undefined && gc.status !== null) extras.status = String(gc.status)
          if (gc.confidence !== undefined && gc.confidence !== null && Number.isFinite(Number(gc.confidence))) {
            extras.confidence = Number(gc.confidence)
          }
          if (gc.families_json !== undefined) extras.families = parseJsonStringArray(gc.families_json)
          if (gc.created_time !== undefined && gc.created_time !== null) extras.created_time = gc.created_time
          if (remapped.unmapped.length > 0) extras.legacySourceRecordIds = remapped.unmapped
          const description =
            Object.keys(extras).length > 0
              ? baseDesc
                ? `${baseDesc}\n\n${JSON.stringify(extras)}`
                : JSON.stringify(extras)
              : baseDesc || null
          const updatedAt = toEpochMs(gc.updated_time ?? gc.updated_at) ?? nowMs
          targetDb
            .prepare(`
              INSERT INTO graph_concepts (id, bank_id, name, norm_name, description, node_ids_json, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(bank_id, norm_name) DO UPDATE SET
                name = excluded.name,
                description = COALESCE(excluded.description, graph_concepts.description),
                node_ids_json = excluded.node_ids_json,
                updated_at = excluded.updated_at
            `)
            .run(cid, bankId, name, normName, description, JSON.stringify(remapped.mapped), updatedAt)
        }

        // Migrate l1_receipts (supports live: receipt_id, run_id, record_id, kind, input_digest, decided_at).
        const insertReceipt = targetDb.prepare(`
          INSERT OR IGNORE INTO l1_receipts (receipt_id, harness, session_id, bank_id, turn_key, payload_hash, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        for (const r of selectAllRows(sourceMemDb, 'l1_receipts')) {
          const receiptId = String(r.receipt_id ?? '').trim()
          if (!receiptId) continue
          const mappedNodeId = r.record_id ? recordIdToNodeId.get(String(r.record_id)) : undefined
          const bankId = r.bank_id
            ? bankResolver.resolve(r.bank_id).bankId
            : r.workspace_id
              ? bankResolver.resolve(r.workspace_id).bankId
              : mappedNodeId !== undefined
                ? (nodeIdToBank.get(mappedNodeId) ?? 'global')
                : 'global'
          insertReceipt.run(
            receiptId,
            r.harness ? String(r.harness) : 'dsh',
            r.session_id ? String(r.session_id) : r.run_id ? String(r.run_id) : null,
            bankId,
            r.turn_key ? String(r.turn_key) : r.record_id ? String(r.record_id) : null,
            r.payload_hash ? String(r.payload_hash) : r.input_digest ? String(r.input_digest) : null,
            r.status ? String(r.status) : r.kind ? String(r.kind) : 'accepted',
            toEpochMs(r.created_at ?? r.decided_at) ?? nowMs,
          )
        }

        // Migrate token_cost with consistent normalized multiset idempotency + raw input_chars/reasoning_tokens preservation.
        const existingCostCounts = new Map()
        for (const row of targetDb.prepare('SELECT * FROM token_cost').all()) {
          const sig = tokenCostSignature(normalizeTokenCostRow(row, bankResolver))
          existingCostCounts.set(sig, (existingCostCounts.get(sig) ?? 0) + 1)
        }
        const existingRawCostMeta = (() => {
          const row = targetDb.prepare("SELECT value FROM meta WHERE key = 'prime_token_cost_raw' LIMIT 1").get()
          const parsed = row ? parseJsonValue(row.value) : null
          return Array.isArray(parsed) ? parsed : []
        })()
        const rawCostEntries = [...existingRawCostMeta]
        let rawCostChanged = false

        const insertCost = targetDb.prepare(`
          INSERT INTO token_cost (ts, kind, model, provider, harness, bank_id, input_tokens, output_tokens, total_tokens, cost_usd)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        const seenSrcCostCounts = new Map()
        for (const row of selectAllRows(sourceMemDb, 'token_cost')) {
          const norm = normalizeTokenCostRow(row, bankResolver)
          const sig = tokenCostSignature(norm)
          const srcOrdinal = (seenSrcCostCounts.get(sig) ?? 0) + 1
          seenSrcCostCounts.set(sig, srcOrdinal)
          if (srcOrdinal <= (existingCostCounts.get(sig) ?? 0)) continue
          const res = insertCost.run(
            norm.ts || nowMs,
            norm.kind,
            norm.model,
            norm.provider,
            norm.harness,
            norm.bankId,
            norm.inTok,
            norm.outTok,
            norm.totTok,
            norm.costUsd,
          )
          if (norm.hasInputChars || row.reasoning_tokens !== undefined) {
            rawCostEntries.push({
              tokenCostId: Number(res.lastInsertRowid),
              ts: norm.ts || nowMs,
              provider: norm.provider,
              model: norm.model,
              layer: row.layer ?? norm.kind,
              ...(norm.hasInputChars ? { input_chars: norm.inputChars } : {}),
              output_tokens: norm.outTok,
              ...(row.reasoning_tokens !== undefined ? { reasoning_tokens: norm.reasoningTok } : {}),
            })
            rawCostChanged = true
          }
        }
        if (rawCostChanged) {
          targetDb
            .prepare(`
              INSERT INTO meta (key, value, updated_at) VALUES ('prime_token_cost_raw', ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `)
            .run(JSON.stringify(rawCostEntries), nowMs)
        }

        // Upsert scenes & personas into pages table deterministically.
        const upsertPageStmt = targetDb.prepare(`
          INSERT INTO pages (id, bank_id, scope, family, char_id, slug, title, kind, body, source_node_ids, tags, version, stale, created_at, updated_at)
          VALUES (?, 'global', ?, ?, '', ?, ?, ?, ?, '[]', ?, 1, 0, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            scope = excluded.scope,
            family = excluded.family,
            slug = excluded.slug,
            title = excluded.title,
            kind = excluded.kind,
            body = excluded.body,
            tags = excluded.tags,
            updated_at = excluded.updated_at
        `)
        const usedGlobalSlugs = new Set()
        for (const scene of assets.scenes) {
          let pageSlug = scene.slug
          if (usedGlobalSlugs.has(pageSlug)) pageSlug = `${scene.family}-${scene.slug}`
          usedGlobalSlugs.add(pageSlug)
          const title = extractMarkdownTitle(scene.frontmatter, scene.body, scene.slug)
          upsertPageStmt.run(
            `prime-scene:${scene.family}:${scene.slug}`,
            scene.family === 'work' ? 'work' : 'core',
            scene.family,
            pageSlug,
            title,
            'scene',
            scene.body,
            JSON.stringify(['scene', scene.family]),
            nowMs,
            nowMs,
          )
        }
        for (const persona of assets.personas) {
          const slug = persona.kind === 'chat' ? 'persona-chat' : 'persona-work'
          const title = extractMarkdownTitle(persona.frontmatter, persona.body, slug)
          upsertPageStmt.run(
            `prime-persona:${persona.kind}`,
            persona.kind === 'work' ? 'work' : 'core',
            persona.kind,
            slug,
            title,
            'dossier',
            persona.body,
            JSON.stringify(['persona', persona.kind]),
            nowMs,
            nowMs,
          )
        }

        targetDb
          .prepare(`
            INSERT INTO meta (key, value, updated_at) VALUES ('last_prime_migration_at', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `)
          .run(String(nowMs), nowMs)
      })()

      // Verify target DB integrity and confirm zero tombstones remain active post-commit.
      const quick = targetDb.prepare('PRAGMA quick_check').all()
      const ok = Array.isArray(quick) && quick.length > 0 && quick.every((r) => String(Object.values(r)[0] ?? '') === 'ok')
      if (!ok) throw new Error('Target DB failed PRAGMA quick_check after migration')

      const activeLeaves = targetDb
        .prepare("SELECT id, content, content_hash FROM nodes WHERE is_leaf = 1 AND status NOT IN ('retired', 'superseded', 'merged')")
        .all()
      let realResurrected = 0
      for (const leaf of activeLeaves) {
        const h1 = leaf.content_hash ? String(leaf.content_hash).trim().toLowerCase() : ''
        const h2 = normalizedContentHash(String(leaf.content ?? ''))
        if ((h1 && tombstoneHashes.has(h1)) || tombstoneHashes.has(h2)) {
          realResurrected += 1
        }
      }
      plan.counts.resurrectedTombstones = realResurrected
    } finally {
      targetDb.close()
    }

    // 5. Write scenes/, persona-chat.md, persona-work.md via MarkdownStore (strict JSON frontmatter).
    const mdStore = new MarkdownStore(opts.home)
    for (const scene of assets.scenes) {
      const fm = { ...scene.frontmatter, family: scene.family, migratedFrom: 'dsh-prime-memory' }
      mdStore.writeScene(scene.family, scene.slug, fm, scene.body)
    }
    for (const persona of assets.personas) {
      const fm = { ...persona.frontmatter, family: persona.kind, migratedFrom: 'dsh-prime-memory' }
      if (fm.scope === 'rp' || fm.scope === 'lore') delete fm.scope
      mdStore.writePersona(persona.kind, fm, persona.body)
    }

    // 6. Copy sidecar JSON files losslessly + normalize route-health.json for daemon RouteHealthStore.
    for (const fileName of ['distill-route-health.json', 'occupancy.json', 'recall-usage.json']) {
      const srcFile = path.join(opts.sourceMemory, fileName)
      if (!fs.existsSync(srcFile) || !fs.statSync(srcFile).isFile()) continue
      const buf = fs.readFileSync(srcFile)
      atomicWriteBuffer(path.join(opts.home, fileName), buf)
      if (fileName === 'distill-route-health.json') {
        const normalized = normalizeRouteHealthFile(buf.toString('utf8'))
        if (normalized) {
          atomicWriteBuffer(path.join(opts.home, 'route-health.json'), `${JSON.stringify(normalized, null, 2)}\n`)
        }
      }
    }

    if (graphSkippedEdges > 0) {
      process.stdout.write(
        scrubber.scrub(
          `Note: skipped ${graphSkippedEdges} graph_edges (${graphSkippedConceptEdges} concept-endpoint, ${graphSkippedMissingRefEdges} missing node references)\n`,
        ),
      )
    }
    process.stdout.write(formatReport(opts, plan.counts, bankResolver.stats(), secretFields, backupInfo, yamlInfo.found, scrubber))
    if (plan.counts.resurrectedTombstones > 0) {
      process.exitCode = 1
    }
  } finally {
    sourceMemDb?.close()
  }
}

try {
  main()
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err)
  const safeMsg = activeScrubber ? activeScrubber.scrub(msg) : redactSecrets(msg).text
  process.stderr.write(`Migration failed: ${safeMsg}\n`)
  process.exit(1)
}
