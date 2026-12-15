import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/cli.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  // 零运行时依赖：解压走 node:zlib，服务端走 node:http，因此产物不需要 external
  // 任何三方模块（cordis / schemastery 仅在编译期使用）。
})
