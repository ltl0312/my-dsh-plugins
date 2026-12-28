// packages/tlmemory/src/adapters/codex/stop.ts
// Codex Stop hook: persists payload to 0600 temp file, spawns detached --worker (windowsHide: true),
// foreground returns {} immediately. Worker tracks continuation paths[] cursor and redacts secrets before retain.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultHomeDir } from '../../core/config-store.js'
import { redactSecrets } from '../../core/lifecycle/redact.js'
import { RetainCursorStore } from '../../core/lifecycle/retain-cursor.js'
import { DaemonClient, ensureDaemon } from '../../daemon/client.js'
import type { StopForegroundDeps, StopWorkerDeps } from '../antigravity/stop.js'
import {
  hooksDisabled,
  isMainModule,
  parseHookPayload,
  persistStopPayload,
  readStdinSafe,
  readTranscriptFileSafe,
  resolveBundledDaemonScript,
  resolveSafeBank,
  stripBom,
  writeJsonStdout,
} from '../antigravity/transcript.js'
import { buildContinuationPaths, isCodexExecOriginator, parseCodexRollout } from './transcript.js'

const HARNESS = 'codex'
const RETAIN_CURSOR_FILE = 'retain-cursor.json'

export async function handleStopForeground(
  payload: Record<string, unknown>,
  deps: StopForegroundDeps = {},
): Promise<Record<string, never>> {
  if (hooksDisabled()) return {}
  let payloadFile: string | null = null
  try {
    const homeDir = defaultHomeDir(deps.homeDir)
    payloadFile = persistStopPayload(homeDir, payload, 'codex-stop')
    const entryScript = deps.entryScript ?? fileURLToPath(import.meta.url)
    const spawnFn = deps.spawnFn ?? spawn
    const child = spawnFn(process.execPath, [entryScript, '--worker', payloadFile], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', () => {})
    child.unref()
  } catch {
    if (payloadFile) {
      try {
        fs.unlinkSync(payloadFile)
      } catch {
        /* ignore */
      }
    }
  }
  return {}
}

export async function runStopWorker(payloadPath: string, deps: StopWorkerDeps = {}): Promise<void> {
  if (hooksDisabled()) {
    try {
      fs.unlinkSync(payloadPath)
    } catch {
      /* ignore */
    }
    return
  }

  try {
    const rawPayload = stripBom(fs.readFileSync(payloadPath, 'utf8'))
    const payload = parseHookPayload(rawPayload)
    if (!payload) return
    if (isCodexExecOriginator(payload.originator)) return

    const transcriptPath =
      typeof payload.transcript_path === 'string'
        ? payload.transcript_path.trim()
        : typeof payload.transcriptPath === 'string'
          ? payload.transcriptPath.trim()
          : ''
    if (!transcriptPath) return

    const rawTranscript = readTranscriptFileSafe(transcriptPath)
    if (!rawTranscript) return

    const rollout = parseCodexRollout(rawTranscript)
    if (!rollout.isInteractive || !rollout.completeContent || rollout.messages.length === 0) return

    const homeDir = defaultHomeDir(deps.homeDir)
    const sessionId =
      (typeof payload.session_id === 'string' && payload.session_id.trim()) ||
      (typeof payload.sessionId === 'string' && payload.sessionId.trim()) ||
      rollout.sessionId ||
      path.basename(transcriptPath)
    const cwd =
      (typeof payload.cwd === 'string' && payload.cwd.trim()) ||
      rollout.cwd ||
      ''

    const cursorStore = new RetainCursorStore(path.join(homeDir, RETAIN_CURSOR_FILE))
    const key = `codex:retain:${sessionId}`
    const prev = cursorStore.get(key)
    const diff = cursorStore.inspect(key, rollout.completeContent)
    const paths = buildContinuationPaths(prev?.paths ?? [], transcriptPath)
    const sliceFrom = diff.mode === 'append' ? diff.appendFromIndex : 0
    const delta = rollout.messages.slice(sliceFrom)
    if (delta.length === 0) return

    cursorStore.claimDirty(key, paths, { mode: diff.mode })

    const redactedMessages = delta.map((m) => ({
      role: m.role,
      content: redactSecrets(m.content).text,
      id: `cx-${m.index}`,
    }))

    const ensureFn = deps.ensureDaemonFn ?? ensureDaemon
    const conn = await ensureFn({
      homeDir,
      daemonScript: deps.daemonScript ?? resolveBundledDaemonScript(import.meta.url),
      waitMs: 5_000,
    })
    if (!conn) return

    const bank = resolveSafeBank(cwd, HARNESS, homeDir)
    const client = deps.clientFactory
      ? deps.clientFactory(conn)
      : new DaemonClient({ baseUrl: conn.baseUrl, token: conn.token, timeoutMs: 30_000 })

    const res = await client.retain({
      bankId: bank.bankId,
      harness: HARNESS,
      scope: 'work',
      repoKey: bank.repoKey,
      workspaceId: bank.workspaceId,
      sessionId,
      source: 'hook:codex-stop',
      turnKey: `${sessionId}:${paths.length}:${rollout.messages.length}`,
      messages: redactedMessages,
    })
    if (!res) return

    cursorStore.commit(key, {
      content: rollout.completeContent,
      itemCount: rollout.messages.length,
      paths,
      mode: diff.mode,
    })
  } catch {
    // Detached worker must never throw unhandled errors.
  } finally {
    try {
      fs.unlinkSync(payloadPath)
    } catch {
      /* ignore */
    }
  }
}

export async function main(): Promise<void> {
  if (process.argv[2] === '--worker' && process.argv[3]) {
    await runStopWorker(process.argv[3])
    return
  }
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
    writeJsonStdout(await handleStopForeground(payload))
  } catch {
    writeJsonStdout({})
  }
}

if (isMainModule(import.meta.url)) {
  void main()
}
