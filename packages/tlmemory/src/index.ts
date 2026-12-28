// packages/tlmemory/src/index.ts
// Package entrypoint for dsh-plugin-tlmemory v3:
//   - Delegates Cordis plugin lifecycle (`name`, `inject`, `apply`) to `src/adapters/dsh/index.ts`.
//   - Preserves legacy value/type re-exports (`MemoryDB`, `Config`, etc.) so `dist-artifact.spec.ts`
//     and existing companion scripts/consumers remain intact.
import fs from 'node:fs'
import path from 'node:path'
import { projectScopeOf } from './workspaces.js'

// Legacy v1/v2 re-exports kept for package artifact contract and existing tooling.
export { MemoryDB } from './db.js'
export { MemoryExtractor } from './extractor.js'
export { MemoryCompactor } from './compactor.js'
export { registerMemoryTools, toContentBlocks, toToolResult } from './tools.js'
export type { ToolResultEnvelope, ToolTextBlock, ScopeResolver } from './tools.js'
export { MemoryRecallEngine } from './recall.js'
export { MemoryConsolidator, clusterCandidates, diceCoefficient, pathsAreSimilar } from './consolidator.js'
export type { MergeCluster, ConsolidateReport } from './consolidator.js'
export { MemoryServer, isFetchForbiddenPort } from './server.js'
export { TurnTracker } from './turn-tracker.js'
export type {
  MemoryNode,
  MemoryScope,
  MemoryCategory,
  ProjectSummary,
  SearchOptions,
  SearchResult,
  RawReflectionItem,
  ReflectionResponse,
  SaveMemoryArgs,
  QueryMemoryArgs,
  TurnTrackItem,
} from './types.js'
export type { CurrentProject } from './server.js'
export {
  loadWorkspaceRegistry,
  projectScopeOf,
  resolveDshHome,
  workspaceRegistryPath,
} from './workspaces.js'
export type { WorkspaceRegistry } from './workspaces.js'
export type { ProjectPruneOptions, OrphanMergeOptions, OrphanMergeResult } from './db.js'
export { Config } from './config.js'

// DSH v3 adapter delegation (single-instance daemon, host token proxy, dual tools, lifecycle hooks).
export { name, inject, apply, applyDshAdapter, RECALL_SOURCE, historyEndsWithRecall } from './adapters/dsh/index.js'
export type { TLMemoryService, DshAdapterOptions } from './adapters/dsh/index.js'

/** Legacy vector reindex hook kept as a safe no-op message when v3 daemon manages indexing. */
export async function requestReindex(_force = false): Promise<string> {
  return 'tlmemory v3 由守护进程管理向量索引；请通过 memory_reindex 工具触发重建'
}

export interface ProjectIdentity {
  scope: string
  name: string
  root: string
}

export function resolveProjectIdentity(workspaceDir?: string): ProjectIdentity {
  const fallbackRoot = path.normalize(process.cwd())
  const explicit = workspaceDir ?? process.env.DSH_WORKSPACE_DIR
  let currentDir = explicit ? path.normalize(explicit) : fallbackRoot
  let root = currentDir
  while (currentDir !== path.parse(currentDir).root) {
    if (fs.existsSync(path.join(currentDir, '.git'))) {
      root = path.normalize(currentDir)
      break
    }
    currentDir = path.dirname(currentDir)
  }
  const hashRoot = path.normalize(root)
  return { scope: projectScopeOf(hashRoot), name: path.basename(hashRoot) || 'unknown-project', root: hashRoot }
}
