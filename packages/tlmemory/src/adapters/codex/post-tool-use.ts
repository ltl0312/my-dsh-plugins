// packages/tlmemory/src/adapters/codex/post-tool-use.ts
// Optional Codex PostToolUse hook (disabled unless installed with --enable-post-tool-use).
// Fail-open pass-through respecting TLMEMORY_DISABLE_HOOKS=1, BOM stripping, and corrupt stdin safety.

import {
  hooksDisabled,
  isMainModule,
  parseHookPayload,
  readStdinSafe,
  writeJsonStdout,
} from '../antigravity/transcript.js'

export function handlePostToolUse(_payload: Record<string, unknown>): Record<string, never> {
  if (hooksDisabled()) return {}
  return {}
}

export async function main(): Promise<void> {
  if (hooksDisabled()) {
    writeJsonStdout({})
    return
  }
  try {
    const raw = await readStdinSafe()
    const payload = parseHookPayload(raw)
    writeJsonStdout(payload ? handlePostToolUse(payload) : {})
  } catch {
    writeJsonStdout({})
  }
}

if (isMainModule(import.meta.url)) {
  void main()
}
