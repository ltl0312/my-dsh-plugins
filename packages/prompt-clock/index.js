/**
 * dsh-plugin-prompt-clock
 *
 * 1) 向 system-prompt 注册 {{now}} 与 {{cwd}} 两个模板变量（每次组装重算）。
 * 2) 0.2.0 新增：把一份 markdown 人设文件注册成**独立命名的全局 section**。
 *
 * 为什么需要人设文件这条路：0.2.1-rc.5 的每个 agent preset（standard / ptc /
 * cordis / minimal）都挂了自己的 @deepseek-ai/dsh-persona 行，而该行是
 * scope-only 的 —— 它按**同名**遮蔽 deployment:persona-prefix / -suffix。
 * 结果是 system-prompt 插件配置里的 personaPrefix / personaSuffix 在真实会话里
 * 永远进不了模型。用一个不同名字的 section（默认 deployment:firefly-persona）
 * 就绕开了这层同名遮蔽，且不需要改动 preset 的整份 config 快照。
 */
import { readFileSync, statSync } from 'node:fs'

export const name = 'prompt-clock'

export const inject = ['systemPrompt']

const DEFAULT_SECTION = 'deployment:firefly-persona'

/**
 * system-prompt 的 interpolate() 对**未注册**的 {{name}} 是抛错（整轮 turn 直接失败），
 * 而人设文件是从角色卡搬来的，天然含 {{user}} 这类占位符。所以注册前先把
 * 不认识的占位符替换成可读文本，只保留 DSH 认识的变量。
 */
const KNOWN_VARIABLES = new Set(['now', 'cwd', 'provider', 'model'])
const VARIABLE_ALIASES = { user: '你', char: '我', bot: '我', assistant: '我' }

function neutralizeVariables(text) {
  const replaced = []
  const out = text.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (whole, key) => {
    if (KNOWN_VARIABLES.has(key)) return whole
    replaced.push(key)
    return Object.prototype.hasOwnProperty.call(VARIABLE_ALIASES, key) ? VARIABLE_ALIASES[key] : key
  })
  return { text: out, replaced }
}

function stamp(timeZone) {
  try {
    const now = new Date()
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now)
    const time = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(now)
    const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone, weekday: 'long' }).format(now)
    return `${date} ${weekday} ${time}（${timeZone}）`
  } catch (error) {
    return `${new Date().toISOString()}（降级：时区 ${timeZone} 不可用）`
  }
}

function readPersona(file) {
  try {
    const info = statSync(file)
    if (!info.isFile()) return { ok: false, reason: '不是普通文件' }
    const text = readFileSync(file, 'utf8')
    if (!text.trim()) return { ok: false, reason: '文件为空' }
    return { ok: true, text, bytes: info.size }
  } catch (error) {
    return { ok: false, reason: String((error && error.message) || error) }
  }
}

export function apply(ctx, config = {}) {
  const timeZone = typeof config.timeZone === 'string' && config.timeZone.trim()
    ? config.timeZone.trim()
    : 'Asia/Shanghai'

  ctx.effect(() => ctx.systemPrompt.variable('now', () => stamp(timeZone)), 'prompt-clock.now()')
  ctx.effect(() => ctx.systemPrompt.variable('cwd', () => process.cwd()), 'prompt-clock.cwd()')

  const personaFile = typeof config.personaFile === 'string' ? config.personaFile.trim() : ''
  if (personaFile) {
    const sectionName = typeof config.personaSection === 'string' && config.personaSection.trim()
      ? config.personaSection.trim()
      : DEFAULT_SECTION
    const loaded = readPersona(personaFile)
    if (!loaded.ok) {
      console.warn(`[prompt-clock] 人设文件读取失败，跳过 section 注册：${personaFile}（${loaded.reason}）`)
    } else {
      const safe = neutralizeVariables(loaded.text)
      ctx.effect(
        () => ctx.systemPrompt.section({
          name: sectionName,
          order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
          text: safe.text,
        }),
        'prompt-clock.persona()',
      )
      console.log(
        `[prompt-clock] persona section "${sectionName}" registered from ${personaFile} (${safe.text.length} chars / ${loaded.bytes} B)`,
      )
      if (safe.replaced.length > 0) {
        const counts = safe.replaced.reduce((acc, key) => {
          acc[key] = (acc[key] || 0) + 1
          return acc
        }, {})
        console.warn(
          `[prompt-clock] 已中和 ${safe.replaced.length} 处未注册的 prompt 变量（否则整轮会因 unknown prompt variable 失败）：${JSON.stringify(counts)}`,
        )
      }
    }
  }

  console.log(
    `[prompt-clock] registered prompt variables {{now}} (${timeZone}) and {{cwd}}; sample: ${stamp(timeZone)}`,
  )
}
