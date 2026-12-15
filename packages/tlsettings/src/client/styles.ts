// packages/tlsettings/src/client/styles.ts
//
// hub 分页签的样式：注入一张以 `tlsx-` 类名为前缀的样式表。
//
// 选择器一律带 `tlsx-` 前缀，不向宿主其它区域泄漏；色值走 DSH 设计令牌并带中性回落
// 色，随 light / dark / skin 自动跟随。
//
// 注意：本常量是 JS 模板字面量，CSS 里**不得出现反引号或 `${**（会截断字面量）。

export const STYLE_ID = 'dsh-tlsettings-client-styles'

export const CLIENT_CSS = `
.tlsx-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  font-family: var(--dsw-font-family, inherit);
  color: var(--dsw-alias-label-primary, #1a1a1a);
  font-size: 13px;
}

/* 页签栏：横向药丸，吸顶，超出宽度横向滚动而不是换行挤成一坨 */
.tlsx-tabbar {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  gap: 6px;
  overflow-x: auto;
  padding: 2px 2px 8px;
  scrollbar-width: thin;
  background: var(--dsw-alias-bg-base, transparent);
}
.tlsx-tabbar::-webkit-scrollbar { height: 6px; }
.tlsx-tabbar::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-border-l2, rgba(127,127,127,.32));
  border-radius: 3px;
}

.tlsx-tab {
  flex: 0 0 auto;
  box-sizing: border-box;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.26));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #666);
  font: inherit;
  font-size: 12.5px;
  line-height: 1;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease, border-color .12s ease;
}
.tlsx-tab:hover {
  background: var(--dsw-alias-bg-hover, rgba(127,127,127,.10));
  color: var(--dsw-alias-label-primary, #1a1a1a);
}
.tlsx-tab:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #4c8dff);
  outline-offset: 1px;
}
.tlsx-tab[aria-selected="true"] {
  background: var(--dsw-alias-brand-primary, #4c8dff);
  border-color: var(--dsw-alias-brand-primary, #4c8dff);
  color: #fff;
  font-weight: 600;
}

.tlsx-panel { min-width: 0; }

/* 空态 */
.tlsx-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 28px 16px;
  border: 1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.28));
  border-radius: 12px;
  color: var(--dsw-alias-label-secondary, #666);
  text-align: center;
}
.tlsx-empty-hint { color: var(--dsw-alias-label-tertiary, #8a8a8a); font-size: 12px; line-height: 1.55; }
`

/** 幂等注入：样式表已在 DOM 里就复用，避免多次挂载叠出重复规则。 */
export function ensureClientStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CLIENT_CSS
  document.head.appendChild(style)
}

export function removeClientStyles(): void {
  if (typeof document === 'undefined') return
  document.getElementById(STYLE_ID)?.remove()
}
