#!/usr/bin/env node
// packages/tlmemory/scripts/install-agents.mjs
// Idempotent installer for Antigravity Desktop plugin, optional Antigravity CLI hooks/MCP,
// and Codex hooks.json + config.toml (with one-time .tlmemory-backup files).
// Safe to run against isolated --home directories; zero external dependencies.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_PKG_ROOT = path.resolve(__dirname, '..')

const TLMEMORY_HOOK_MARKERS = [
  'codex-session-start',
  'codex-prompt',
  'codex-stop',
  'codex-post-tool-use',
  'tlmemory',
]

function parseArgs(argv) {
  const opts = {
    target: 'all',
    home: '',
    pkgRoot: DEFAULT_PKG_ROOT,
    enablePostToolUse: false,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target' && argv[i + 1]) {
      opts.target = argv[i + 1].trim().toLowerCase()
      i += 1
    } else if (arg === '--home' && argv[i + 1]) {
      opts.home = argv[i + 1]
      i += 1
    } else if (arg === '--pkg-root' && argv[i + 1]) {
      opts.pkgRoot = path.resolve(argv[i + 1])
      i += 1
    } else if (arg === '--enable-post-tool-use') {
      opts.enablePostToolUse = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/install-agents.mjs [--target antigravity|antigravity-cli|codex|all] [--home <dir>] [--pkg-root <dir>] [--enable-post-tool-use] [--dry-run]\n',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  const validTargets = new Set(['antigravity', 'antigravity-cli', 'codex', 'all'])
  if (!validTargets.has(opts.target)) {
    throw new Error(`Invalid --target "${opts.target}". Expected antigravity, antigravity-cli, codex, or all.`)
  }
  return opts
}

function resolveHomeDir(explicitHome) {
  if (explicitHome && explicitHome.trim()) return path.resolve(explicitHome.trim())
  return path.resolve(process.env.HOME || process.env.USERPROFILE || os.homedir())
}

function formatNodeCommand(scriptPath) {
  return /\s/.test(scriptPath) ? `node "${scriptPath}"` : `node ${scriptPath}`
}

function escapeTomlString(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildHookShim(distHookPath) {
  const fileUrl = pathToFileURL(path.resolve(distHookPath)).href
  return [
    `const mod = await import(${JSON.stringify(fileUrl)})`,
    `if (typeof mod.main === 'function') await mod.main()`,
    '',
  ].join('\n')
}

function buildDesktopPluginJson(version) {
  return {
    name: 'tlmemory',
    displayName: 'TLMemory',
    version,
    description:
      'Cross-agent long-term memory for Antigravity: local loopback daemon, MCP tools, and lifecycle hooks.',
    suggestedPrompts: [
      'Search tlmemory for prior decisions on this repository',
      'Save this engineering convention to tlmemory',
      'Reflect on recurring pitfalls in this workspace',
    ],
  }
}

function buildDesktopHooksJson() {
  return {
    tlmemory: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'node ./scripts/session-start.mjs', timeout: 10 }] }],
      PreInvocation: [{ hooks: [{ type: 'command', command: 'node ./scripts/pre-invocation.mjs', timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'node ./scripts/stop.mjs', timeout: 10 }] }],
    },
  }
}

function buildAntigravityAgentsMd() {
  return [
    '# TLMemory Agent Guidance',
    '',
    'The `tlmemory` MCP server provides persistent cross-session engineering memory (`work` + `core`, read-only `persona-chat.md`, excluding `rp`/`lore`).',
    '',
    '- Use `memory_search` to recall prior architecture decisions, conventions, and pitfalls before changing unfamiliar code.',
    '- Use `memory_save` for durable verified facts, rules, and decisions — never store secrets, tokens, or raw credentials.',
    '- Use `memory_correct` or `memory_delete` when an older memory is superseded or wrong.',
    '- Lifecycle hooks (`SessionStart`, `PreInvocation`, `Stop`) fail open and can be disabled with `TLMEMORY_DISABLE_HOOKS=1`.',
    '',
  ].join('\n')
}

function readPackageVersion(pkgRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '3.0.0'
  } catch {
    return '3.0.0'
  }
}

function readJsonFileOrNull(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function backupOnce(filePath, dryRun) {
  const backupPath = `${filePath}.tlmemory-backup`
  if (!fs.existsSync(filePath) || fs.existsSync(backupPath)) return null
  if (!dryRun) {
    fs.copyFileSync(filePath, backupPath)
  }
  return backupPath
}

function writeFileSafe(filePath, content, dryRun) {
  if (dryRun) return
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function writeJsonSafe(filePath, obj, dryRun) {
  writeFileSafe(filePath, `${JSON.stringify(obj, null, 2)}\n`, dryRun)
}

function mergeMcpConfig(existing, mcpEntryPath, harness) {
  const base = existing && typeof existing === 'object' ? { ...existing } : {}
  const prevServers =
    base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
      ? { ...base.mcpServers }
      : {}
  prevServers.tlmemory = {
    command: 'node',
    args: [path.resolve(mcpEntryPath)],
    env: { TLMEMORY_HARNESS: harness },
  }
  return { ...base, mcpServers: prevServers }
}

function isTlmemoryHookGroup(group) {
  if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return false
  return group.hooks.some((entry) => {
    const cmd = typeof entry?.command === 'string' ? entry.command.toLowerCase() : ''
    return TLMEMORY_HOOK_MARKERS.some((marker) => cmd.includes(marker))
  })
}

function mergeCodexHooksJson(existing, incoming) {
  const base = existing && typeof existing === 'object' ? { ...existing } : {}
  const prevHooks =
    base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks) ? base.hooks : {}
  const nextHooks = {}
  for (const [eventName, entries] of Object.entries(prevHooks)) {
    nextHooks[eventName] = Array.isArray(entries) ? entries.slice() : []
  }
  for (const [eventName, groups] of Object.entries(incoming.hooks)) {
    const preserved = (nextHooks[eventName] ?? []).filter((g) => !isTlmemoryHookGroup(g))
    nextHooks[eventName] = [...preserved, ...groups]
  }
  return { ...base, hooks: nextHooks }
}

const TABLE_HEADER_RE = /^\s*\[\[?[^\]\r\n]+\]\]?\s*(?:#.*)?$/
const FEATURES_HEADER_RE = /^\s*\[\s*features\s*\]\s*(?:#.*)?$/
const TLMEMORY_MCP_SECTION_RE = /^\s*\[\s*mcp_servers\.tlmemory(?:\.[^\]]+)?\s*\]\s*(?:#.*)?$/

function advanceTomlScanState(line, state) {
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    const triple = line.slice(i, i + 3)
    if (state.stringMode === '"""') {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (triple === '"""') {
        state.stringMode = null
        i += 3
        continue
      }
      i += 1
      continue
    }
    if (state.stringMode === "'''") {
      if (triple === "'''") {
        state.stringMode = null
        i += 3
        continue
      }
      i += 1
      continue
    }
    if (state.stringMode === '"') {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') state.stringMode = null
      i += 1
      continue
    }
    if (state.stringMode === "'") {
      if (ch === "'") state.stringMode = null
      i += 1
      continue
    }
    if (ch === '#') break
    if (triple === '"""') {
      state.stringMode = '"""'
      i += 3
      continue
    }
    if (triple === "'''") {
      state.stringMode = "'''"
      i += 3
      continue
    }
    if (ch === '"') {
      state.stringMode = '"'
      i += 1
      continue
    }
    if (ch === "'") {
      state.stringMode = "'"
      i += 1
      continue
    }
    if (ch === '[') state.bracketDepth += 1
    else if (ch === ']' && state.bracketDepth > 0) state.bracketDepth -= 1
    i += 1
  }
}

function parseTomlSections(lines) {
  const sections = []
  const state = { bracketDepth: 0, stringMode: null }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (state.bracketDepth === 0 && state.stringMode === null && TABLE_HEADER_RE.test(line)) {
      if (sections.length > 0) sections[sections.length - 1].end = i
      sections.push({ header: line, start: i, end: lines.length })
      continue
    }
    advanceTomlScanState(line, state)
  }
  return sections
}

function mergeCodexConfigToml(existingToml, mcpEntryPath) {
  const normalized = String(existingToml ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  let lines = normalized.length > 0 ? normalized.split('\n') : []
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const featuresSection = parseTomlSections(lines).find((s) => FEATURES_HEADER_RE.test(s.header))
  if (featuresSection) {
    let hooksLineIdx = -1
    const state = { bracketDepth: 0, stringMode: null }
    for (let i = featuresSection.start + 1; i < featuresSection.end; i += 1) {
      if (state.bracketDepth === 0 && state.stringMode === null && /^\s*hooks\s*=/.test(lines[i])) {
        hooksLineIdx = i
        break
      }
      advanceTomlScanState(lines[i], state)
    }
    if (hooksLineIdx !== -1) {
      lines[hooksLineIdx] = 'hooks = true'
    } else {
      let insertAt = featuresSection.end
      while (insertAt > featuresSection.start + 1 && lines[insertAt - 1].trim() === '') {
        insertAt -= 1
      }
      lines.splice(insertAt, 0, 'hooks = true')
    }
  } else {
    if (lines.length > 0) lines.push('')
    lines.push('[features]', 'hooks = true')
  }

  const mcpLines = [
    '[mcp_servers.tlmemory]',
    'command = "node"',
    `args = ["${escapeTomlString(path.resolve(mcpEntryPath))}"]`,
    'env = { TLMEMORY_HARNESS = "codex" }',
  ]
  const mcpSections = parseTomlSections(lines).filter((s) => TLMEMORY_MCP_SECTION_RE.test(s.header))
  if (mcpSections.length > 0) {
    const first = mcpSections[0]
    const trailingBlank = first.end < lines.length && lines[first.end - 1].trim() === ''
    const nextLines = []
    let cursor = 0
    for (let idx = 0; idx < mcpSections.length; idx += 1) {
      const sec = mcpSections[idx]
      nextLines.push(...lines.slice(cursor, sec.start))
      if (idx === 0) {
        nextLines.push(...(trailingBlank ? [...mcpLines, ''] : mcpLines))
      }
      cursor = sec.end
    }
    if (
      cursor < lines.length &&
      lines[cursor].trim() !== '' &&
      nextLines.length > 0 &&
      nextLines[nextLines.length - 1].trim() !== ''
    ) {
      nextLines.push('')
    }
    nextLines.push(...lines.slice(cursor))
    while (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
      nextLines.pop()
    }
    lines = nextLines
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('')
    lines.push(...mcpLines)
  }

  return `${lines.join('\n')}\n`
}

function installAntigravityDesktop(homeDir, pkgRoot, dryRun) {
  const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'tlmemory')
  const distDir = path.join(pkgRoot, 'dist')
  const hooksDistDir = path.join(distDir, 'hooks')
  const version = readPackageVersion(pkgRoot)

  writeJsonSafe(path.join(pluginDir, 'plugin.json'), buildDesktopPluginJson(version), dryRun)
  writeJsonSafe(path.join(pluginDir, 'hooks.json'), buildDesktopHooksJson(), dryRun)
  writeJsonSafe(
    path.join(pluginDir, 'mcp_config.json'),
    mergeMcpConfig(null, path.join(distDir, 'mcp.js'), 'antigravity'),
    dryRun,
  )
  writeFileSafe(path.join(pluginDir, 'rules', 'AGENTS.md'), buildAntigravityAgentsMd(), dryRun)
  writeFileSafe(
    path.join(pluginDir, 'scripts', 'session-start.mjs'),
    buildHookShim(path.join(hooksDistDir, 'antigravity-session-start.js')),
    dryRun,
  )
  writeFileSafe(
    path.join(pluginDir, 'scripts', 'pre-invocation.mjs'),
    buildHookShim(path.join(hooksDistDir, 'antigravity-pre-invocation.js')),
    dryRun,
  )
  writeFileSafe(
    path.join(pluginDir, 'scripts', 'stop.mjs'),
    buildHookShim(path.join(hooksDistDir, 'antigravity-stop.js')),
    dryRun,
  )
  const sidecarAssetDir = path.join(pkgRoot, 'assets', 'antigravity-sidecar')
  const sidecarTargetDir = path.join(pluginDir, 'sidecars', 'panel')
  for (const filename of ['sidecar.json', 'main.mjs', 'index.html']) {
    const srcPath = path.join(sidecarAssetDir, filename)
    if (fs.existsSync(srcPath)) {
      writeFileSafe(path.join(sidecarTargetDir, filename), fs.readFileSync(srcPath, 'utf8'), dryRun)
    }
  }
  return { target: 'antigravity', pluginDir }
}

function installAntigravityCli(homeDir, pkgRoot, dryRun) {
  const configDir = path.join(homeDir, '.gemini', 'config')
  const distDir = path.join(pkgRoot, 'dist')
  const hooksDistDir = path.join(distDir, 'hooks')
  const hooksPath = path.join(configDir, 'hooks.json')
  const mcpPath = path.join(configDir, 'mcp_config.json')

  backupOnce(hooksPath, dryRun)
  const existingHooks = readJsonFileOrNull(hooksPath) ?? {}
  const nextHooks = {
    ...existingHooks,
    tlmemory: {
      PreInvocation: [
        { command: formatNodeCommand(path.join(hooksDistDir, 'antigravity-pre-invocation.js')), timeout: 10 },
      ],
      Stop: [{ command: formatNodeCommand(path.join(hooksDistDir, 'antigravity-stop.js')), timeout: 10 }],
    },
  }
  writeJsonSafe(hooksPath, nextHooks, dryRun)

  backupOnce(mcpPath, dryRun)
  const nextMcp = mergeMcpConfig(readJsonFileOrNull(mcpPath), path.join(distDir, 'mcp.js'), 'antigravity')
  writeJsonSafe(mcpPath, nextMcp, dryRun)
  return { target: 'antigravity-cli', hooksPath, mcpPath }
}

function installCodex(homeDir, pkgRoot, enablePostToolUse, dryRun) {
  const codexDir = path.join(homeDir, '.codex')
  const distDir = path.join(pkgRoot, 'dist')
  const hooksDistDir = path.join(distDir, 'hooks')
  const hooksPath = path.join(codexDir, 'hooks.json')
  const configPath = path.join(codexDir, 'config.toml')

  const hooksBackup = backupOnce(hooksPath, dryRun)
  const incomingHooks = {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: formatNodeCommand(path.join(hooksDistDir, 'codex-session-start.js')),
              timeout: 10,
            },
          ],
        },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: 'command',
              command: formatNodeCommand(path.join(hooksDistDir, 'codex-prompt.js')),
              timeout: 10,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: formatNodeCommand(path.join(hooksDistDir, 'codex-stop.js')),
              timeout: 10,
            },
          ],
        },
      ],
    },
  }
  if (enablePostToolUse) {
    incomingHooks.hooks.PostToolUse = [
      {
        hooks: [
          {
            type: 'command',
            command: formatNodeCommand(path.join(hooksDistDir, 'codex-post-tool-use.js')),
            timeout: 10,
          },
        ],
      },
    ]
  }
  const mergedHooks = mergeCodexHooksJson(readJsonFileOrNull(hooksPath), incomingHooks)
  writeJsonSafe(hooksPath, mergedHooks, dryRun)

  const configBackup = backupOnce(configPath, dryRun)
  const existingToml = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : ''
  const mergedToml = mergeCodexConfigToml(existingToml, path.join(distDir, 'mcp.js'))
  writeFileSafe(configPath, mergedToml, dryRun)

  return { target: 'codex', hooksPath, configPath, hooksBackup, configBackup }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const homeDir = resolveHomeDir(opts.home)
  const results = []

  if (opts.target === 'antigravity' || opts.target === 'all') {
    results.push(installAntigravityDesktop(homeDir, opts.pkgRoot, opts.dryRun))
  }
  if (opts.target === 'antigravity-cli') {
    results.push(installAntigravityCli(homeDir, opts.pkgRoot, opts.dryRun))
  }
  if (opts.target === 'codex' || opts.target === 'all') {
    results.push(installCodex(homeDir, opts.pkgRoot, opts.enablePostToolUse, opts.dryRun))
  }

  process.stdout.write(`${JSON.stringify({ ok: true, homeDir, dryRun: opts.dryRun, installed: results }, null, 2)}\n`)
}

main()
