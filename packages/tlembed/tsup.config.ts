import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  // 唯一的运行时外部依赖是 tlmemory 本身：向量提供方的注册槽位（Symbol.for 挂在
  // globalThis）属于**它**，我们只在 apply 时动态 import 它并调用 registerProvider。
  // 把它打进产物会复制一份 tlmemory，宿主里就会出现两套工具与两套召回。
  external: ['dsh-plugin-tlmemory'],
  // 保留 `node:` 前缀：tlmemory 踩过这个坑（tsup 把 node:sqlite 改写成裸 sqlite，
  // 宿主加载时 ERR_MODULE_NOT_FOUND）。本包的 child_process / http / fs / path 同理。
  removeNodeProtocol: false,
})
