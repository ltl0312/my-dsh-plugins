// packages/tlmemory/src/core/migrate-runtime.ts
// Minimal re-export barrel bundled to dist/migrate-core.js so CLI migration scripts
// reuse schema v3 DDL and core helpers directly without duplicating logic.

export { MemoryDB, normalizedContentHash, sanitizeSegment } from './db.js'
export {
  buildSyntheticPath,
  defaultPolicyForHarness,
  disambiguateName,
  resolveBank,
} from './scope.js'
export { RetireJournal } from './lifecycle/retire-journal.js'
export { redactSecrets } from './lifecycle/redact.js'
export { createVerifiedSnapshot } from './lifecycle/snapshot.js'
export { MarkdownStore, decodeMarkdownDoc, encodeMarkdownDoc } from './markdown-store.js'
export { defaultHomeDir, ensureAuthToken, savePrivateConfig } from './config-store.js'
export { openDatabase } from '../sqlite.js'
export { DOWNGRADE_TARGET, familyOfType, isKnownMemoryType } from './types.js'
export { derivePartition, isPartition, normalizeCharId } from '../partition.js'
export { normalizeRoot, projectScopeOf } from '../workspaces.js'
