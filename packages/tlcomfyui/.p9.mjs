import { readFileSync, writeFileSync } from 'node:fs'
const E='\r\n'
let t=readFileSync('client.js','utf8')
const die=(m)=>{console.log('FAIL '+m);process.exit(1)}
const a=t.indexOf("          const apply = () => {")
const b=t.indexOf("          apply()",a)
if(a<0||b<0) die('APPLY')
const body=[
"          const LABELS = ['完全权限', '自动继续', 'AI 控制电脑', '专家团', '专家']",E,
"          const apply = () => {",E,
"            const node = hostRef.current",E,
"            if (!node) return",E,
"            const bar = node.closest('[class*=\"InputBar\"]') || scopeOf(node)",E,
"            if (!bar) return",E,
"            bar.querySelectorAll(SEL).forEach((el) => {",E,
"              if (el === node || el.contains(node) || node.contains(el)) return",E,
"              hidden.add(el)",E,
"              if (el.style.display !== 'none') el.style.display = 'none'",E,
"            })",E,
"            bar.querySelectorAll('button,[role=\"button\"],[class*=\"permission\"],[class*=\"mode\"],[class*=\"expert\"]').forEach((el) => {",E,
"              if (el === node || el.contains(node) || node.contains(el)) return",E,
"              if (el.getBoundingClientRect().height > 40) return",E,
"              const text = (el.textContent || '').replace(/\\s+/g, '')",E,
"              if (!text || LABELS.indexOf(text) < 0) return",E,
"              hidden.add(el)",E,
"              if (el.style.display !== 'none') el.style.display = 'none'",E,
"            })",E,
"          }",E,
].join('')
t=t.slice(0,a)+body+t.slice(b)
writeFileSync('client.js',t)
console.log('OK')
