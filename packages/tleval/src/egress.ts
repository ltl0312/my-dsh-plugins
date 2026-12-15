// packages/tleval/src/egress.ts
//
// 外联域名探针（默认关闭，`--egress` 打开）。
//
// 口径写清楚，否则这张表会被当成隐私结论：
//   这里是**静态提取**——扫包产物里的 `http(s)://host` 字面量——再用 `dns.lookup`
//   看主机名能不能解析。它证明「包里写了这个地址」，**不证明**运行时会连它
//   （地址可能来自配置、可能只走环境变量、可能永远不走）。
//   所以 egress 只记录、不扣分；真正该担心的是写入与工具税。

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { lookup } from 'node:dns/promises'

const HTTP_HOST = /https?:\/\/([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,})/g
const DEFAULT_MAX_FILES = 60
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024

/** 明显不是「外联」的主机：本机回环、示例域名、文档站点 */
const IGNORED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  'example.com',
  'example.org',
  'example.net',
  'www.w3.org',
  'json-schema.org',
  'schema.org',
])

/** 扫一个包里出现的所有 http(s) 主机名（去重、稳定排序） */
export function extractHostnames(
  dir: string,
  options: { maxFiles?: number; maxBytes?: number } = {},
): string[] {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const hosts = new Set<string>()
  let files = 0

  const scan = (path: string): void => {
    if (files >= maxFiles) return
    let text = ''
    try {
      const stat = statSync(path)
      if (!stat.isFile() || stat.size > maxBytes) return
      files += 1
      text = readFileSync(path, 'utf8')
    } catch {
      return
    }
    for (const match of text.matchAll(HTTP_HOST)) {
      const host = (match[1] ?? '').toLowerCase()
      if (host.length === 0 || IGNORED_HOSTS.has(host)) continue
      if (host.endsWith('.local') || host.endsWith('.test')) continue
      hosts.add(host)
    }
  }

  const walk = (path: string, depth: number): void => {
    if (depth > 4 || files >= maxFiles) return
    let stat
    try {
      stat = statSync(path)
    } catch {
      return
    }
    if (stat.isFile()) {
      if (/\.(js|cjs|mjs|json|yml|yaml|ts)$/.test(path)) scan(path)
      return
    }
    let entries: string[]
    try {
      entries = readdirSync(path)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry === 'node_modules' || entry === '.git' || entry === 'dist' || entry === 'coverage') {
        if (entry !== 'dist') continue
      }
      walk(join(path, entry), depth + 1)
    }
  }

  // 优先扫产物目录；没有产物就退回包根
  walk(join(dir, 'dist'), 0)
  if (hosts.size === 0) walk(dir, 0)

  return [...hosts].sort()
}

export interface EgressProbeResult {
  hosts: string[]
  /** 能解析的主机 */
  reachable: string[]
  /** 解析不到的主机（拼错的地址通常在这里） */
  unresolved: string[]
  ms: number
  error: string | null
}

/** 逐个做 DNS 解析；单个失败不影响其余 */
export async function probeEgress(hosts: readonly string[], timeoutMs = 2500): Promise<EgressProbeResult> {
  const started = Date.now()
  const reachable: string[] = []
  const unresolved: string[] = []

  for (const host of hosts) {
    try {
      await Promise.race([
        lookup(host).then(() => undefined),
        new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('dns timeout')), timeoutMs)),
      ])
      reachable.push(host)
    } catch {
      unresolved.push(host)
    }
  }

  return { hosts: [...hosts], reachable, unresolved, ms: Date.now() - started, error: null }
}
