import { readFileSync, writeFileSync } from 'node:fs'
const f='client.js'
let t=readFileSync(f,'utf8')
const E='\r\n'
const die=(m)=>{console.log('FAIL '+m);process.exit(1)}

// ① 隐藏：只按宿主 slot 名精确命中，绝不动其它节点
const hideStart=t.indexOf("        useEffect(() => {"+E+"          if (!state.enabled) return undefined"+E+"          const hidden = new Set()")
const hideEnd=t.indexOf("        }, [state.enabled])",hideStart)
if(hideStart<0||hideEnd<0) die('HIDE')
const hideNew=[
"        useEffect(() => {",E,
"          if (!state.enabled) return undefined",E,
"          const SEL = '[data-slot=\"conversation.input.permission\"], [data-slot=\"conversation.input.plan\"], [data-slot=\"conversation.input.request\"]'",E,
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
"              if (el.contains(node) || node.contains(el)) return",E,
"              hidden.add(el)",E,
"              if (el.style.display !== 'none') el.style.display = 'none'",E,
"            })",E,
"          }",E,
"          apply()",E,
"          const observer = new MutationObserver(() => apply())",E,
"          const self = hostRef.current",E,
"          const scope0 = self && scopeOf(self)",E,
"          if (scope0) observer.observe(scope0, { childList: true, subtree: true })",E,
"          const timer = setInterval(apply, 400)",E,
"          return () => {",E,
"            clearInterval(timer)",E,
"            observer.disconnect()",E,
"            hidden.forEach((el) => { el.style.display = '' })",E,
"          }",E,
].join('')
t=t.slice(0,hideStart)+hideNew+t.slice(hideEnd)

// ② 渲染：三个胶囊下拉（透明），比例含自定义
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
"        const pick = (id, title, value, options, field, extra) =>",E,
"          h('span', { key: id, className: 'tlcx-pick', title: title }, [",E,
"            h('select', {",E,
"              key: 'sel',",E,
"              className: 'tlcx-bare',",E,
"              value: value,",E,
"              'aria-label': title,",E,
"              onChange: (event) => actions.setField(key, field, event.target.value),",E,
"            }, options.map((item) => h('option', { key: item.value, value: item.value }, item.label))),",E,
"            ICONS.chevron(11),",E,
"            extra || null,",E,
"          ])",E,
"        return h('span', { ref: hostRef, className: 'tlcx-inline' }, [",E,
"          pick('size', '尺寸档' + (nowModel ? ' · ' + (nowModel.label || nowModel.id) : ''), state.quality, qualities.map((item) => ({ value: item.key, label: item.label || item.key })), 'quality'),",E,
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
t=t.slice(0,rStart)+renderNew+t.slice(rEnd+rMark.length)

// ③ CSS：透明胶囊
const cStart=t.indexOf(".tlcx-mini{height:28px;")
const cEnd=t.indexOf(".tlcx-card-slim{",cStart)
if(cStart<0||cEnd<0) die('CSS')
const cssNew=[
".tlcx-pick{position:relative;display:inline-flex;align-items:center}",E,
".tlcx-pick svg{position:absolute;right:0;pointer-events:none;opacity:.55}",E,
".tlcx-bare{height:28px;padding:0 16px 0 4px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,\"Segoe UI\",sans-serif;cursor:pointer;appearance:none;-webkit-appearance:none;box-shadow:none}",E,
".tlcx-bare:hover{color:var(--dsw-alias-label-primary)}",E,
".tlcx-bare:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}",E,
".tlcx-size-input{width:88px;padding:0 6px;border:1px solid var(--dsw-alias-border-l1);box-shadow:none}",E,
].join('')
t=t.slice(0,cStart)+cssNew+t.slice(cEnd)

// ④ 尺寸档 title 里的模型名，不需要额外 effect：已并入 pick 的 title

writeFileSync(f,t)
console.log('PATCHED')
