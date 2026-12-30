// packages/tlmemory/tests/v3-workspace-isolation.spec.ts
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryDB } from '../src/core/db.js'
import { DaemonServer } from '../src/daemon/server.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('cross-agent workspace isolation & promotion', () => {
  it('enriches /api/projects with harnesses/rootExists/globalLeafCount, filters /api/nodes by q, and promotes safely', async () => {
    const homeDir = makeTempDir('tlm-ws-')
    const existingRepoDir = makeTempDir('tlm-repo-exists-')
    const missingRepoDir = path.join(existingRepoDir, 'does-not-exist-on-disk')
    const db = new MemoryDB(':memory:')
    const token = 'test-token-ws'

    db.registerProject('repo:aaa111222333', 'AlphaApp', existingRepoDir)
    db.registerProject('repo:bbb444555666', 'GhostRepo', missingRepoDir)

    const alphaNode = db.upsertByExtKey({
      extKey: 'ws:alpha:1',
      bankId: 'repo:aaa111222333',
      treeType: 'repo:aaa111222333',
      visibility: 'workspace',
      family: 'work',
      scope: 'work',
      memType: 'project_rule',
      name: 'Alpha 构建规则',
      content: 'Alpha 仓库使用 pnpm build 打包。',
      harness: 'codex',
      source: 'auto',
      status: 'confirmed',
    })
    db.upsertByExtKey({
      extKey: 'ws:ghost:1',
      bankId: 'repo:bbb444555666',
      treeType: 'repo:bbb444555666',
      visibility: 'workspace',
      family: 'work',
      scope: 'work',
      memType: 'work_fact',
      name: 'Ghost 遗留说明',
      content: '仅在另一台设备打开过的独有暗号 XYZ9876。',
      harness: 'dsh',
      source: 'auto',
      status: 'confirmed',
    })
    const rpNode = db.upsertByExtKey({
      extKey: 'ws:alpha:rp',
      bankId: 'repo:aaa111222333',
      treeType: 'repo:aaa111222333',
      visibility: 'workspace',
      family: 'chat',
      scope: 'rp',
      memType: 'fact',
      name: 'RP 设定',
      content: '禁止晋升至全局。',
      harness: 'tlrp',
      source: 'auto',
      status: 'confirmed',
    })
    db.upsertByExtKey({
      extKey: 'global:1',
      bankId: 'global',
      treeType: 'global',
      visibility: 'global',
      family: 'work',
      scope: 'work',
      memType: 'project_rule',
      name: '全局默认规则',
      content: '跨仓库通用习惯。',
      harness: 'antigravity',
      source: 'manual',
      status: 'confirmed',
    })

    const server = new DaemonServer({ db, homeDir, port: 39488, token })
    expect(await server.start()).toBe('bound')
    const baseUrl = server.getBaseUrl()
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

    try {
      const projRes = await fetch(`${baseUrl}/api/projects`, { headers })
      const projJson = (await projRes.json()) as {
        globalLeafCount: number
        data: Array<{ scope: string; rootExists: boolean | null; harnesses: string[] }>
      }
      expect(projRes.status).toBe(200)
      expect(projJson.globalLeafCount).toBe(1)
      const alpha = projJson.data.find((p) => p.scope === 'repo:aaa111222333')
      const ghost = projJson.data.find((p) => p.scope === 'repo:bbb444555666')
      expect(alpha?.rootExists).toBe(true)
      expect(alpha?.harnesses).toContain('codex')
      expect(ghost?.rootExists).toBe(false)
      expect(ghost?.harnesses).toEqual(['dsh'])

      // Search q filters across nodes cleanly
      const qRes = await fetch(`${baseUrl}/api/nodes?leavesOnly=true&q=XYZ9876&limit=10`, { headers })
      const qJson = (await qRes.json()) as { data: Array<{ name: string }> }
      expect(qJson.data).toHaveLength(1)
      expect(qJson.data[0]?.name).toBe('Ghost遗留说明')

      // RP/lore promotion must be blocked
      const rpPromo = await fetch(`${baseUrl}/api/nodes/${rpNode.id}/promote`, {
        method: 'POST',
        headers,
      })
      expect(rpPromo.status).toBe(400)

      // Work memory promotion copies to global without removing original workspace copy
      const okPromo = await fetch(`${baseUrl}/api/nodes/${alphaNode.id}/promote`, {
        method: 'POST',
        headers,
      })
      expect(okPromo.status).toBe(200)
      const okJson = (await okPromo.json()) as { alreadyGlobal: boolean; data: { tree_type: string; visibility: string } }
      expect(okJson.alreadyGlobal).toBe(false)
      expect(okJson.data.tree_type).toBe('global')
      expect(okJson.data.visibility).toBe('global')
      expect(db.countGlobalLeaves()).toBe(2)
      expect(db.getNode(alphaNode.id)?.tree_type).toBe('repo:aaa111222333')
    } finally {
      await server.stop()
      db.close()
    }
  })
})
