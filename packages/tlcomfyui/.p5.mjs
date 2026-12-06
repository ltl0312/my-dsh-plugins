import { readFileSync, writeFileSync } from 'node:fs'
const f='client.js'
let t=readFileSync(f,'utf8')
const E='\r\n'
const die=(m)=>{console.log('FAIL '+m);process.exit(1)}

// 1) 隐藏：结构性
const hideStart=t.indexOf("        useEffect(() => {"+E+"          if (!state.enabled) return undefined"+E+"          const sel =")
const hideEnd=t.indexOf("        }, [state.enabled])",hideStart)
if(hideStart<0||hideEnd<0) die('HIDE')
const hideNew=[
"        useEffect(() => {",E,
"          if (!state.enabled) return undefined",E,
"          const hidden = new Set()",E,
"          const apply = () => {",E,
"            const node = hostRef.current",E,
"            if (!node) return",E,
"            const group = node.parentElement",E,
"            if (group) {",E,
"              Array.from(group.children).forEach((el) => {",E,
"                if (el === node || node.contains(el)) return",E,
"                const text = (el.textContent || '').trim()",E,
"                if (!text || text === '+') return",E,
"                hidden.add(el)",E,
"                if (el.style.display !== 'none') el.style.display = 'none'",E,
"              })",E,
"            }",E,
"            const bar = node.closest('[class*=\"InputBar\"]')",E,
"            if (bar) {",E,
"              bar.querySelectorAll('[class*=\"modes\"], [class*=\"autoContinue\"], [class*=\"permission\"], [class*=\"planToggle\"]').forEach((el) => {",E,
"                if (el === node || el.contains(node) || node.contains(el) || el === group) return",E,
"                hidden.add(el)",E,
"                if (el.style.display !== 'none') el.style.display = 'none'",E,
"              })",E,
"            }",E,
"          }",E,
"          apply()",E,
"          const observer = new MutationObserver(() => apply())",E,
"          const self = hostRef.current",E,
"          const group = self && self.parentElement",E,
"          if (group) observer.observe(group, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })",E,
"          const timer = setInterval(apply, 500)",E,
"          return () => {",E,
"            clearInterval(timer)",E,
"            observer.disconnect()",E,
"            hidden.forEach((el) => { el.style.display = '' })",E,
"          }",E,
].join('')
t=t.slice(0,hideStart)+hideNew+t.slice(hideEnd)

// 2) 渲染块替换（到 `        ])` + `      }` 结束）
const rStart=t.indexOf("        if (!state.enabled) return h('span', { ref: hostRef, className: 'tlcx-inline' })")
const rMark="        ])"+E+"      }"+E
const rEnd=t.indexOf(rMark,rStart)
if(rStart<0||rEnd<0) die('RENDER')
const renderNew=[
"        if (!state.enabled) return h('span', { ref: hostRef, className: 'tlcx-inline' })",E,
"        const config = state.config",E,
"        const qualities = ((config && config.qualities) || DEFAULT_QUALITIES).filter((item) => !item.apiOnly || item.key === '8k')",E,
"        const presetKeys = config && config.ratios ? Object.keys(config.ratios) : DEFAULT_RATIOS.map((item) => item.key)",E,
"        const nowModel = findModel(config, state.providerId, state.modelId)",E,
"        return h('span', { ref: hostRef, className: 'tlcx-inline' }, [",E,
"          h('select', {",E,
"            key: 'size',",E,
"            className: 'tlcx-mini',",E,
"            value: state.quality,",E,
"            'aria-label': '生成尺寸',",E,
"            title: nowModel ? '尺寸档 · ' + (nowModel.label || nowModel.id) : '尺寸档',",E,
"            onChange: (event) => actions.setField(key, 'quality', event.target.value),",E,
"          }, qualities.map((item) => h('option', { key: item.key, value: item.key }, item.label || item.key))),",E,
"          h('select', {",E,
"            key: 'ratio',",E,
"            className: 'tlcx-mini',",E,
"            value: state.ratio,",E,
"            'aria-label': '画面比例',",E,
"            title: '画面比例',",E,
"            onChange: (event) => actions.setField(key, 'ratio', event.target.value),",E,
"          }, presetKeys",E,
"            .map((item) => h('option', { key: item, value: item }, item))",E,
"            .concat([h('option', { key: 'custom', value: CUSTOM_RATIO }, '自定义')])),",E,
"          state.ratio === CUSTOM_RATIO",E,
"            ? h('input', {",E,
"                key: 'custom',",E,
"                className: 'tlcx-mini-custom',",E,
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
t=t.slice(0,rStart)+renderNew+t.slice(rEnd+rMark.length)

// 3) CSS：透明底
const miniStart=t.indexOf(".tlcx-mini{height:28px;")
if(miniStart<0) die('MINI')
const miniEnd=t.indexOf(".tlcx-card-slim{",miniStart)
if(miniEnd<0) die('MINIEND')
const miniNew=[
".tlcx-mini{height:24px;padding:0 14px 0 0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,\"Segoe UI\",sans-serif;cursor:pointer;appearance:none;-webkit-appearance:none;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 8px) 10px,calc(100% - 4px) 10px;background-size:4px 4px,4px 4px;background-repeat:no-repeat}",E,
".tlcx-mini:hover{color:var(--dsw-alias-label-primary)}",E,
".tlcx-mini:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}",E,
".tlcx-mini-custom{width:96px;height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font:12px/1 system-ui,-apple-system,\"Segoe UI\",sans-serif}",E,
].join('')
t=t.slice(0,miniStart)+miniNew+t.slice(miniEnd)

writeFileSync(f,t)
console.log('PATCHED')
