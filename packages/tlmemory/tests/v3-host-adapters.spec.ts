// packages/tlmemory/tests/v3-host-adapters.spec.ts
// Tests for Antigravity & Codex transcript parsers, lifecycle hooks, templates, and install-agents.mjs.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RetainCursorStore } from '../src/core/lifecycle/retain-cursor.js'
import {
  extractAntigravityMessages,
  extractLatestUserPrompt,
  formatAntigravityInject,
  markInjectedForUserLine,
  parseHookPayload,
  shouldInjectForUserLine,
  stripInjectedTags,
} from '../src/adapters/antigravity/transcript.js'
import { handleSessionStart as handleAgSessionStart } from '../src/adapters/antigravity/session-start.js'
import { ensureDaemon } from '../src/daemon/client.js'
import { handlePreInvocation as handleAgPreInvocation } from '../src/adapters/antigravity/pre-invocation.js'
import { handleStopForeground as handleAgStopForeground, runStopWorker as runAgStopWorker } from '../src/adapters/antigravity/stop.js'
import {
  buildDesktopHooksJson,
  buildDesktopPluginJson,
  formatNodeCommand,
} from '../src/adapters/antigravity/templates.js'
import {
  buildContinuationPaths,
  cleanCodexUserText,
  formatCodexOutput,
  isCodexIgnoredNoise,
  parseCodexRollout,
} from '../src/adapters/codex/transcript.js'
import { handleSessionStart as handleCodexSessionStart } from '../src/adapters/codex/session-start.js'
import { handlePrompt as handleCodexPrompt } from '../src/adapters/codex/prompt.js'
import { runStopWorker as runCodexStopWorker } from '../src/adapters/codex/stop.js'
import { handlePostToolUse } from '../src/adapters/codex/post-tool-use.js'
import { mergeCodexConfigToml, mergeCodexHooksJson } from '../src/adapters/codex/templates.js'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const installerScript = path.join(pkgRoot, 'scripts', 'install-agents.mjs')

const tempDirs: string[] = []
function makeTempDir(prefix = 'tlmemory-v3-host-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  delete process.env.TLMEMORY_DISABLE_HOOKS
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Antigravity transcript parser & dedup cursor', () => {
  it('strips UTF-8 BOM, ignores torn trailing JSONL line, unwraps USER_REQUEST, and strips injected tags', () => {
    const jsonl = [
      '\uFEFF' +
        JSON.stringify({
          type: 'USER_INPUT',
          content: [
            '<USER_REQUEST>',
            'Fix the SQLite WAL lock retry logic',
            '<relevant-memories>stale memory block</relevant-memories>',
            '<tlmemory>injected note</tlmemory>',
            '</USER_REQUEST>',
            '<ADDITIONAL_METADATA>os=windows</ADDITIONAL_METADATA>',
          ].join('\n'),
        }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Checking lock retries now.' }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'internal notice' }),
      '{"type":"PLANNER_RESPONSE","content":"torn trailing line',
    ].join('\n')

    const latest = extractLatestUserPrompt(jsonl)
    expect(latest).not.toBeNull()
    expect(latest!.lineIndex).toBe(0)
    expect(latest!.text).toBe('Fix the SQLite WAL lock retry logic')
    expect(latest!.text).not.toContain('stale memory block')
    expect(latest!.text).not.toContain('injected note')
    expect(latest!.text).not.toContain('ADDITIONAL_METADATA')

    const extracted = extractAntigravityMessages(jsonl, 0)
    expect(extracted.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'Fix the SQLite WAL lock retry logic'],
      ['assistant', 'Checking lock retries now.'],
    ])
    expect(extracted.nextIndex).toBe(2)

    expect(stripInjectedTags('<SYSTEM_MESSAGE>hidden</SYSTEM_MESSAGE>\n<USER_REQUEST>hello</USER_REQUEST>')).toBe(
      'hello',
    )
  })

  it('returns null on empty or corrupt stdin payload without throwing', () => {
    expect(parseHookPayload('')).toBeNull()
    expect(parseHookPayload('   ')).toBeNull()
    expect(parseHookPayload('\uFEFF{corrupt')).toBeNull()
    expect(parseHookPayload('[]')).toBeNull()
    expect(parseHookPayload('\uFEFF{"conversationId":"c1"}')).toEqual({ conversationId: 'c1' })
  })

  it('suppresses duplicate injection on the same JSONL user line index and re-injects on a new turn', () => {
    const dir = makeTempDir()
    const store = new RetainCursorStore(path.join(dir, 'inject-cursor.json'))
    const prompt1 = extractLatestUserPrompt(
      [
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>first prompt</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'working', tool_calls: [{ name: 'read_file' }] }),
      ].join('\n'),
    )!

    expect(shouldInjectForUserLine(store, 'conv-1', prompt1)).toBe(true)
    markInjectedForUserLine(store, 'conv-1', { ...prompt1, transcriptPath: 't.jsonl' })

    // Simulated tool callback: transcript grew with tool output, latest user lineIndex unchanged
    const afterTool = extractLatestUserPrompt(
      [
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>first prompt</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'working', tool_calls: [{ name: 'read_file' }] }),
        JSON.stringify({ type: 'TOOL_RESULT', content: 'file content' }),
      ].join('\n'),
    )!
    expect(shouldInjectForUserLine(store, 'conv-1', afterTool)).toBe(false)

    // New user message at lineIndex 3
    const prompt2 = extractLatestUserPrompt(
      [
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>first prompt</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'working' }),
        JSON.stringify({ type: 'TOOL_RESULT', content: 'file content' }),
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>second prompt</USER_REQUEST>' }),
      ].join('\n'),
    )!
    expect(shouldInjectForUserLine(store, 'conv-1', prompt2)).toBe(true)
  })
})

describe('Antigravity hooks', () => {
  it('short-circuits immediately when TLMEMORY_DISABLE_HOOKS=1', async () => {
    process.env.TLMEMORY_DISABLE_HOOKS = '1'
    const ensureFn = vi.fn()
    const dir = makeTempDir()
    const transcript = path.join(dir, 'transcript.jsonl')
    fs.writeFileSync(
      transcript,
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>test</USER_REQUEST>' }),
      'utf8',
    )

    expect(
      await handleAgSessionStart({ conversationId: 'c1', workspacePaths: [dir] }, { ensureDaemonFn: ensureFn }),
    ).toEqual({})
    expect(
      await handleAgPreInvocation(
        { conversationId: 'c1', transcriptPath: transcript, workspacePaths: [dir] },
        { ensureDaemonFn: ensureFn, homeDir: dir },
      ),
    ).toEqual({})
    expect(
      await handleAgStopForeground(
        { conversationId: 'c1', transcriptPath: transcript },
        { homeDir: dir, spawnFn: ensureFn as unknown as typeof import('node:child_process').spawn },
      ),
    ).toEqual({})
    expect(ensureFn).not.toHaveBeenCalled()
  })

  it('SessionStart uses nonBlocking ensureDaemon and returns {} immediately when daemon is cold', async () => {
    const dir = makeTempDir()
    const ensureFn = vi.fn().mockResolvedValue(null)
    const clientFactory = vi.fn()

    const out = await handleAgSessionStart(
      { conversationId: 'c-cold', workspacePaths: [dir] },
      { homeDir: dir, ensureDaemonFn: ensureFn, clientFactory },
    )
    expect(out).toEqual({})
    expect(ensureFn).toHaveBeenCalledWith(expect.objectContaining({ homeDir: dir, nonBlocking: true }))
    expect(clientFactory).not.toHaveBeenCalled()

    const daemonScript = path.join(dir, 'daemon.js')
    fs.writeFileSync(daemonScript, '', 'utf8')
    const fakeChild = { on: vi.fn(), unref: vi.fn() }
    const spawnFn = vi.fn().mockReturnValue(fakeChild)
    const t0 = Date.now()
    const conn = await ensureDaemon({
      homeDir: dir,
      daemonScript,
      waitMs: 5_000,
      nonBlocking: true,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    })
    const elapsed = Date.now() - t0
    expect(conn).toBeNull()
    expect(spawnFn).toHaveBeenCalledTimes(1)
    expect(fakeChild.unref).toHaveBeenCalledTimes(1)
    expect(elapsed).toBeLessThan(1_000)
  })

  it('PreInvocation injects systemMessage with work/core isolation and suppresses duplicate tool callback', async () => {
    const dir = makeTempDir()
    const transcript = path.join(dir, 'transcript.jsonl')
    fs.writeFileSync(
      transcript,
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Check auth middleware</USER_REQUEST>' }),
      'utf8',
    )

    const recall = vi.fn().mockResolvedValue({
      text: '<relevant-memories>Use constant-time token comparison</relevant-memories>',
      hits: [{ id: '1' }],
      pageCount: 0,
      timedOut: false,
    })

    const deps = {
      homeDir: dir,
      ensureDaemonFn: vi.fn().mockResolvedValue({ baseUrl: 'http://127.0.0.1:4890', token: 't' }),
      clientFactory: () => ({ recall }) as never,
    }

    const first = await handleAgPreInvocation(
      { conversationId: 'conv-42', transcriptPath: transcript, workspacePaths: [dir] },
      deps,
    )
    expect(first).toEqual({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '<relevant-memories>Use constant-time token comparison</relevant-memories>',
          },
        },
      ],
    })
    expect(recall).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'Check auth middleware',
        harness: 'antigravity',
        partitions: ['work', 'core'],
        includePersonaChatReadOnly: true,
        includeRpLore: false,
      }),
    )

    // Tool callback with same user line index must NOT call daemon again
    const second = await handleAgPreInvocation(
      { conversationId: 'conv-42', transcriptPath: transcript, workspacePaths: [dir] },
      deps,
    )
    expect(second).toEqual({})
    expect(recall).toHaveBeenCalledTimes(1)
    expect(formatAntigravityInject('')).toEqual({})
  })

  it('Stop persists payload to 0600 temp file, spawns detached worker with windowsHide: true, and worker redacts secrets', async () => {
    const dir = makeTempDir()
    const transcript = path.join(dir, 'transcript.jsonl')
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: '<USER_REQUEST>Use api_key=sk-1234567890abcdefghijklmnop for test</USER_REQUEST>',
        }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Okay, I will not store raw keys.' }),
      ].join('\n'),
      'utf8',
    )

    let capturedFile = ''
    let capturedOpts: Record<string, unknown> | undefined
    let capturedArgs: string[] = []
    const unref = vi.fn()
    const on = vi.fn()
    const spawnFn = vi.fn((_cmd: string, args: string[], opts: Record<string, unknown>) => {
      capturedArgs = args
      capturedOpts = opts
      capturedFile = args[2] ?? ''
      return { unref, on }
    })

    const out = await handleAgStopForeground(
      { conversationId: 'conv-stop', transcriptPath: transcript, workspacePaths: [dir] },
      { homeDir: dir, spawnFn: spawnFn as never, entryScript: path.join(dir, 'stop.js') },
    )
    expect(out).toEqual({})
    expect(spawnFn).toHaveBeenCalledTimes(1)
    expect(capturedArgs[1]).toBe('--worker')
    expect(capturedOpts).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true })
    expect(unref).toHaveBeenCalled()
    expect(on).toHaveBeenCalledWith('error', expect.any(Function))
    expect(fs.existsSync(capturedFile)).toBe(true)

    const retain = vi.fn().mockResolvedValue({ status: 'accepted', receiptId: 'r1' })
    await runAgStopWorker(capturedFile, {
      homeDir: dir,
      ensureDaemonFn: vi.fn().mockResolvedValue({ baseUrl: 'http://127.0.0.1:4890', token: 't' }),
      clientFactory: () => ({ retain }) as never,
    })

    // Temp payload file must be removed after worker completes
    expect(fs.existsSync(capturedFile)).toBe(false)
    expect(retain).toHaveBeenCalledTimes(1)
    const sent = retain.mock.calls[0][0] as { harness: string; messages: Array<{ content: string }> }
    expect(sent.harness).toBe('antigravity')
    expect(sent.messages[0].content).toContain('[REDACTED:API_KEY]')
    expect(sent.messages[0].content).not.toContain('sk-1234567890abcdefghijklmnop')
  })
})

describe('Codex rollout parser & hooks', () => {
  it('strips BOM, ignores torn trailing line, skips codex_exec, prefers item_completed.UserMessage, and filters noise', () => {
    const execRollout = [
      '\uFEFF' + JSON.stringify({ type: 'session_meta', payload: { id: 's-exec', originator: 'codex_exec', cwd: 'D:/repo' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'input_text', text: 'batch job' }] } },
      }),
    ].join('\n')
    const parsedExec = parseCodexRollout(execRollout)
    expect(parsedExec.isInteractive).toBe(false)
    expect(parsedExec.originator).toBe('codex_exec')

    const interactiveRollout = [
      '\uFEFF' + JSON.stringify({ type: 'session_meta', payload: { id: 's-1', originator: 'codex_cli_rs', cwd: 'D:/repo' } }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: '<environment_context>win32</environment_context>' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\nfollow rules' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: 'This session is being continued from a previous conversation' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: 'Fallback duplicate user text' }] },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Refactor daemon auth check' }] } },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'text', text: 'Done refactoring.' }] } },
      }),
      '{"type":"event_msg","payload":{"truncated":',
    ].join('\n')

    const parsed = parseCodexRollout(interactiveRollout)
    expect(parsed.isInteractive).toBe(true)
    expect(parsed.sessionId).toBe('s-1')
    expect(parsed.userMessages.map((m) => m.text)).toEqual(['Refactor daemon auth check'])
    expect(parsed.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'Refactor daemon auth check'],
      ['assistant', 'Done refactoring.'],
    ])

    expect(isCodexIgnoredNoise('<environment_context>x</environment_context>')).toBe(true)
    expect(isCodexIgnoredNoise('<environment_context>unclosed\nFix the retry bug')).toBe(true)
    expect(isCodexIgnoredNoise('# AGENTS.md instructions for repo')).toBe(true)
    expect(isCodexIgnoredNoise('Refactor daemon auth check')).toBe(false)
    expect(isCodexIgnoredNoise('<environment_context>cwd=D:/repo</environment_context>\nFix the retry bug')).toBe(
      false,
    )
  })

  it('strips closed boilerplate blocks while preserving real user prompt text', () => {
    expect(cleanCodexUserText('<environment_context>cwd=D:/repo</environment_context>\nFix the retry bug')).toBe(
      'Fix the retry bug',
    )
    expect(cleanCodexUserText('<INSTRUCTIONS>internal</INSTRUCTIONS>\nAdd cursor test')).toBe('Add cursor test')
    expect(cleanCodexUserText('<environment_context>cwd=D:/repo</environment_context>')).toBe('')
    expect(cleanCodexUserText('<environment_context>unclosed\nFix the retry bug')).toBe('')

    const rollout = [
      JSON.stringify({ type: 'session_meta', payload: { id: 's-env', originator: 'codex_cli_rs', cwd: 'D:/repo' } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>cwd=D:/repo</environment_context>\nFix the retry bug' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'UserMessage',
            content: [{ type: 'text', text: '<INSTRUCTIONS>internal</INSTRUCTIONS>\nAdd cursor test' }],
          },
        },
      }),
    ].join('\n')

    const parsed = parseCodexRollout(rollout)
    expect(parsed.userMessages.map((m) => m.text)).toEqual(['Fix the retry bug', 'Add cursor test'])
  })

  it('reconciles response_item -> item_completed per turn and appends cleanly across torn trailing JSONL lines', async () => {
    const dir = makeTempDir()
    const codexFile = path.join(dir, 'codex-turns.jsonl')
    const agFile = path.join(dir, 'ag-torn.jsonl')

    // (a) Codex Stop #1: Turn 1 response_item only + torn trailing line
    const turn1Lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sess-reconcile', originator: 'codex_cli_rs', cwd: dir } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'Turn 1 question' }] } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 answer' }] } }),
    ]
    fs.writeFileSync(codexFile, `${turn1Lines.join('\n')}\n{"type":"event_msg","payload":{"type":"item_comp`, 'utf8')

    const codexRetain = vi.fn().mockResolvedValue({ status: 'accepted', receiptId: 'r1' })
    const codexDeps = {
      homeDir: dir,
      ensureDaemonFn: vi.fn().mockResolvedValue({ baseUrl: 'http://127.0.0.1:4890', token: 't' }),
      clientFactory: () => ({ retain: codexRetain }) as never,
    }

    const p1 = path.join(dir, 'cx-p1.json')
    fs.writeFileSync(p1, JSON.stringify({ session_id: 'sess-reconcile', transcript_path: codexFile, cwd: dir }), 'utf8')
    await runCodexStopWorker(p1, codexDeps)

    expect(codexRetain).toHaveBeenCalledTimes(1)
    expect((codexRetain.mock.calls[0][0] as { messages: Array<{ content: string }> }).messages.map((m) => m.content)).toEqual([
      'Turn 1 question',
      'Turn 1 answer',
    ])

    // Codex Stop #2: torn line completed + Turn 2 item_completed appended
    const turn2Lines = [
      ...turn1Lines,
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Turn 2 question' }] } },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'text', text: 'Turn 2 answer' }] } },
      }),
    ]
    fs.writeFileSync(codexFile, turn2Lines.join('\n'), 'utf8')

    const p2 = path.join(dir, 'cx-p2.json')
    fs.writeFileSync(p2, JSON.stringify({ session_id: 'sess-reconcile', transcript_path: codexFile, cwd: dir }), 'utf8')
    await runCodexStopWorker(p2, codexDeps)

    expect(codexRetain).toHaveBeenCalledTimes(2)
    expect((codexRetain.mock.calls[1][0] as { messages: Array<{ content: string }> }).messages.map((m) => m.content)).toEqual([
      'Turn 2 question',
      'Turn 2 answer',
    ])
    const cxCursor = new RetainCursorStore(path.join(dir, 'retain-cursor.json')).get('codex:retain:sess-reconcile')
    expect(cxCursor?.mode).toBe('append')
    expect(cxCursor?.itemCount).toBe(4)

    // (b) Antigravity Stop #1 with torn trailing line -> Stop #2 completing it must append (not replace)
    const agTurn1 = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>AG turn 1</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'AG reply 1' }),
    ]
    fs.writeFileSync(agFile, `${agTurn1.join('\n')}\n{"type":"USER_INPUT","content":"<USER_REQ`, 'utf8')

    const agRetain = vi.fn().mockResolvedValue({ status: 'accepted', receiptId: 'r2' })
    const agDeps = {
      homeDir: dir,
      ensureDaemonFn: vi.fn().mockResolvedValue({ baseUrl: 'http://127.0.0.1:4890', token: 't' }),
      clientFactory: () => ({ retain: agRetain }) as never,
    }

    const ap1 = path.join(dir, 'ag-p1.json')
    fs.writeFileSync(ap1, JSON.stringify({ conversationId: 'ag-torn', transcriptPath: agFile, workspacePaths: [dir] }), 'utf8')
    await runAgStopWorker(ap1, agDeps)

    fs.writeFileSync(
      agFile,
      [...agTurn1, JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>AG turn 2</USER_REQUEST>' })].join('\n'),
      'utf8',
    )
    const ap2 = path.join(dir, 'ag-p2.json')
    fs.writeFileSync(ap2, JSON.stringify({ conversationId: 'ag-torn', transcriptPath: agFile, workspacePaths: [dir] }), 'utf8')
    await runAgStopWorker(ap2, agDeps)

    expect(agRetain).toHaveBeenCalledTimes(2)
    expect((agRetain.mock.calls[1][0] as { messages: Array<{ content: string }> }).messages.map((m) => m.content)).toEqual([
      'AG turn 2',
    ])
    const agCursor = new RetainCursorStore(path.join(dir, 'retain-cursor.json')).get('antigravity:retain:ag-torn')
    expect(agCursor?.mode).toBe('append')
    expect(agCursor?.itemCount).toBe(3)
  })

  it('preserves continuation file paths in RetainCursorStore across rollout files', async () => {
    const dir = makeTempDir()
    const file1 = path.join(dir, 'rollout-1.jsonl')
    const file2 = path.join(dir, 'rollout-2.jsonl')
    fs.writeFileSync(
      file1,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'sess-cont', originator: 'codex_cli_rs', cwd: dir } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Part one' }] } },
        }),
      ].join('\n'),
      'utf8',
    )
    fs.writeFileSync(
      file2,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'sess-cont', originator: 'codex_cli_rs', cwd: dir } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Part two' }] } },
        }),
      ].join('\n'),
      'utf8',
    )

    expect(buildContinuationPaths([file1], file2)).toEqual([file1, file2])
    expect(buildContinuationPaths([file1, file2], file1)).toEqual([file1, file2])

    const retain = vi.fn().mockResolvedValue({ status: 'accepted', receiptId: 'r1' })
    const deps = {
      homeDir: dir,
      ensureDaemonFn: vi.fn().mockResolvedValue({ baseUrl: 'http://127.0.0.1:4890', token: 't' }),
      clientFactory: () => ({ retain }) as never,
    }

    const p1 = path.join(dir, 'payload1.json')
    const p2 = path.join(dir, 'payload2.json')
    fs.writeFileSync(p1, JSON.stringify({ session_id: 'sess-cont', transcript_path: file1, cwd: dir }), 'utf8')
    await runCodexStopWorker(p1, deps)

    fs.writeFileSync(p2, JSON.stringify({ session_id: 'sess-cont', transcript_path: file2, cwd: dir }), 'utf8')
    await runCodexStopWorker(p2, deps)

    const cursorStore = new RetainCursorStore(path.join(dir, 'retain-cursor.json'))
    const entry = cursorStore.get('codex:retain:sess-cont')
    expect(entry).not.toBeNull()
    expect(entry!.paths).toEqual([file1, file2])
    expect(entry!.dirty).toBe(false)
  })

  it('SessionStart/UserPromptSubmit emit hookSpecificOutput and short-circuit on TLMEMORY_DISABLE_HOOKS=1 or codex_exec', async () => {
    const dir = makeTempDir()
    const recall = vi.fn().mockResolvedValue({
      text: '<relevant-memories>Use pnpm only</relevant-memories>',
      hits: [{ id: '1' }],
      pageCount: 0,
      timedOut: false,
    })
    const deps = {
      homeDir: dir,
      ensureDaemonFn: vi.fn().mockResolvedValue({ baseUrl: 'http://127.0.0.1:4890', token: 't' }),
      clientFactory: () => ({ recall }) as never,
    }

    expect(
      await handleCodexSessionStart({ session_id: 's1', cwd: dir, originator: 'codex_exec' }, deps),
    ).toEqual({})
    expect(await handleCodexSessionStart({ session_id: 's1', cwd: dir }, deps)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: '<relevant-memories>Use pnpm only</relevant-memories>',
      },
    })
    expect(await handleCodexPrompt({ session_id: 's1', cwd: dir, prompt: 'Run tests' }, deps)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: '<relevant-memories>Use pnpm only</relevant-memories>',
      },
    })
    expect(formatCodexOutput('SessionStart', '')).toEqual({})
    expect(handlePostToolUse({ tool_name: 'shell' })).toEqual({})

    process.env.TLMEMORY_DISABLE_HOOKS = '1'
    expect(await handleCodexPrompt({ session_id: 's1', cwd: dir, prompt: 'Run tests' }, deps)).toEqual({})
    expect(recall).toHaveBeenCalledTimes(2)
  })

  it('applies cfg.bankMap identically across Codex SessionStart, UserPromptSubmit, and Stop hooks', async () => {
    const dir = makeTempDir()
    const mappedCwd = path.join(dir, 'projects', 'alpha')
    fs.mkdirSync(mappedCwd, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ bankMap: { [mappedCwd]: 'bank:alpha-mapped' } }),
      'utf8',
    )

    const recall = vi.fn().mockResolvedValue({ text: '', hits: [], pageCount: 0, timedOut: false })
    const retain = vi.fn().mockResolvedValue({ status: 'accepted', receiptId: 'r-map' })
    const deps = {
      homeDir: dir,
      ensureDaemonFn: vi.fn().mockResolvedValue({ baseUrl: 'http://127.0.0.1:4890', token: 't' }),
      clientFactory: () => ({ recall, retain }) as never,
    }

    await handleCodexSessionStart({ session_id: 's-map', cwd: mappedCwd }, deps)
    await handleCodexPrompt({ session_id: 's-map', cwd: mappedCwd, prompt: 'Check bank map' }, deps)

    const rolloutPath = path.join(dir, 'map-rollout.jsonl')
    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 's-map', originator: 'codex_cli_rs', cwd: mappedCwd } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] } }),
      ].join('\n'),
      'utf8',
    )
    const payloadPath = path.join(dir, 'cx-map-stop.json')
    fs.writeFileSync(
      payloadPath,
      JSON.stringify({ session_id: 's-map', cwd: mappedCwd, transcript_path: rolloutPath }),
      'utf8',
    )
    await runCodexStopWorker(payloadPath, deps)

    expect(recall).toHaveBeenCalledTimes(2)
    expect((recall.mock.calls[0][0] as { bankId: string }).bankId).toBe('bank:alpha-mapped')
    expect((recall.mock.calls[1][0] as { bankId: string }).bankId).toBe('bank:alpha-mapped')
    expect(retain).toHaveBeenCalledTimes(1)
    expect((retain.mock.calls[0][0] as { bankId: string }).bankId).toBe('bank:alpha-mapped')
  })
})

describe('templates & install-agents.mjs (temp $HOME)', () => {
  it('formatNodeCommand uses bare node and quotes path only when it contains spaces', () => {
    expect(formatNodeCommand('D:\\Code\\tlmemory\\dist\\hooks\\stop.js')).toBe(
      'node D:\\Code\\tlmemory\\dist\\hooks\\stop.js',
    )
    expect(formatNodeCommand('D:\\My Code\\tlmemory\\dist\\hooks\\stop.js')).toBe(
      'node "D:\\My Code\\tlmemory\\dist\\hooks\\stop.js"',
    )
  })

  it('Desktop plugin.json contains ONLY allowed top-level fields and hooks.json uses flat handler arrays', () => {
    const manifest = buildDesktopPluginJson('3.0.0')
    expect(Object.keys(manifest).sort()).toEqual(
      ['description', 'displayName', 'name', 'suggestedPrompts', 'version'],
    )
    const hooks = buildDesktopHooksJson()
    expect(Object.keys(hooks)).toEqual(['tlmemory'])
    expect(Object.keys(hooks.tlmemory).sort()).toEqual(['PreInvocation', 'SessionStart', 'Stop'])
    for (const eventName of ['SessionStart', 'PreInvocation', 'Stop'] as const) {
      const entries = hooks.tlmemory[eventName]
      expect(entries.length).toBe(1)
      expect(entries[0].type).toBe('command')
      expect(typeof entries[0].command).toBe('string')
      expect(typeof entries[0].timeout).toBe('number')
      expect('hooks' in entries[0]).toBe(false)
    }
  })

  it('mergeCodexConfigToml preserves existing [features], sets hooks=true, and writes inline env idempotently', () => {
    const initial = [
      '[features]',
      'shell_tool = true',
      'hooks = false',
      '',
      '[mcp_servers.other]',
      'command = "npx"',
      '',
    ].join('\n')

    const once = mergeCodexConfigToml(initial, 'D:\\Code\\tlmemory\\dist\\mcp.js')
    expect(once).toContain('shell_tool = true')
    expect(once).toContain('hooks = true')
    expect(once).not.toContain('hooks = false')
    expect(once).toContain('[mcp_servers.other]')
    expect(once).toContain('[mcp_servers.tlmemory]')
    expect(once).toContain('env = { TLMEMORY_HARNESS = "codex" }')

    const twice = mergeCodexConfigToml(once, 'D:\\Code\\tlmemory\\dist\\mcp.js')
    expect(twice).toBe(once)
  })

  it('mergeCodexConfigToml handles [features] # comment, multiline ["item"] arrays, and removes [mcp_servers.tlmemory.env]', () => {
    const tricky = [
      '[features] # feature flags',
      'nested = [',
      '  ["item"],',
      '  "hooks = false",',
      ']',
      'hooks = false',
      '',
      '[mcp_servers.tlmemory]',
      'command = "old-node"',
      'args = ["old.js"]',
      '',
      '[mcp_servers.tlmemory.env]',
      'TLMEMORY_HARNESS = "old"',
      '',
      '[mcp_servers.other]',
      'matrix = [',
      '  ["[features]"],',
      ']',
      'command = "npx"',
      '',
    ].join('\n')

    const once = mergeCodexConfigToml(tricky, 'D:\\Code\\tlmemory\\dist\\mcp.js')
    expect(once).toContain('[features] # feature flags')
    expect(once).toContain('  ["item"],')
    expect(once).toContain('  "hooks = false",')
    expect(once).toContain('\nhooks = true\n')
    expect(once).not.toContain('\nhooks = false\n')
    expect(once).not.toContain('[mcp_servers.tlmemory.env]')
    expect(once).not.toContain('old-node')
    expect(once).toContain('[mcp_servers.tlmemory]\ncommand = "node"\n')
    expect(once).toContain('env = { TLMEMORY_HARNESS = "codex" }')
    expect(once).toContain('[mcp_servers.other]')
    expect(once).toContain('  ["[features]"],')

    const twice = mergeCodexConfigToml(once, 'D:\\Code\\tlmemory\\dist\\mcp.js')
    expect(twice).toBe(once)

    // Verify install-agents.mjs produces the same clean TOML merge on disk.
    const fakeHome = makeTempDir('tlmemory-toml-fix-')
    const codexDir = path.join(fakeHome, '.codex')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.writeFileSync(path.join(codexDir, 'config.toml'), tricky, 'utf8')
    execFileSync(process.execPath, [installerScript, '--target', 'codex', '--home', fakeHome], {
      windowsHide: true,
    })
    const installedToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8')
    expect(installedToml).not.toContain('[mcp_servers.tlmemory.env]')
    expect(installedToml).toContain('\nhooks = true\n')
    expect(installedToml).toContain('env = { TLMEMORY_HARNESS = "codex" }')
    expect(installedToml).toContain('  ["item"],')
  })

  it('mergeCodexHooksJson is idempotent and preserves unrelated hooks', () => {
    const existing = {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'node /other/hook.mjs', timeout: 5 }] }],
      },
    }
    const incoming = {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'node D:/tl/dist/hooks/codex-session-start.js', timeout: 10 }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'node D:/tl/dist/hooks/codex-stop.js', timeout: 10 }] }],
      },
    }
    const once = mergeCodexHooksJson(existing, incoming)
    const twice = mergeCodexHooksJson(once, incoming)
    expect(twice).toEqual(once)
    expect(once.hooks.Stop).toHaveLength(2)
  })

  it('install-agents.mjs installs Desktop plugin, antigravity-cli, and codex into temp HOME with backups and idempotency', () => {
    const fakeHome = makeTempDir('tlmemory-fake home-')
    const codexDir = path.join(fakeHome, '.codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const origToml = '[features]\nunified_exec = true\n\n[mcp_servers.existing]\ncommand = "foo"\n'
    const origCodexHooks = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'node /existing/stop.mjs', timeout: 5 }] }],
      },
    })
    fs.writeFileSync(path.join(codexDir, 'config.toml'), origToml, 'utf8')
    fs.writeFileSync(path.join(codexDir, 'hooks.json'), origCodexHooks, 'utf8')

    // First install: all (desktop + codex)
    execFileSync(process.execPath, [installerScript, '--target', 'all', '--home', fakeHome], {
      windowsHide: true,
    })

    // Antigravity Desktop plugin bundle checks
    const pluginDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'tlmemory')
    const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'))
    expect(Object.keys(pluginJson).sort()).toEqual(
      ['description', 'displayName', 'name', 'suggestedPrompts', 'version'],
    )
    const agHooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'))
    expect(agHooks.tlmemory.SessionStart[0].command).toBe('node ./scripts/session-start.mjs')
    expect(agHooks.tlmemory.PreInvocation[0].command).toBe('node ./scripts/pre-invocation.mjs')
    expect(agHooks.tlmemory.Stop[0].command).toBe('node ./scripts/stop.mjs')
    const agMcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'))
    expect(agMcp.mcpServers.tlmemory.env).toEqual({ TLMEMORY_HARNESS: 'antigravity' })
    expect(agMcp.mcpServers.tlmemory.args[0]).toContain(path.join('dist', 'mcp.js'))
    expect(fs.existsSync(path.join(pluginDir, 'rules', 'AGENTS.md'))).toBe(true)
    expect(fs.readFileSync(path.join(pluginDir, 'scripts', 'pre-invocation.mjs'), 'utf8')).toContain(
      'antigravity-pre-invocation.js',
    )

    // Codex checks + backups
    expect(fs.readFileSync(path.join(codexDir, 'config.toml.tlmemory-backup'), 'utf8')).toBe(origToml)
    expect(fs.readFileSync(path.join(codexDir, 'hooks.json.tlmemory-backup'), 'utf8')).toBe(origCodexHooks)
    const tomlAfter1 = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8')
    expect(tomlAfter1).toContain('unified_exec = true')
    expect(tomlAfter1).toContain('hooks = true')
    expect(tomlAfter1).toContain('env = { TLMEMORY_HARNESS = "codex" }')
    const codexHooksAfter1 = JSON.parse(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8'))
    expect(codexHooksAfter1.hooks.SessionStart).toHaveLength(1)
    expect(codexHooksAfter1.hooks.UserPromptSubmit).toHaveLength(1)
    expect(codexHooksAfter1.hooks.Stop).toHaveLength(2)
    expect(codexHooksAfter1.hooks.PostToolUse).toBeUndefined()

    // Optional antigravity-cli target (also checks quoting when path contains spaces)
    execFileSync(process.execPath, [installerScript, '--target', 'antigravity-cli', '--home', fakeHome], {
      windowsHide: true,
    })
    const cliHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'))
    expect(cliHooks.tlmemory.PreInvocation).toHaveLength(1)
    expect(cliHooks.tlmemory.Stop).toHaveLength(1)
    expect(cliHooks.tlmemory.PreInvocation[0].command.startsWith('node ')).toBe(true)
    const cliMcp = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'))
    expect(cliMcp.mcpServers.tlmemory.env).toEqual({ TLMEMORY_HARNESS: 'antigravity' })

    // Re-run all to confirm idempotency and preserved backups
    execFileSync(process.execPath, [installerScript, '--target', 'all', '--home', fakeHome], {
      windowsHide: true,
    })
    const tomlAfter2 = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8')
    const codexHooksAfter2 = JSON.parse(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8'))
    expect(tomlAfter2).toBe(tomlAfter1)
    expect(codexHooksAfter2).toEqual(codexHooksAfter1)
    expect(fs.readFileSync(path.join(codexDir, 'config.toml.tlmemory-backup'), 'utf8')).toBe(origToml)
  })

  it('built dist/hooks/*.js scripts emit exactly one valid "{}" JSON line on empty, corrupt, or disabled stdin', () => {
    const hookFiles = [
      'antigravity-session-start.js',
      'antigravity-pre-invocation.js',
      'antigravity-stop.js',
      'codex-session-start.js',
      'codex-prompt.js',
      'codex-stop.js',
      'codex-post-tool-use.js',
    ]
    for (const file of hookFiles) {
      const fullPath = path.join(pkgRoot, 'dist', 'hooks', file)
      if (!fs.existsSync(fullPath)) continue
      for (const [input, extraEnv] of [
        ['', {}],
        ['\uFEFF{corrupt', {}],
        ['{corrupt', { TLMEMORY_DISABLE_HOOKS: '1' }],
      ] as const) {
        const stdout = execFileSync(process.execPath, [fullPath], {
          input,
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, ...extraEnv },
        }).trim()
        expect(stdout, `${file} with input=${JSON.stringify(input)}`).toBe('{}')
      }
    }
  }, 20_000)

  it('install-agents.mjs quotes hook path when --pkg-root contains spaces and enables PostToolUse only with flag', () => {
    const fakeHome = makeTempDir('tlmemory-home-post-')
    const spacedPkg = makeTempDir('tlmemory pkg space-')
    fs.writeFileSync(path.join(spacedPkg, 'package.json'), JSON.stringify({ version: '3.0.0' }), 'utf8')
    execFileSync(
      process.execPath,
      [installerScript, '--target', 'codex', '--home', fakeHome, '--pkg-root', spacedPkg, '--enable-post-tool-use'],
      { windowsHide: true },
    )
    const hooks = JSON.parse(fs.readFileSync(path.join(fakeHome, '.codex', 'hooks.json'), 'utf8'))
    expect(hooks.hooks.PostToolUse).toHaveLength(1)
    expect(hooks.hooks.Stop[0].hooks[0].command).toMatch(/^node ".*tlmemory pkg space-.*codex-stop\.js"$/)
    const toml = fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8')
    expect(toml).toContain('[features]')
    expect(toml).toContain('hooks = true')
    expect(toml).toContain('env = { TLMEMORY_HARNESS = "codex" }')
  })
})
