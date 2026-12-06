import { readFileSync, writeFileSync } from 'node:fs'
const E='\r\n'
let t=readFileSync('client.js','utf8')
const die=(m)=>{console.log('FAIL '+m);process.exit(1)}
const lineAt=(prefix)=>{const s=t.indexOf(prefix);if(s<0)return null;const e=t.indexOf('\n',s);return [s,e<0?t.length:e]}

// ① 隐藏：按宿主 data-slot 精确命中，不动任何其它节点
const h0=t.indexOf("          if (!state.enabled) return undefined"+E+"          const hidden = new Set()")
const h1=t.indexOf("        }, [state.enabled]",h0)
if(h0<0||h1<0) die('HIDE')
const hideBody=[
"          if (!state.enabled) return undefined",E,
"          const SEL = '[data-slot=\"conversation.input.permission\"],[data-slot=\"conversation.input.plan\"],[data-slot=\"conversation.input.request\"]'",E,
"          const hidden = new Set()",E,
"          const scopeOf = (node) => {",E,
"            let el = node",E,
"            for (let i = 0; i < 8 && el; i += 1) {",E,
"              if (el.querySelector(SEL)) return el",E,
"              el = el.parentElement",E,
"            }",E,
"            return null",E,
"          }",E,
"          const apply = () => {",E,
"            const node = hostRef.current",E,
"            if (!node) return",E,
"            const scope = scopeOf(node)",E,
"            if (!scope) return",E,
"            scope.querySelectorAll(SEL).forEach((el) => {",E,
"              if (el === node || el.contains(node) || node.contains(el)) return",E,
"              hidden.add(el)",E,
"              if (el.style.display !== 'none') el.style.display = 'none'",E,
"            })",E,
"          }",E,
"          apply()",E,
"          const observer = new MutationObserver(() => apply())",E,
"          const self = hostRef.current",E,
"          const scope0 = self ? scopeOf(self) : null",E,
"          if (scope0) observer.observe(scope0, { childList: true, subtree: true })",E,
"          const timer = setInterval(apply, 400)",E,
"          return () => {",E,
"            clearInterval(timer)",E,
"            observer.disconnect()",E,
"            hidden.forEach((el) => { el.style.display = '' })",E,
"          }",E,
].join('')
t=t.slice(0,h0)+hideBody+t.slice(h1)

// ② ICONS.chevron
if(!t.includes('chevron(size')) {
  const iconAnchor="        download(size = 14) {"
  if(!t.includes(iconAnchor)) die('ICON')
  const added=[
"        chevron(size = 10) {",E,
"          return svg(size, [h('path', { key: 'a', d: 'M6 9l6 6 6-6' })])",E,
"        },",E,
  ].join('')
  t=t.replace(iconAnchor, added+iconAnchor)
}

// ③ 渲染：透明胶囊 + 原生 select
const r0=t.indexOf("        if (!state.enabled) return h('span', { ref: hostRef, className: 'tlcx-inline' })")
const endMark="      }"+E+E+"      // ── 结果卡片"
const r1=t.indexOf(endMark,r0)
if(r0<0||r1<0) die('RENDER')
const render=[
"        if (!state.enabled) return h('span', { ref: hostRef, className: 'tlcx-inline' })",E,
"        const config = state.config",E,
"        const qualities = ((config && config.qualities) || DEFAULT_QUALITIES).filter((item) => !item.apiOnly || item.key === '8k')",E,
"        const presetKeys = config && config.ratios ? Object.keys(config.ratios) : DEFAULT_RATIOS.map((item) => item.key)",E,
"        const nowModel = findModel(config, state.providerId, state.modelId)",E,
"        const pick = (id, label, value, options, field) =>",E,
"          h('span', { key: id, className: 'tlcx-pick', title: label }, [",E,
"            h('select', {",E,
"              key: 'sel',",E,
"              className: 'tlcx-bare',",E,
"              value: value,",E,
"              'aria-label': label,",E,
"              onChange: (event) => actions.setField(key, field, event.target.value),",E,
"            }, options.map((item) => h('option', { key: item.value, value: item.value }, item.label))),",E,
"            ICONS.chevron(10),",E,
"          ])",E,
"        return h('span', { ref: hostRef, className: 'tlcx-inline' }, [",E,
"          pick('size', nowModel ? '尺寸档 · ' + (nowModel.label || nowModel.id) : '尺寸档', state.quality, qualities.map((item) => ({ value: item.key, label: item.label || item.key })), 'quality'),",E,
"          pick('ratio', '画面比例', state.ratio, presetKeys.map((item) => ({ value: item, label: item })).concat([{ value: CUSTOM_RATIO, label: '自定义' }]), 'ratio'),",E,
"          state.ratio === CUSTOM_RATIO",E,
"            ? h('input', {",E,
"                key: 'custom',",E,
"                className: 'tlcx-bare tlcx-size-input',",E,
"                value: state.customSize || '',",E,
"                placeholder: '1024x1024',",E,
"                spellCheck: false,",E,
"                'aria-label': '自定义尺寸',",E,
"                onChange: (event) => actions.setField(key, 'customSize', event.target.value),",E,
"              })",E,
"            : null,",E,
"        ])",E,
"      }",E,
].join('')
t=t.slice(0,r0)+render+t.slice(r1+"      }".length)

// ④ CSS 换掉 .tlcx-mini / .tlcx-mini-custom
const a1=lineAt('.tlcx-mini{height:24px;')
if(!a1) die('CSS1')
const N=[
".tlcx-pick{position:relative;display:inline-flex;align-items:center}",
".tlcx-pick svg{position:absolute;right:1px;pointer-events:none;opacity:.5}",
".tlcx-bare{height:26px;padding:0 15px 0 4px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,\"Segoe UI\",sans-serif;cursor:pointer;appearance:none;-webkit-appearance:none;box-shadow:none}",
".tlcx-bare:hover{color:var(--dsw-alias-label-primary)}",
".tlcx-bare:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}",
].join(E)
t=t.slice(0,a1[0])+N+t.slice(a1[1])
const a2=lineAt('.tlcx-mini-custom{width:96px;')
if(a2) t=t.slice(0,a2[0])+".tlcx-size-input{width:82px;padding:0 6px;background:transparent;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);border-radius:0;color:var(--dsw-alias-label-primary)}"+t.slice(a2[1])

writeFileSync('client.js',t)
console.log('PATCHED')
