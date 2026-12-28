// packages/tlmemory/src/adapters/antigravity/stop.ts
// Antigravity Stop hook: foreground writes payload to a 0600 temp file and spawns detached --worker
// with windowsHide: true, immediately returning {}. Worker redacts secrets and posts new turns to /api/retain.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultHomeDir } from '../../core/config-store.js'
import { redactSecrets } from '../../core/lifecycle/redact.js'
import { RetainCursorStore } from '../../core/lifecycle/retain-cursor.js'
import { DaemonClient, ensureDaemon, type EnsureDaemonOptions } from '../../daemon/client.js'
import {
  completeJsonlPrefix,
  extractAntigravityMessages,
  extractWorkspaceCwd,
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
} from './transcript.js'

export { persistStopPayload }

const HARNESS = 'antigravity'
const RETAIN_CURSOR_FILE = 'retain-cursor.json'

export interface StopForegroundDeps {
  homeDir?: string
  spawnFn?: typeof spawn
  entryScript?: string
}

export interface StopWorkerDeps {
  homeDir?: string
  ensureDaemonFn?: (opts?: EnsureDaemonOptions) => Promise<{ baseUrl: string; token: string } | null>
  clientFactory?: (conn: { baseUrl: string; token: string }) => Pick<DaemonClient, 'retain'>
  daemonScript?: string
}

export async function handleStopForeground(
  payload: Record<string, unknown>,
  deps: StopForegroundDeps = {},
): Promise<Record<string, never>> {
  if (hooksDisabled()) return {}
  let payloadFile: string | null = null
  try {
    const homeDir = defaultHomeDir(deps.homeDir)
    payloadFile = persistStopPayload(homeDir, payload, 'ag-stop')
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

    const homeDir = defaultHomeDir(deps.homeDir)
    const transcriptPath =
      typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : ''
    if (!transcriptPath) return

    const rawTranscript = readTranscriptFileSafe(transcriptPath)
    if (!rawTranscript) return
    const completeContent = completeJsonlPrefix(rawTranscript)
    if (!completeContent) return

    const conversationId =
      typeof payload.conversationId === 'string' && payload.conversationId.trim()
        ? payload.conversationId.trim()
        : path.basename(transcriptPath)
    const cursorStore = new RetainCursorStore(path.join(homeDir, RETAIN_CURSOR_FILE))
    const key = `antigravity:retain:${conversationId}`
    const diff = cursorStore.inspect(key, completeContent)
    const fromIndex = diff.mode === 'append' ? diff.appendFromIndex : 0
    const { messages, nextIndex } = extractAntigravityMessages(completeContent, fromIndex)
    if (messages.length === 0) return

    cursorStore.claimDirty(key, [transcriptPath], { mode: diff.mode })

    const redactedMessages = messages.map((m) => ({
      role: m.role,
      content: redactSecrets(m.content).text,
      id: m.id,
    }))

    const ensureFn = deps.ensureDaemonFn ?? ensureDaemon
    const conn = await ensureFn({
      homeDir,
      daemonScript: deps.daemonScript ?? resolveBundledDaemonScript(import.meta.url),
      waitMs: 5_000,
    })
    if (!conn) return

    const cwd = extractWorkspaceCwd(payload)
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
      sessionId: conversationId,
      source: 'hook:antigravity-stop',
      turnKey: `${conversationId}:${nextIndex}`,
      messages: redactedMessages,
    })
    if (!res) return

    cursorStore.commit(key, {
      content: completeContent,
      itemCount: nextIndex,
      paths: [transcriptPath],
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
    const output = await handleStopForeground(payload)
    writeJsonStdout(output)
  } catch {
    writeJsonStdout({})
  }
}

if (isMainModule(import.meta.url)) {
  void main()
}
