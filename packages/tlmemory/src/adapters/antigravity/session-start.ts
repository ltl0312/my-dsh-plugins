// packages/tlmemory/src/adapters/antigravity/session-start.ts
// Antigravity SessionStart hook: fail-open work/core memory context injection.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import { defaultHomeDir } from '../../core/config-store.js'
import { defaultPolicyForHarness } from '../../core/scope.js'
import { DaemonClient, ensureDaemon, type EnsureDaemonOptions } from '../../daemon/client.js'
import {
  extractWorkspaceCwd,
  formatAntigravityInject,
  hooksDisabled,
  isMainModule,
  parseHookPayload,
  readStdinSafe,
  resolveBundledDaemonScript,
  resolveSafeBank,
  writeJsonStdout,
  type AntigravityInjectOutput,
} from './transcript.js'

const HARNESS = 'antigravity'
const SESSION_QUERY = 'workspace architecture conventions rules'

export interface AntigravityHookDeps {
  homeDir?: string
  ensureDaemonFn?: (opts?: EnsureDaemonOptions) => Promise<{ baseUrl: string; token: string } | null>
  clientFactory?: (conn: { baseUrl: string; token: string }) => Pick<DaemonClient, 'recall'>
  daemonScript?: string
}

export async function handleSessionStart(
  payload: Record<string, unknown>,
  deps: AntigravityHookDeps = {},
): Promise<AntigravityInjectOutput> {
  if (hooksDisabled()) return {}
  try {
    const homeDir = defaultHomeDir(deps.homeDir)
    const cwd = extractWorkspaceCwd(payload)
    const conversationId =
      typeof payload.conversationId === 'string' ? payload.conversationId.trim() : ''
    const bank = resolveSafeBank(cwd, HARNESS, homeDir)
    const policy = defaultPolicyForHarness(HARNESS)

    const ensureFn = deps.ensureDaemonFn ?? ensureDaemon
    const conn = await ensureFn({
      homeDir,
      daemonScript: deps.daemonScript ?? resolveBundledDaemonScript(import.meta.url),
      nonBlocking: true,
    })
    if (!conn) return {}

    const client = deps.clientFactory
      ? deps.clientFactory(conn)
      : new DaemonClient({ baseUrl: conn.baseUrl, token: conn.token, timeoutMs: 2_000 })

    const result = await client.recall({
      query: SESSION_QUERY,
      harness: HARNESS,
      sessionId: conversationId || undefined,
      bankId: bank.bankId,
      partitions: policy.partitions,
      includePersonaChatReadOnly: policy.includePersonaChatReadOnly,
      includeRpLore: false,
      includeKnowledgeGuide: true,
      maxResults: 3,
      maxTotalRecallChars: 1_200,
      timeoutMs: 1_500,
    })
    return formatAntigravityInject(result?.text ?? '')
  } catch {
    return {}
  }
}

export async function main(): Promise<void> {
  if (hooksDisabled()) {
    writeJsonStdout({})
    return
  }
  try {
    const raw = await readStdinSafe()
    const payload = parseHookPayload(raw)
    if (!payload) {
      writeJsonStdout({})
      return
    }
    const output = await handleSessionStart(payload)
    writeJsonStdout(output)
  } catch {
    writeJsonStdout({})
  }
}

if (isMainModule(import.meta.url)) {
  void main()
}
