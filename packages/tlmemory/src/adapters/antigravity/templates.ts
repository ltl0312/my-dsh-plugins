// packages/tlmemory/src/adapters/antigravity/templates.ts
// Pure generators for Antigravity Desktop plugin bundle and optional CLI hook configuration.

import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const ANTIGRAVITY_ALLOWED_PLUGIN_FIELDS = [
  'name',
  'displayName',
  'version',
  'description',
  'suggestedPrompts',
] as const

export interface DesktopPluginManifest {
  name: string
  displayName: string
  version: string
  description: string
  suggestedPrompts: string[]
}

export interface CommandHookEntry {
  type: 'command'
  command: string
  timeout: number
}

export interface MatcherHookGroup {
  hooks: CommandHookEntry[]
}

export interface DesktopHooksConfig {
  tlmemory: {
    SessionStart: MatcherHookGroup[]
    PreInvocation: MatcherHookGroup[]
    Stop: MatcherHookGroup[]
  }
}

export interface CliHooksEntry {
  PreInvocation: Array<{ command: string; timeout: number }>
  Stop: Array<{ command: string; timeout: number }>
}

/** Bare `node`, quoting the script path ONLY when it contains whitespace (Windows runs without shell). */
export function formatNodeCommand(scriptPath: string): string {
  return /\s/.test(scriptPath) ? `node "${scriptPath}"` : `node ${scriptPath}`
}

/** Generates plugin.json with strictly the 5 allowed top-level fields. */
export function buildDesktopPluginJson(version = '3.0.0'): DesktopPluginManifest {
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

/** Generates Antigravity Desktop plugin hooks.json under the `tlmemory` customization namespace. */
export function buildDesktopHooksJson(): DesktopHooksConfig {
  return {
    tlmemory: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'node ./scripts/session-start.mjs', timeout: 10 }] }],
      PreInvocation: [{ hooks: [{ type: 'command', command: 'node ./scripts/pre-invocation.mjs', timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'node ./scripts/stop.mjs', timeout: 10 }] }],
    },
  }
}

/** Generates mcp_config.json pointing to the built `dist/mcp.js` with explicit `TLMEMORY_HARNESS`. */
export function buildMcpConfigJson(mcpEntryPath: string, harness = 'antigravity') {
  return {
    mcpServers: {
      tlmemory: {
        command: 'node',
        args: [path.resolve(mcpEntryPath)],
        env: {
          TLMEMORY_HARNESS: harness,
        },
      },
    },
  }
}

/** Generates a thin ESM shim importing the built hook entry and invoking `main()`. */
export function buildHookShim(distHookPath: string): string {
  const fileUrl = pathToFileURL(path.resolve(distHookPath)).href
  return [
    `const mod = await import(${JSON.stringify(fileUrl)})`,
    `if (typeof mod.main === 'function') await mod.main()`,
    '',
  ].join('\n')
}

export function buildAntigravityAgentsMd(): string {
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

/** Generates flat Antigravity CLI hook entries for `~/.gemini/config/hooks.json["tlmemory"]`. */
export function buildCliHooksEntry(scripts: { preInvocation: string; stop: string }): CliHooksEntry {
  return {
    PreInvocation: [{ command: formatNodeCommand(path.resolve(scripts.preInvocation)), timeout: 10 }],
    Stop: [{ command: formatNodeCommand(path.resolve(scripts.stop)), timeout: 10 }],
  }
}
