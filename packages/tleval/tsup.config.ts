import { defineConfig } from 'tsup'

// 两个入口：
//   src/index.ts → 宿主侧插件（注册 tleval_run / tleval_report / tleval_list）
//   src/cli.ts   → 命令行（pnpm exec tleval <pkg> / pnpm --filter dsh-plugin-tleval eval <pkg>）
//
// 零运行时依赖：YAML 组合树用行解析，zstd 走 node:zlib，DNS 走 node:dns，
// 因此产物不需要 external 任何三方模块（cordis / schemastery 只在编译期使用）。
export default defineConfig({
  entry: ['src/index.ts', 'src/cli.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  banner: { js: '#!/usr/bin/env node' },
})
