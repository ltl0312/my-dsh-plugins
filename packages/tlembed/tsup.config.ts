import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  // 没有第三方运行时依赖：HTTP 服务只用 Node 内置的 node:http，推理走子进程里的
  // Python 侧车。调用方 dsh-prime-memory 通过 HTTP 访问本包，不存在模块级耦合，也不需要 external。
  external: [],
  // 保留 `node:` 前缀：去掉它会让 require('node:http') 之类的内置模块名变成裸名，
  // 在某些 Electron/CJS 加载路径里解析失败。node:child_process / node:http / node:fs / node:path 同理。
  removeNodeProtocol: false,
})
