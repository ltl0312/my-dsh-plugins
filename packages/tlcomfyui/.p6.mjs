import { readFileSync, writeFileSync } from 'node:fs'
const f='client.js'
let t=readFileSync(f,'utf8')
const E='\r\n'
const anchor="        useEffect(() => {"+E+"          if (!state.enabled) return undefined"+E+"          const onKey = (event) => {"
if(!t.includes(anchor)){console.log('FAIL ANCHOR');process.exit(1)}
const add=[
"        // 模型：不再单独给下拉，用 provider 默认模型（原生选择器选生图模型时也认）",E,
"        useEffect(() => {",E,
"          if (!state.enabled || !state.config) return undefined",E,
"          const provider = findProvider(state.config, state.providerId)",E,
"          const models = (provider && provider.models) || []",E,
"          if (models.length === 0) return undefined",E,
"          const current = state.modelId",E,
"          if (current && models.some((item) => item.id === current)) return undefined",E,
"          const next = (provider && provider.defaultModel) || (models[0] && models[0].id) || ''",E,
"          if (next && next !== current) actions.setField(key, 'modelId', next)",E,
"          return undefined",E,
"        }, [state.enabled, state.config, state.providerId, state.modelId, key])",E,
E,
].join('')
t=t.replace(anchor, add+anchor)
writeFileSync(f,t);console.log('OK')
