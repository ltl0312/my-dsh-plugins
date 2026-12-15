// packages/tlsettings/src/client/i18n.ts
//
// hub 自己的那份词表：只有导航名、空态与提示。各页签的标题由发布方自己给
// （`entry.label()`），所以这里不需要知道「记忆」「联网搜索」这些字。

export const SETTINGS_LOCALE_NS = 'tlsettings'

export type Lang = 'zh' | 'en'

export const DICTIONARIES: Record<Lang, Record<string, string>> = {
  zh: {
    nav: 'TL 工具箱',
    empty: '还没有插件交出设置页。',
    emptyHint: '安装 tlmemory / tlsearch / tlembed / tlcost / tlrp / tlnotify 之后，它们的设置会出现在这里。',
    tablistLabel: '插件设置分页',
  },
  en: {
    nav: 'TL Toolkit',
    empty: 'No plugin has published a settings page yet.',
    emptyHint: 'Install tlmemory / tlsearch / tlembed / tlcost / tlrp / tlnotify and their settings show up here.',
    tablistLabel: 'Plugin settings tabs',
  },
}

export function detectLang(): Lang {
  try {
    if (typeof document !== 'undefined') {
      const lang = document.documentElement?.getAttribute('lang') ?? ''
      if (lang.toLowerCase().startsWith('zh')) return 'zh'
      if (lang.toLowerCase().startsWith('en')) return 'en'
    }
    if (typeof navigator !== 'undefined' && navigator.language) {
      return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    }
  } catch {
    /* 取不到语言就用中文兜底，不抛 */
  }
  return 'zh'
}

export function translate(lang: Lang, key: string): string {
  return DICTIONARIES[lang]?.[key] ?? DICTIONARIES.zh[key] ?? key
}

export function createTranslator(lang: Lang): (key: string) => string {
  return (key: string) => translate(lang, key)
}
