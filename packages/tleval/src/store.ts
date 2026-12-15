// packages/tleval/src/store.ts
//
// score.json 的落盘位置与读写。
//
// 路径：`$DSH_HOME/tleval/<pkg>/score.json`（DSH_HOME 缺省 ~/.dsh）。
// 选 DSH_HOME 而不是 cwd：体检是「这台机器上这个包的表现」，跟着用户目录走才对；
// 放进 cwd 会让同一个包在不同仓库里出两份互不相关的卡。

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ScoreCard } from './types.js'

/** 当前 DSH 用户目录 */
export function dshHome(): string {
  const override = process.env.DSH_HOME?.trim()
  return override && override.length > 0 ? override : join(homedir(), '.dsh')
}

/** 体检结果根目录 */
export function evalRoot(home: string = dshHome()): string {
  return join(home, 'tleval')
}

/** 某个包的 score.json 路径（包名里的 / 会建子目录，@scope/name 因此天然分层） */
export function scorePath(pkg: string, home: string = dshHome()): string {
  return join(evalRoot(home), pkg, 'score.json')
}

/** 写卡：目录不存在就建；返回实际落盘路径 */
export function saveScoreCard(card: ScoreCard, home: string = dshHome()): string {
  const path = scorePath(card.pkg, home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(card, null, 2)}\n`, 'utf8')
  return path
}

/** 读卡：不存在或解析失败返回 null（不抛） */
export function loadScoreCard(pkg: string, home: string = dshHome()): ScoreCard | null {
  const path = scorePath(pkg, home)
  if (!existsSync(path)) return null
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return value as ScoreCard
  } catch {
    return null
  }
}

export interface StoredCard {
  pkg: string
  score: number
  checkedAt: string
  layers: ScoreCard['layers']
  path: string
}

/** 列出已体检的包（按 checkedAt 倒序） */
export function listScoreCards(home: string = dshHome()): StoredCard[] {
  const root = evalRoot(home)
  if (!existsSync(root)) return []
  const out: StoredCard[] = []

  const walk = (dir: string, depth: number, prefix: string): void => {
    if (depth > 3) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    if (entries.includes('score.json')) {
      const path = join(dir, 'score.json')
      try {
        const card = JSON.parse(readFileSync(path, 'utf8')) as ScoreCard
        out.push({
          pkg: prefix,
          score: typeof card.score === 'number' ? card.score : 0,
          checkedAt: typeof card.checkedAt === 'string' ? card.checkedAt : '',
          layers: card.layers,
          path,
        })
      } catch {
        /* 坏卡跳过即可，不要因为一张坏卡列不出别的 */
      }
    }
    for (const entry of entries) {
      const full = join(dir, entry)
      let stat
      try {
        stat = statSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) walk(full, depth + 1, prefix.length > 0 ? `${prefix}/${entry}` : entry)
    }
  }

  walk(root, 0, '')
  out.sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))
  return out
}
