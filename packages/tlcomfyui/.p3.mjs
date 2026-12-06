import { readFileSync, writeFileSync } from 'node:fs'
const f='client.js'
let t=readFileSync(f,'utf8')
const E='\r\n'
const die=(m)=>{console.log('FAIL '+m);process.exit(1)}

// 1) 卡片只留进度与成图
const oldReturn=[
"        return h(",E,
"          'div',",E,
"          { className: 'tlcx-card', 'data-tlcx': 'imagegen' },",E,
"          header,",E,
"          h('div', { className: 'tlcx-grid' }, ratioBlock, qualityBlock, modelBlock),",E,
"          promptBlock,",E,
"          negativeBlock,",E,
"          hints,",E,
"          actionRow,",E,
"          progressCard,",E,
"          errorCard,",E,
"          resultCard,",E,
"        )",E,
].join('')
if(!t.includes(oldReturn)) die('RETURN')
const newReturn=[
"        // 设置项都在输入框工具条那一行，这里只留进度与成图（不重复暴露提示词）",E,
"        const showCard = Boolean(running || state.error || active || noKey || state.configError)",E,
"        if (!showCard) return null",E,
"        return h(",E,
"          'div',",E,
"          { className: 'tlcx-card tlcx-card-slim', 'data-tlcx': 'imagegen' },",E,
"          h(",E,
"            'div',",E,
"            { className: 'tlcx-head', key: 'head' },",E,
"            h('span', { className: 'tlcx-title' }, ICONS.spark(14), h('span', null, '生图')),",E,
"            h('span', { className: 'tlcx-hint' }, running ? '正在出图…' : active ? active.width + '×' + active.height : state.error ? '上次没成功' : '待生成'),",E,
"            h('span', { className: 'tlcx-spacer' }),",E,
"            h('button', { type: 'button', className: 'tlcx-btn', onClick: () => actions.close(key), title: '关闭生图，恢复原来的输入框' }, ICONS.close(13), h('span', null, '关闭')),",E,
"          ),",E,
"          progressCard,",E,
"          errorCard,",E,
"          resultCard,",E,
"        )",E,
].join('')
t=t.replace(oldReturn,newReturn)

// 2) findProvider 兜底到有模型的 provider
const oldFind=[
"      function findProvider(config, providerId) {",E,
"        if (!config) return null",E,
"        return config.providers.find((p) => p.id === providerId) || null",E,
"      }",E,
].join('')
if(!t.includes(oldFind)) die('FIND')
const newFind=[
"      function findProvider(config, providerId) {",E,
"        if (!config) return null",E,
"        const list = config.providers || []",E,
"        const hit = list.find((p) => p.id === providerId)",E,
"        if (hit) return hit",E,
"        const withModels = list.filter((p) => p.models && p.models.length)",E,
"        return withModels.find((p) => p.available) || withModels[0] || list[0] || null",E,
"      }",E,
].join('')
t=t.replace(oldFind,newFind)

// 3) 宿主控件隐藏：常驻观察，React 重渲染也压得住
const start=t.indexOf("        useEffect(() => {"+E+"          const node = hostRef.current")
const endMark="        }, [state.enabled])"
const end=t.indexOf(endMark,start)
if(start<0||end<0) die('HIDE')
const hideNew=[
"        useEffect(() => {",E,
"          if (!state.enabled) return undefined",E,
"          const sel = 'button, [role=\"button\"], [class*=\"modes\"], [class*=\"standardControls\"], [class*=\"autoContinue\"], [class*=\"modesRow\"]'",E,
"          const labels = ['完全权限', '自动继续', '跟随默认', 'AI 控制电脑', '专家']",E,
"          const touches = new Set()",E,
"          const apply = () => {",E,
"            const node = hostRef.current",E,
"            if (!node) return",E,
"            const bar = node.closest('[class*=\"InputBar\"]') || node.parentElement",E,
"            if (!bar) return",E,
"            bar.querySelectorAll(sel).forEach((el) => {",E,
"              if (el === node || el.contains(node) || node.contains(el)) return",E,
"              const text = el.textContent || ''",E,
"              const hit = labels.some((label) => text.includes(label)) || /modes|standardControls|autoContinue/i.test(String(el.className))",E,
"              if (!hit) return",E,
"              if (el.dataset.tlcxHidden === undefined) el.dataset.tlcxHidden = el.style.display || ''",E,
"              el.style.display = 'none'",E,
"              touches.add(el)",E,
"            })",E,
"          }",E,
"          apply()",E,
"          const observer = new MutationObserver(() => apply())",E,
"          const watch = () => {",E,
"            const node = hostRef.current",E,
"            const bar = node && (node.closest('[class*=\"InputBar\"]') || node.parentElement)",E,
"            if (bar && !observer.__tlcxBound) {",E,
"              observer.observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })",E,
"              observer.__tlcxBound = true",E,
"            }",E,
"          }",E,
"          watch()",E,
"          const timer = setInterval(() => { apply(); watch() }, 500)",E,
"          return () => {",E,
"            clearInterval(timer)",E,
"            observer.disconnect()",E,
"            touches.forEach((el) => {",E,
"              if (el.dataset.tlcxHidden !== undefined) {",E,
"                el.style.display = el.dataset.tlcxHidden",E,
"                delete el.dataset.tlcxHidden",E,
"              }",E,
"            })",E,
"          }",E,
].join('')
t=t.slice(0,start)+hideNew+t.slice(end)

// 4) 样式：与宿主一致的小胶囊
const oldMini=".tlcx-mini{height:24px;max-width:158px;padding:0 6px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,\"Segoe UI\",sans-serif;cursor:pointer}"
if(!t.includes(oldMini)) die('MINI')
const newMini=[
".tlcx-mini{height:28px;max-width:156px;padding:0 10px;border-radius:999px;border:1px solid transparent;background:var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12));color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,\"Segoe UI\",sans-serif;cursor:pointer;appearance:none;-webkit-appearance:none;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 13px) 12px,calc(100% - 9px) 12px;background-size:4px 4px,4px 4px;background-repeat:no-repeat;padding-right:24px}",
".tlcx-mini:hover{background-color:var(--dsw-alias-bg-layer-3, rgba(127,127,127,.18));color:var(--dsw-alias-label-primary)}",
".tlcx-card-slim{gap:6px;padding:8px 10px}",
".tlcx-card-slim .tlcx-image{max-height:280px;object-fit:contain}",
].join(E)
t=t.replace(oldMini,newMini)

// 旧的按类名隐藏规则不再需要
const oldHideRule=".tlcx-card .tlcx-grid,.tlcx-card .tlcx-prompt,.tlcx-card .tlcx-negative,.tlcx-card .tlcx-actions,.tlcx-card .tlcx-hints{display:none!important}"+E
t=t.replace(oldHideRule,'')

writeFileSync(f,t)
console.log('PATCHED')
