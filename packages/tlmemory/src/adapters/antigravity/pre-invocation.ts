// packages/tlmemory/src/adapters/antigravity/pre-invocation.ts
// Antigravity PreInvocation hook: unwraps USER_REQUEST, strips injected memory tags,
// deduplicates by JSONL user line index (suppresses tool-callback re-injection), and recalls work/core memories.

import path from 'node:path'
import { defaultHomeDir } from '../../core/config-store.js'
import { RetainCursorStore } from '../../core/lifecycle/retain-cursor.js'
import { defaultPolicyForHarness } from '../../core/scope.js'
import { DaemonClient, ensureDaemon } from '../../daemon/client.js'
import type { AntigravityHookDeps } from './session-start.js'
import {
  extractLatestUserPrompt,
  extractWorkspaceCwd,
  formatAntigravityInject,
  hooksDisabled,
  isMainModule,
  markInjectedForUserLine,
  parseHookPayload,
  readStdinSafe,
  readTranscriptFileSafe,
  resolveBundledDaemonScript,
  resolveSafeBank,
  shouldInjectForUserLine,
  writeJsonStdout,
  type AntigravityInjectOutput,
} from './transcript.js'

const HARNESS = 'antigravity'
const INJECT_CURSOR_FILE = 'antigravity-inject-cursor.json'

export async function handlePreInvocation(
  payload: Record<string, unknown>,
  deps: AntigravityHookDeps = {},
): Promise<AntigravityInjectOutput> {
  if (hooksDisabled()) return {}
  try {
    const homeDir = defaultHomeDir(deps.homeDir)
    const conversationId =
      typeof payload.conversationId === 'string' ? payload.conversationId.trim() : ''
    const transcriptPath =
      typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : ''

    if (!transcriptPath) return {}
    const content = readTranscriptFileSafe(transcriptPath)
    if (!content) return {}

    const latest = extractLatestUserPrompt(content)
    if (!latest) return {}

    const cursorStore = new RetainCursorStore(path.join(homeDir, INJECT_CURSOR_FILE))
    if (conversationId && !shouldInjectForUserLine(cursorStore, conversationId, latest)) {
      return {}
    }

    const cwd = extractWorkspaceCwd(payload)
    const bank = resolveSafeBank(cwd, HARNESS, homeDir)
    const policy = defaultPolicyForHarness(HARNESS)

    const ensureFn = deps.ensureDaemonFn ?? ensureDaemon
    const conn = await ensureFn({
      homeDir,
      daemonScript: deps.daemonScript ?? resolveBundledDaemonScript(import.meta.url),
      waitMs: 2_000,
    })
    if (!conn) return {}

    const client = deps.clientFactory
      ? deps.clientFactory(conn)
      : new DaemonClient({ baseUrl: conn.baseUrl, token: conn.token, timeoutMs: 2_000 })

    const result = await client.recall({
      query: latest.text,
      harness: HARNESS,
      sessionId: conversationId || undefined,
      bankId: bank.bankId,
      partitions: policy.partitions,
      includePersonaChatReadOnly: policy.includePersonaChatReadOnly,
      includeRpLore: false,
      timeoutMs: 1_500,
    })
    if (!result) return {}

    if (conversationId) {
      markInjectedForUserLine(cursorStore, conversationId, {
        lineIndex: latest.lineIndex,
        lineHash: latest.lineHash,
        transcriptPath,
      })
    }
    return formatAntigravityInject(result.text ?? '')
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
    const output = await handlePreInvocation(payload)
    writeJsonStdout(output)
  } catch {
    writeJsonStdout({})
  }
}

if (isMainModule(import.meta.url)) {
  void main()
}
