import { readFileSync, writeFileSync } from 'node:fs'
const f='client.js'
let t=readFileSync(f,'utf8')
const E='\r\n'
const die=(m)=>{console.log('FAIL '+m);process.exit(1)}

// ── 1. 隐藏逻辑：结构性（同组兄弟），保 + 与右侧模型选择器
const hideStart=t.indexOf("        useEffect(() => {"+E+"          if (!state.enabled) return undefined"+E+"          const sel =")
const hideEndMark="        }, [state.enabled])"
const hideEnd=t.indexOf(hideEndMark,hideStart)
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
"                if (el === node || el.contains(node) || node.contains(el)) return",E,
"                if (el === group) return",E,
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

// ── 2. 渲染：去掉模型下拉，比例支持自定义，透明样式
const rStart=t.indexOf("        if (!state.enabled) return h('span', { ref: hostRef, className: 'tlcx-inline' })")
const rEndMark="        ])"+E+"      }"+E+E+"      // ── 结果卡片"
const rEnd=t.indexOf(rEndMark,rStart)
if(rStart<0||rEnd<0) die('RENDER')
const renderNew=[
"        if (!state.enabled) return h('span', { ref: hostRef, className: 'tlcx-inline' })",E,
"        const config = state.config",E,
"        const qualities = ((config && config.qualities) || DEFAULT_QUALITIES).filter((item) => !item.apiOnly || item.key === '8k')",E,
"        const presetKeys = config && config.ratios ? Object.keys(config.ratios) : DEFAULT_RATIOS.map((item) => item.key)",E,
"        const busy = state.submitting || (state.job && (state.job.state === 'queued' || state.job.state === 'running'))",E,
"        const modelLabel = (findModel(config, state.providerId, state.modelId) || {}).label || ''",E,
"        return h('span', { ref: hostRef, className: 'tlcx-inline' }, [",E,
"          h('select', {",E,
"            key: 'size',",E,
"            className: 'tlcx-mini',",E,
"            value: state.quality,",E,
"            'aria-label': '生成尺寸',",E,
"            title: modelLabel ? '尺寸档 · ' + modelLabel : '尺寸档',",E,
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
"            .map((key2) => h('option', { key: key2, value: key2 }, key2))",E,
"            .concat([h('option', { key: 'custom', value: CUSTOM_RATIO }, '自定义')])),",E,
"          state.ratio === CUSTOM_RATIO",E,
"            ? h('input', {",E,
"                key: 'custom',",E,
"                className: 'tlcx-mini-custom',",E,
"                value: state.customSize || '',",E,
"                placeholder: '宽x高',",E,
"                spellCheck: false,",E,
"                'aria-label': '自定义尺寸',",E,
"                onChange: (event) => actions.setField(key, 'customSize', event.target.value),",E,
"              })",E,
"            : null,",E,
"        ])",E,
"      }",E,
].join('')
t=t.slice(0,rStart)+renderNew+t.slice(rEnd+rEndMark.length-rEndMark.length+rEndMark.length-("        ])"+E+"      }"+E).length)

writeFileSync(f,t)
console.log('STEP_A_OK')
