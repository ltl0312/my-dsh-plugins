// packages/tlembed/scripts/dump-leaves.mjs
//
// 临时工具：把长期记忆库里的叶子节点导出一小部分，用于人工编写 gold set 查询。
// 用法：node scripts/dump-leaves.mjs [limit]
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'

const file = process.env.TLMEMORY_DB ?? path.join(os.homedir(), '.dsh', 'tlmemory.db')
const limit = Number(process.argv[2] ?? 40)
const db = new DatabaseSync(file, { readOnly: true })
const rows = db
  .prepare(
    `SELECT id, tree_type, path, name, content, keywords, tags
       FROM nodes
      WHERE is_leaf = 1 AND status NOT IN ('pending','merged','superseded')
      ORDER BY length(content) DESC
      LIMIT ?`,
  )
  .all(limit)
db.close()

for (const row of rows) {
  const content = String(row.content ?? '').replace(/\s+/g, ' ').slice(0, 70)
  console.log(`${row.id}\t${row.tree_type}\t${row.path}${row.name}\t${content}`)
}
