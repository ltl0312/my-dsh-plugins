// packages/tlmemory/src/adapters/codex/session-start.ts
// Codex SessionStart hook: skips codex_exec, recalls work/core context, emits hookSpecificOutput.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import { defaultHomeDir } from '../../core/config-store.js'
import { defaultPolicyForHarness } from '../../core/scope.js'
import { DaemonClient, ensureDaemon, type EnsureDaemonOptions } from '../../daemon/client.js'
import {
  hooksDisabled,
  isMainModule,
  parseHookPayload,
  readStdinSafe,
  readTranscriptFileSafe,
  resolveBundledDaemonScript,
  resolveSafeBank,
  writeJsonStdout,
} from '../antigravity/transcript.js'
import {
  formatCodexOutput,
  isCodexExecOriginator,
  parseCodexRollout,
  type CodexHookOutput,
} from './transcript.js'

const HARNESS = 'codex'
const SESSION_QUERY = 'workspace architecture conventions rules'

export interface CodexHookDeps {
  homeDir?: string
  ensureDaemonFn?: (opts?: EnsureDaemonOptions) => Promise<{ baseUrl: string; token: string } | null>
  clientFactory?: (conn: { baseUrl: string; token: string }) => Pick<DaemonClient, 'recall'>
  daemonScript?: string
}

export async function handleSessionStart(
  payload: Record<string, unknown>,
  deps: CodexHookDeps = {},
): Promise<CodexHookOutput> {
  if (hooksDisabled()) return {}
  try {
    if (isCodexExecOriginator(payload.originator)) return {}

    const transcriptPath =
      typeof payload.transcript_path === 'string'
        ? payload.transcript_path.trim()
        : typeof payload.transcriptPath === 'string'
          ? payload.transcriptPath.trim()
          : ''
    let cwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : ''
    let sessionId =
      typeof payload.session_id === 'string'
        ? payload.session_id.trim()
        : typeof payload.sessionId === 'string'
          ? payload.sessionId.trim()
          : ''

    if (transcriptPath) {
      const raw = readTranscriptFileSafe(transcriptPath)
      if (raw) {
        const rollout = parseCodexRollout(raw)
        if (!rollout.isInteractive) return {}
        if (!cwd && rollout.cwd) cwd = rollout.cwd
        if (!sessionId && rollout.sessionId) sessionId = rollout.sessionId
      }
    }

    const homeDir = defaultHomeDir(deps.homeDir)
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

    const res = await client.recall({
      query: SESSION_QUERY,
      harness: HARNESS,
      sessionId: sessionId || undefined,
      bankId: bank.bankId,
      partitions: policy.partitions,
      includePersonaChatReadOnly: policy.includePersonaChatReadOnly,
      includeRpLore: false,
      includeKnowledgeGuide: true,
      maxResults: 3,
      maxTotalRecallChars: 1_200,
      timeoutMs: 1_500,
    })
    return formatCodexOutput('SessionStart', res?.text ?? '')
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
    writeJsonStdout(await handleSessionStart(payload))
  } catch {
    writeJsonStdout({})
  }
}

if (isMainModule(import.meta.url)) {
  void main()
}
