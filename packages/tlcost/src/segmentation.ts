// packages/tlcost/src/segmentation.ts
//
// 把一段注入文本按 `## ` 二级标题切成块并逐块判归属。
//
// 两条容易踩反的规则（都有真实数据依据）：
//  1. **人设正文自带 H2**（「一、核心元数据」「二、官方全文本考据库」……）。如果
//     逐块 classifyText 判不出指纹就落 unlabeled，persona 会被打碎成十几行，
//     占比从 92% 掉到 0.1%。所以判不出时回落到调用方给的归属标签。
//  2. 混合注入块（defaultLabel = runtime-context）里每个 H2 真的可能是新来源，
//     那里必须保留 unlabeled:，否则「不知道是什么」会被伪装成已知来源。

import { estimateTokens } from './tokens.js'
import { classifyText } from './fingerprints.js'
import type { Segment, SourceLabel } from './types.js'

export interface TextSegment {
  label: SourceLabel
  title: string
  text: string
  tokens: number
}

function classifyHeading(text: string, title: string, fallback: SourceLabel): SourceLabel {
  const label = classifyText(text, title)
  if (label.startsWith('unlabeled:') && fallback !== 'runtime-context') return fallback
  return label
}

function classifyPreamble(text: string, defaultLabel: SourceLabel): SourceLabel {
  const label = classifyText(text, '')
  if (label.startsWith('unlabeled:')) return defaultLabel
  return label
}

export function segmentText(text: string, defaultLabel: SourceLabel = 'runtime-context'): TextSegment[] {
  const lines = text.split('\n')
  const segments: TextSegment[] = []
  let title = ''
  let buffer: string[] = []

  const flush = (): void => {
    if (buffer.length === 0) return
    const body = buffer.join('\n')
    if (body.trim().length === 0) {
      buffer = []
      return
    }
    const label =
      title.length > 0 ? classifyHeading(body, title, defaultLabel) : classifyPreamble(body, defaultLabel)
    segments.push({ label, title: title || '(前言)', text: body, tokens: estimateTokens(body) })
    buffer = []
  }

  for (const line of lines) {
    const heading = /^##\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading !== null && !line.startsWith('###')) {
      flush()
      title = heading[1]
      buffer.push(line)
      continue
    }
    buffer.push(line)
  }
  flush()
  return segments
}

export function toSegments(segments: TextSegment[]): Segment[] {
  return segments.map((segment) => ({ label: segment.label, tokens: segment.tokens }))
}

export function mergeByLabel(segments: Array<{ label: SourceLabel; tokens: number }>): Segment[] {
  const merged = new Map<SourceLabel, number>()
  for (const segment of segments) {
    merged.set(segment.label, (merged.get(segment.label) ?? 0) + segment.tokens)
  }
  return [...merged.entries()].map(([label, tokens]) => ({ label, tokens }))
}
