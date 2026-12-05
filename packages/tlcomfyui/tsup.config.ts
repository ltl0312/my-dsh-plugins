import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  // 零运行时依赖：HTTP 用宿主 Node 原生的 fetch / AbortController，
  // PNG 尺寸解析手写 IHDR 读取；因此产物无需 external 任何三方模块
  // （cordis / schemastery 仅在编译期使用）。
})
