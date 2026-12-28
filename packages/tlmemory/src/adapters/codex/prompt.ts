// packages/tlmemory/src/adapters/codex/prompt.ts
// Codex UserPromptSubmit hook: skips codex_exec & noise prompts, recalls work/core context.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import { defaultHomeDir } from '../../core/config-store.js'
import { defaultPolicyForHarness } from '../../core/scope.js'
import { DaemonClient, ensureDaemon } from '../../daemon/client.js'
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
import type { CodexHookDeps } from './session-start.js'
import {
  formatCodexOutput,
  isCodexExecOriginator,
  isCodexIgnoredNoise,
  parseCodexRollout,
  stripCodexInjectedTags,
  type CodexHookOutput,
} from './transcript.js'

const HARNESS = 'codex'

export async function handlePrompt(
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
    let query = typeof payload.prompt === 'string' ? stripCodexInjectedTags(payload.prompt) : ''

    if (transcriptPath) {
      const raw = readTranscriptFileSafe(transcriptPath)
      if (raw) {
        const rollout = parseCodexRollout(raw)
        if (!rollout.isInteractive) return {}
        if (!cwd && rollout.cwd) cwd = rollout.cwd
        if (!sessionId && rollout.sessionId) sessionId = rollout.sessionId
        if (!query && rollout.userMessages.length > 0) {
          query = rollout.userMessages[rollout.userMessages.length - 1].text
        }
      }
    }

    if (!query || isCodexIgnoredNoise(query)) return {}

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
      query,
      harness: HARNESS,
      sessionId: sessionId || undefined,
      bankId: bank.bankId,
      partitions: policy.partitions,
      includePersonaChatReadOnly: policy.includePersonaChatReadOnly,
      includeRpLore: false,
      timeoutMs: 1_500,
    })
    return formatCodexOutput('UserPromptSubmit', res?.text ?? '')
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
    writeJsonStdout(await handlePrompt(payload))
  } catch {
    writeJsonStdout({})
  }
}

if (isMainModule(import.meta.url)) {
  void main()
}
