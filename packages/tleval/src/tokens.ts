// packages/tleval/src/tokens.ts
//
// 「装完吃多少」的估算口径。
//
// 这不是分词器的精确复刻，而是一个**跨模型稳定的相对量**：同一口径比较不同插件，
// 结论（谁更贵、贵多少倍）是可靠的，绝对值只用来判断量级。
//
// 口径：CJK / 全角标点按 1 字符 ≈ 1 token；其余（ASCII、代码、JSON）按 4 字符 ≈ 1 token。
// 这与主流分词器对中文（1 字 ≈ 1~1.5 token）与英文（4 字符 ≈ 1 token）的实际比例接近，
// 且对「工具描述 + JSON Schema」这类混合文本不会系统性低估一个量级。

const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x2e80, 0x303f], // CJK 部首、标点
  [0x3040, 0x30ff], // 日文假名
  [0x3400, 0x4dbf], // 扩展 A
  [0x4e00, 0x9fff], // 基本汉字
  [0xac00, 0xd7af], // 韩文音节
  [0xf900, 0xfaff], // 兼容汉字
  [0xff00, 0xffef], // 全角字符
]

function isCjk(code: number): boolean {
  for (const [start, end] of CJK_RANGES) {
    if (code >= start && code <= end) return true
  }
  return false
}

/** 估算一段文本的 token 数（向上取整，空串为 0） */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (isCjk(char.codePointAt(0) ?? 0)) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

/** 估算一个可 JSON 序列化值的 token 数 */
export function estimateJsonTokens(value: unknown): number {
  if (value === undefined) return 0
  let text: string
  try {
    text = JSON.stringify(value) ?? ''
  } catch {
    text = String(value)
  }
  return estimateTokens(text)
}

/** 千分位，卡片渲染用（1,842ms 这种） */
export function formatNumber(value: number): string {
  return value.toLocaleString('en-US')
}
