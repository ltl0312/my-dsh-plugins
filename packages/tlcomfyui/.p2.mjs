import { readFileSync, writeFileSync } from 'node:fs'
const f = 'client.js'
let t = readFileSync(f, 'utf8')
const E = '\r\n'
const die = (m) => { console.log('FAIL ' + m); process.exit(1) }

// 1) 工具条行的尺寸/比例/模型 + 回车触发
const anchorA = '      // ── 结果卡片 + 设置面板（conversation.input.dock）'
if (!t.includes(anchorA)) die('A')
const comp = [
'      // ── 工具条里的尺寸 / 比例 / 模型（和「生图」按钮同一行）──────────────────',
'      function ImageGenControls(props) {',
'        const key = props && props.sessionId ? String(props.sessionId) : \'anon\'',
'        const state = useSession(key)',
'        const hostRef = useRef(null)',
'',
'        useEffect(() => {',
'          const node = hostRef.current',
'          const on = Boolean(state.enabled)',
'          if (!node) return undefined',
'          const bar = node.closest(\'[class*="InputBar"]\') || node.parentElement',
'          if (!bar) return undefined',
'          const labels = [\'完全权限\', \'自动继续\', \'跟随默认\', \'AI 控制电脑\', \'专家\']',
'          const targets = bar.querySelectorAll(\'button, [role="button"], [class*="modes"], [class*="standardControls"]\')',
'          targets.forEach((el) => {',
'            if (el.contains(node) || node.contains(el)) return',
'            const text = el.textContent || \'\'',
'            const hit = labels.some((label) => text.includes(label)) || /modes|standardControls/.test(String(el.className))',
'            if (!hit) return',
'            if (on) {',
'              if (el.dataset.tlcxHidden === undefined) {',
'                el.dataset.tlcxHidden = el.style.display || \'\'',
'                el.style.display = \'none\'',
'              }',
'            } else if (el.dataset.tlcxHidden !== undefined) {',
'              el.style.display = el.dataset.tlcxHidden',
'              delete el.dataset.tlcxHidden',
'            }',
'          })',
'          return () => {',
'            targets.forEach((el) => {',
'              if (el.dataset.tlcxHidden !== undefined) {',
'                el.style.display = el.dataset.tlcxHidden',
'                delete el.dataset.tlcxHidden',
'              }',
'            })',
'          }',
'        }, [state.enabled])',
'',
'        useEffect(() => {',
'          if (!state.enabled) return undefined',
'          const onKey = (event) => {',
'            if (event.key !== \'Enter\' || event.shiftKey || event.isComposing) return',
'            const target = event.target',
'            if (!target || typeof target.closest !== \'function\') return',
'            if (!target.closest(\'[class*="InputBar"]\')) return',
'            event.preventDefault()',
'            event.stopPropagation()',
'            actions.fire(key)',
'          }',
'          window.addEventListener(\'keydown\', onKey, true)',
'          return () => window.removeEventListener(\'keydown\', onKey, true)',
'        }, [state.enabled, key])',
'',
'        if (!state.enabled) return h(\'span\', { ref: hostRef, className: \'tlcx-inline\' })',
'        const config = state.config',
'        const qualities = (config && config.qualities) || DEFAULT_QUALITIES',
'        const ratios = (config && config.ratios) ? Object.keys(config.ratios).map((k) => ({ key: k, label: k })) : DEFAULT_RATIOS',
'        const provider = findProvider(config, state.providerId)',
'        const models = (provider && provider.models) || []',
'        const busy = state.submitting || (state.job && (state.job.state === \'queued\' || state.job.state === \'running\'))',
'        return h(\'span\', { ref: hostRef, className: \'tlcx-inline\' }, [',
'          h(\'select\', {',
'            key: \'size\',',
'            className: \'tlcx-mini\',',
'            value: state.quality,',
'            \'aria-label\': \'生成尺寸\',',
'            title: \'生成尺寸（清晰度档）\',',
'            onChange: (event) => actions.setField(key, \'quality\', event.target.value),',
'          }, qualities.map((item) => h(\'option\', { key: item.key, value: item.key }, item.label || item.key))),',
'          h(\'select\', {',
'            key: \'ratio\',',
'            className: \'tlcx-mini\',',
'            value: state.ratio,',
'            \'aria-label\': \'画面比例\',',
'            title: \'画面比例\',',
'            onChange: (event) => actions.setField(key, \'ratio\', event.target.value),',
'          }, ratios.map((item) => h(\'option\', { key: item.key, value: item.key }, item.label || item.key))),',
'          h(\'select\', {',
'            key: \'model\',',
'            className: \'tlcx-mini\',',
'            value: state.modelId,',
'            \'aria-label\': \'生图模型\',',
'            title: \'生图模型\',',
'            disabled: busy || models.length === 0,',
'            onChange: (event) => actions.setField(key, \'modelId\', event.target.value),',
'          }, models.length === 0',
'            ? [h(\'option\', { key: \'_none\', value: \'\' }, \'无可用模型\')]',
'            : models.map((item) => h(\'option\', { key: item.id, value: item.id }, item.label || item.id))),',
'        ])',
'      }',
'',
anchorA,
].join(E)
t = t.replace(anchorA, comp)

// 2) fire：回车即出图，正反向提示词不外露
const anchorC = '        optimize(key) {' + E + '          optimizePrompt(key)' + E + '        },'
if (!t.includes(anchorC)) die('C')
const fire = anchorC + E + [
'        async fire(key) {',
'          const before = store.ensure(key)',
'          if (before.submitting) return',
'          if (before.job && (before.job.state === \'queued\' || before.job.state === \'running\')) return',
'          const draft = draftOf(key)',
'          const text = asTrimmed(before.positive || (draft && draft.text))',
'          if (!text) return',
'          store.patch(key, { positive: text, error: \'\' })',
'          await optimizePrompt(key)',
'          const after = store.ensure(key)',
'          await submitPaint(key, { prompt: asTrimmed(after.positive) || text })',
'        },',
].join(E)
t = t.replace(anchorC, fire)

// 3) 注册：改挂到工具栏行左侧（input.left），卡片仍在 input.dock
const regStart = t.indexOf('      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== \'function\') return')
if (regStart < 0) die('REG')
const regEndMarker = '          ImageGenDock,' + E + '        ),' + E + '      )'
const regEnd = t.indexOf(regEndMarker, regStart)
if (regEnd < 0) die('REGEND')
const regEndPos = regEnd + regEndMarker.length
const regNew = [
'      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== \'function\') return',
'      // 工具条行（和「完全权限 / 自动继续 / 模型选择器」同一行）',
'      ctx.slots.inject(\'conversation.input.left\', () =>',
'        ctx.slots.register(',
'          {',
'            name: \'conversation.input.left\',',
'            id: \'tlcomfyui-imagegen\',',
'            order: 40,',
'            inject: (sessionId) => ({ sessionId }),',
'          },',
'          ImageGenPill,',
'        ),',
'      )',
'      ctx.slots.inject(\'conversation.input.left\', () =>',
'        ctx.slots.register(',
'          {',
'            name: \'conversation.input.left\',',
'            id: \'tlcomfyui-imagegen-controls\',',
'            order: 41,',
'            inject: (sessionId) => ({ sessionId }),',
'          },',
'          ImageGenControls,',
'        ),',
'      )',
'      // 结果只留进度与成图',
'      ctx.slots.inject(\'conversation.input.dock\', () =>',
'        ctx.slots.register(',
'          {',
'            name: \'conversation.input.dock\',',
'            id: \'tlcomfyui-imagegen-card\',',
'            order: 120,',
'            inject: (sessionId) => ({ sessionId }),',
'          },',
'          ImageGenDock,',
'        ),',
'      )',
].join(E)
t = t.slice(0, regStart) + regNew + t.slice(regEndPos)

// 4) CSS
const cssAnchor = '.tlcx-pill{display:inline-flex'
const cssIdx = t.indexOf(cssAnchor)
if (cssIdx < 0) die('CSS')
const cssAdd = [
'.tlcx-inline{display:inline-flex;align-items:center;gap:6px}',
'.tlcx-inline:empty{display:none}',
'.tlcx-mini{height:24px;max-width:158px;padding:0 6px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer}',
'.tlcx-mini:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}',
'/* 开关打开后：正反向提示词与设置面板全部收起，只留进度与成图 */',
'.tlcx-card .tlcx-grid,.tlcx-card .tlcx-prompt,.tlcx-card .tlcx-negative,.tlcx-card .tlcx-actions,.tlcx-card .tlcx-hints{display:none!important}',
'',
].join(E)
t = t.slice(0, cssIdx) + cssAdd + t.slice(cssIdx)

writeFileSync(f, t)
console.log('PATCHED')
