// packages/tlcost/src/tokens.ts
//
// 磁盘上没有 per-request token，只有字节与字符。这里给一个够用的估算：
// CJK/全角字符按 1 字 ≈ 1 token，其余按 4 字符 ≈ 1 token（英文与代码的经验值）。
// 误差由账本的一元系数统一吸收（见 report.ts），所以不必追求逐字符精确。

const CJK =
  /[\u1100-\u11FF\u2E80-\u9FFF\uA960-\uA97F\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/
const WIDE = /[\u{1F000}-\u{1FAFF}]/u

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let wide = 0
  for (const char of text) {
    if (CJK.test(char) || WIDE.test(char)) wide += 1
  }
  const narrow = text.length - wide
  return wide + Math.ceil(narrow / 4)
}

export function estimateJsonTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value) ?? '')
}

export function formatPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(Math.round(tokens))
}
