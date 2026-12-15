/**
 * dsh-plugin-post-edit-verify
 *
 * 写文件之后的**自动校验钩子**。挂在宿主官方的 `tools/post-execute`
 * waterfall 上（与 @deepseek-ai/dsh-spill-policy、dsh-tool-fs-search 同一扩展点），
 * 对 `write` / `edit` 这类会落盘的工具调用做一次廉价校验，**只有失败时**才把
 * 结果回灌给模型：
 *
 *   - mode: 'notice'（默认）→ 在原来 tool result 末尾追加一段文本，调用仍算成功；
 *   - mode: 'block'          → 把调用变成 isError，feedback 就是校正指令，模型必须修。
 *
 * 内置校验（零配置，靠 Node 自身，不引入依赖）：
 *   .js/.cjs/.mjs → node --check <file>
 *   .json         → 进程内 JSON.parse（不 spawn）
 *   .py           → python -c 'ast.parse(...)'（不写 __pycache__）
 *
 * 项目自备校验：仓库根下的 `.dsh/verify.json`（路径可由配置改），例如
 *
 *   {
 *     "checks": [
 *       { "match": ["**\/*.ts", "src/**\/*.tsx"],
 *         "command": "pnpm", "args": ["-s", "exec", "tsc", "--noEmit"],
 *         "cwd": ".", "timeoutMs": 120000 }
 *     ]
 *   }
 *
 * 静默即通过：校验通过时不产生任何输出，不给模型添噪声。
 */

import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'

export const name = 'post-edit-verify'

export const inject = ['tools']

const DEFAULTS = {
  enabled: true,
  mode: 'notice',
  tools: [
    'write',
    'edit',
    'multi_edit',
    'apply_patch',
    'write_file',
    'str_replace',
    'str_replace_editor',
    'notebook_edit'
  ],
  timeoutMs: 20000,
  maxOutputChars: 1500,
  builtin: true,
  nodeCommand: null,
  trace: null,
  projectConfig: '.dsh/verify.json',
  ignoreSegments: [
    'node_modules',
    '.git',
    'dist',
    'build',
    'out',
    'coverage',
    'target',
    '.next',
    '.nuxt',
    '.turbo',
    '.venv',
    '__pycache__',
    '.pytest_cache',
    '.mypy_cache'
  ],
  rootMarkers: [
    'package.json',
    'pnpm-workspace.yaml',
    'tsconfig.json',
    'pyproject.toml',
    'Cargo.toml',
    'go.mod',
    '.git'
  ]
}

const PATH_KEYS = new Set(['file_path', 'filePath', 'path', 'target', 'filename', 'file'])

const IS_WIN = process.platform === 'win32'

function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: input.enabled !== false,
    mode: input.mode === 'block' ? 'block' : 'notice',
    tools: Array.isArray(input.tools) && input.tools.length > 0 ? input.tools.map(String) : DEFAULTS.tools,
    timeoutMs: Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : DEFAULTS.timeoutMs,
    maxOutputChars:
      Number.isFinite(input.maxOutputChars) && input.maxOutputChars > 0
        ? input.maxOutputChars
        : DEFAULTS.maxOutputChars,
    builtin: input.builtin !== false,
    nodeCommand: typeof input.nodeCommand === 'string' && input.nodeCommand ? input.nodeCommand : null,
    trace: typeof input.trace === 'string' && input.trace ? input.trace : null,
    projectConfig: typeof input.projectConfig === 'string' && input.projectConfig ? input.projectConfig : DEFAULTS.projectConfig,
    ignoreSegments:
      Array.isArray(input.ignoreSegments) && input.ignoreSegments.length > 0
        ? input.ignoreSegments.map(String)
        : DEFAULTS.ignoreSegments,
    rootMarkers:
      Array.isArray(input.rootMarkers) && input.rootMarkers.length > 0 ? input.rootMarkers.map(String) : DEFAULTS.rootMarkers
  }
}

/** 从工具参数里捞出所有像文件路径的字符串。工具名不同、字段名不同都能命中。 */
function pathsFromArguments(raw) {
  let parsed
  if (typeof raw === 'string') {
    if (raw.trim() === '') return []
    try {
      parsed = JSON.parse(raw)
    } catch {
      return []
    }
  } else if (raw !== null && typeof raw === 'object') {
    parsed = raw
  } else {
    return []
  }
  const found = new Set()
  const visit = (node, depth) => {
    if (node === null || typeof node !== 'object' || depth > 6) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && PATH_KEYS.has(key) && value !== '') found.add(value)
      else if (value !== null && typeof value === 'object') visit(value, depth + 1)
    }
  }
  visit(parsed, 0)
  return [...found]
}

function hasIgnoredSegment(filePath, ignoreSegments) {
  const parts = filePath.split(/[\\/]+/)
  return parts.some((part) => ignoreSegments.includes(part))
}

/** 向上找最近的工程根：命中任意 marker 的目录即停。 */
function findRoot(filePath, rootMarkers) {
  let current = dirname(filePath)
  for (let guard = 0; guard < 64; guard += 1) {
    for (const marker of rootMarkers) {
      if (existsSync(join(current, marker))) return current
    }
    const parent = dirname(current)
    if (parent === current) return current
    current = parent
  }
  return current
}

function globToRegExp(pattern) {
  let source = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        source += '.*'
        i += 1
        if (pattern[i + 1] === '/' || pattern[i + 1] === '\\') i += 1
      } else source += '[^/\\\\]*'
    } else if (char === '?') source += '[^/\\\\]'
    else if ('\\^$+.()|{}[]'.includes(char)) source += `\\${char}`
    else if (char === '/') source += '[/\\\\]'
    else source += char
  }
  return new RegExp(`^${source}$`)
}

function toPosix(p) {
  return p.split('\\').join('/')
}

function matchCheck(spec, filePath, root) {
  if (typeof spec.command !== 'string' || spec.command === '') return false
  const patterns = Array.isArray(spec.match) ? spec.match.map(String) : typeof spec.match === 'string' ? [spec.match] : []
  if (patterns.length === 0) return true
  const relative = toPosix(root ? filePath.slice(root.length).replace(/^[\\/]+/, '') : filePath)
  const absolute = toPosix(filePath)
  const basename = relative.split('/').pop() ?? relative
  return patterns.some((pattern) => {
    let re
    try {
      re = globToRegExp(pattern)
    } catch {
      return false
    }
    return re.test(relative) || re.test(absolute) || re.test(basename)
  })
}

function quoteForShell(value) {
  return /[\s"'&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
}

function runCommand(params, cwd, timeoutMs) {
  return new Promise((settle) => {
    const args = Array.isArray(params.args) ? params.args.map(String) : []
    const useShell = IS_WIN && !/\.exe$/i.test(params.command)
    /* shell 模式下必须自己拼成一条命令：Node 对「shell:true + args 数组」会发 DEP0190
       弃用警告，而且那些参数本来也不做转义；非 shell 模式则原样传数组。 */
    const shellLine = useShell ? [params.command, ...args].map(quoteForShell).join(' ') : null
    let child
    try {
      child = spawn(useShell ? shellLine : params.command, useShell ? [] : args, {
        cwd,
        shell: useShell,
        windowsHide: true,
        env: process.env
      })
    } catch (error) {
      settle({ ran: false, ok: false, detail: String(error && error.message ? error.message : error) })
      return
    }
    let buffer = ''
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      settle(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 进程可能已退出 */
      }
      finish({ ran: true, ok: false, detail: `超过 ${timeoutMs}ms 未结束，已终止` })
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    if (typeof params.stdin === 'string') {
      child.stdin?.on('error', () => {
        /* 子进程提前退出时 EPIPE 属正常路径 */
      })
      child.stdin?.end(params.stdin)
    }
    child.stdout?.on('data', (chunk) => {
      buffer += chunk
    })
    child.stderr?.on('data', (chunk) => {
      buffer += chunk
    })
    child.on('error', (error) => {
      finish({ ran: false, ok: false, detail: `${params.command}: ${error && error.code ? error.code : String(error)}` })
    })
    child.on('close', (code) => {
      finish({ ran: true, ok: code === 0, detail: buffer })
    })
  })
}

function truncate(text, limit) {
  const trimmed = text.trim()
  if (trimmed.length <= limit) return trimmed
  const head = Math.max(200, Math.floor(limit * 0.7))
  const tail = Math.max(120, limit - head - 40)
  return `${trimmed.slice(0, head)}\n…（省略 ${trimmed.length - head - tail} 字符）…\n${trimmed.slice(-tail)}`
}

/**
 * 决定一个 .js 文件应当按 CJS 还是 ESM 解析。
 *
 * 这个判定不是为了漂亮：`node --check <file>.js` 在本机 Node 24 上对**含 ESM 关键字
 * 的 .js 文件静默通过**（loader 见到 import/export 就放弃 CJS 解析，也不回退成 ESM），
 * 而同样内容存成 .mjs 会正常报 `Unexpected end of input`。实测：
 *   export const a = {   → .js exit 0 / .mjs exit 1
 * 所以校验必须显式声明 --input-type，按 Node 运行时的真实解析规则来判。
 */
function jsModuleKind(filePath) {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.mjs') return 'module'
  if (ext === '.cjs') return 'commonjs'
  let dir = dirname(filePath)
  for (let guard = 0; guard < 64; guard += 1) {
    const pkg = join(dir, 'package.json')
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf8'))
        if (parsed && typeof parsed.type === 'string') return parsed.type === 'module' ? 'module' : 'commonjs'
      } catch {
        /* 坏掉的 package.json：继续向上找 */
      }
      return 'commonjs'
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  try {
    if (/^\s*(?:import|export)\s/m.test(readFileSync(filePath, 'utf8'))) return 'module'
  } catch {
    /* 读不到就按 CJS 兜底 */
  }
  return 'commonjs'
}

function builtinCheck(filePath) {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.json') return { kind: 'json', label: 'JSON.parse' }
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') return { kind: 'js', label: 'node --check' }
  if (ext === '.py') {
    return {
      kind: 'spawn',
      label: 'python ast.parse',
      command: IS_WIN ? 'python' : 'python3',
      args: ['-c', 'import ast,sys; ast.parse(open(sys.argv[1],encoding="utf-8").read())', filePath]
    }
  }
  return null
}

/* Electron 宿主里 process.execPath 是 DSH 自己的可执行文件，不是 node：
   拿它去跑 --check 只会再拉起一个 DSH，所以要先解析出真正的 node。
   顺序：配置 nodeCommand → DSH_VERIFY_NODE / DSH_NODE / NODE_BINARY → 非 Electron 直接用
   execPath → 探一次 PATH 上的 node。探不到就跳过语法校验（不误报成失败）。 */
let nodeProbed = false
let nodeBinary = null
let nodeWarned = false
async function resolveNode(configNodeCommand, logger) {
  if (nodeProbed) {
    if (!nodeBinary && !nodeWarned) {
      nodeWarned = true
      logger?.warn?.('post-edit-verify: 未找到可用的 node 解释器，语法校验已跳过')
    }
    return nodeBinary
  }
  nodeProbed = true
  const fromEnv = process.env.DSH_VERIFY_NODE || process.env.DSH_NODE || process.env.NODE_BINARY
  if (configNodeCommand) nodeBinary = configNodeCommand
  else if (fromEnv) nodeBinary = fromEnv
  else if (!process.versions.electron) nodeBinary = process.execPath
  else {
    const probe = await runCommand({ command: 'node', args: ['--version'] }, process.cwd(), 10000)
    nodeBinary = probe.ok ? 'node' : null
  }
  if (!nodeBinary && !nodeWarned) {
    nodeWarned = true
    logger?.warn?.('post-edit-verify: 未找到可用的 node 解释器，语法校验已跳过')
  }
  return nodeBinary
}

/** 源码走 stdin 而不是文件路径，才能带上 --input-type；行号与文件完全一致。 */
async function runJsCheck(filePath, timeoutMs, configNodeCommand, logger) {
  const type = jsModuleKind(filePath)
  let source
  try {
    source = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    return { ran: false, ok: false, detail: String(error?.message ?? error) }
  }
  const node = await resolveNode(configNodeCommand, logger)
  if (!node) {
    return {
      ran: false,
      ok: false,
      label: 'node --check',
      detail: 'ENOENT: 未找到可用的 node 解释器，已跳过语法校验（可配置 nodeCommand 或环境变量 DSH_VERIFY_NODE）'
    }
  }
  const outcome = await runCommand(
    { command: node, args: ['--check', `--input-type=${type}`, '-'], stdin: source },
    dirname(filePath),
    timeoutMs
  )
  return { ...outcome, label: `node --check (${type})` }
}

function readProjectChecks(filePath, root, projectConfigPath) {
  if (!root) return []
  const configPath = join(root, projectConfigPath)
  if (!existsSync(configPath)) return []
  let parsed
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    return []
  }
  const checks = Array.isArray(parsed?.checks) ? parsed.checks : []
  return checks.filter((spec) => matchCheck(spec, filePath, root))
}

function describeFailure(label, outcome, maxOutputChars) {
  const body = outcome.ran === false ? `无法执行：${outcome.detail}` : truncate(outcome.detail || '（无输出）', maxOutputChars)
  return `✗ ${label}\n${body}`
}

function buildNotice(filePath, root, failures) {
  const shown = root && filePath.startsWith(root) ? filePath.slice(root.length).replace(/^[\\/]+/, '') : filePath
  const head = `[post-edit-verify] ${shown} 已写入，但校验未通过（${failures.length} 项）：`
  return [head, ...failures.map((item, index) => `${index + 1}. ${item}`)].join('\n')
}

/**
 * 诊断用追踪器：把「挂载成功」与「每次判定」写成一行文本。
 * 宿主日志拿不到时，这是唯一能确认插件真的被挂上、真的进了钩子的通道。
 * 只有配置了 trace 路径才写；任何写入失败都静默，绝不影响主流程。
 */
function createTracer(tracePath, logger) {
  if (!tracePath) return () => {}
  return (stage, detail = '') => {
    try {
      appendFileSync(tracePath, `${new Date().toISOString()}\t${stage}\t${detail}\n`)
    } catch {
      logger.warn?.(`post-edit-verify: 无法写入 trace ${tracePath}`)
    }
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  const logger = ctx.logger ?? console
  const inflight = new Set()
  const allowedTools = new Set(config.tools)
  const trace = createTracer(config.trace, logger)
  trace('mount', `tools=${config.tools.join(',')} mode=${config.mode} pid=${process.pid}`)

  ctx.effect(
    () => () => {
      inflight.clear()
    },
    'post-edit-verify: inflight set'
  )

  ctx.on(
    'tools/post-execute',
    async (exec, result, next) => {
      const decision = await next()
      try {
        trace('hook', `name=${String(exec?.name)} kind=${String(decision?.kind)} isError=${result?.isError === true} parent=${exec?.parent === undefined ? 'none' : 'set'}`)
        if (decision.kind !== 'accept') return decision
        if (typeof exec?.name !== 'string' || !allowedTools.has(exec.name)) return decision
        if (result?.isError === true) return decision
        if (exec.parent !== undefined && exec.parent !== null) return decision

        const rawArgs = exec?.arguments ?? exec?.args ?? exec?.input
        const candidates = pathsFromArguments(rawArgs)
        trace('paths', `type=${typeof rawArgs} count=${candidates.length} ${candidates.join('|')}`)
        if (candidates.length === 0) return decision

        const baseCwd = typeof exec.cwd === 'string' && exec.cwd !== '' ? exec.cwd : process.cwd()
        const targets = []
        for (const candidate of candidates) {
          const absolute = isAbsolute(candidate) ? candidate : resolve(baseCwd, candidate)
          if (hasIgnoredSegment(absolute, config.ignoreSegments)) continue
          if (!existsSync(absolute)) continue
          try {
            if (!statSync(absolute).isFile()) continue
          } catch {
            continue
          }
          if (!targets.includes(absolute)) targets.push(absolute)
        }
        if (targets.length === 0) return decision

        const failures = []
        for (const filePath of targets) {
          if (inflight.has(filePath)) continue
          inflight.add(filePath)
          try {
            const root = findRoot(filePath, config.rootMarkers)

            const builtin = config.builtin ? builtinCheck(filePath) : null
            if (builtin?.kind === 'json') {
              try {
                JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
              } catch (error) {
                failures.push(describeFailure(builtin.label, { ran: true, ok: false, detail: String(error?.message ?? error) }, config.maxOutputChars))
              }
            } else if (builtin?.kind === 'js') {
              const outcome = await runJsCheck(filePath, config.timeoutMs, config.nodeCommand, logger)
              if (!outcome.ok) failures.push(describeFailure(outcome.label, outcome, config.maxOutputChars))
            } else if (builtin?.kind === 'spawn') {
              const outcome = await runCommand(builtin, dirname(filePath), config.timeoutMs)
              if (outcome.ran === false && /ENOENT/.test(String(outcome.detail))) {
                /* 解释器不在 PATH：跳过而不是报错 */
              } else if (!outcome.ok) {
                failures.push(describeFailure(builtin.label, outcome, config.maxOutputChars))
              }
            }

            for (const spec of readProjectChecks(filePath, root, config.projectConfig)) {
              const cwd = typeof spec.cwd === 'string' && spec.cwd !== '' ? resolve(root, spec.cwd) : root
              const timeoutMs =
                Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : config.timeoutMs
              const label = [spec.command, ...(Array.isArray(spec.args) ? spec.args.map(String) : [])].join(' ')
              const outcome = await runCommand(spec, cwd, timeoutMs)
              if (outcome.ran === false && /ENOENT/.test(String(outcome.detail))) continue
              if (!outcome.ok) failures.push(describeFailure(label, outcome, config.maxOutputChars))
            }
          } finally {
            inflight.delete(filePath)
          }
        }

        if (failures.length === 0) return decision

        const notice = buildNotice(targets[0], findRoot(targets[0], config.rootMarkers), failures)
        if (config.mode === 'block') {
          const existing = Array.isArray(decision.content) ? decision.content : Array.isArray(result?.content) ? result.content : []
          return {
            kind: 'block',
            feedback: [...existing, { type: 'text', text: `\n\n${notice}` }]
          }
        }
        const base = Array.isArray(decision.content) ? decision.content : Array.isArray(result?.content) ? result.content : []
        return {
          kind: 'accept',
          content: [...base, { type: 'text', text: `\n\n${notice}` }]
        }
      } catch (error) {
        logger.warn?.(`post-edit-verify: ${error && error.message ? error.message : String(error)}; 跳过本轮校验`)
        return decision
      }
    },
    { prepend: false }
  )
}
