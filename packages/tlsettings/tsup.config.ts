import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  // 零运行时依赖：服务端半边只是一个空壳（本插件的全部行为都在浏览器半边），
  // 因此产物无需 external 任何三方模块（cordis / schemastery 仅在编译期使用）。
})
