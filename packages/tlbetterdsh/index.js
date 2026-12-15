/**
 * dsh-plugin-tlbetterdsh（ESM 入口）
 *
 * 逻辑只有一份，放在 index.cjs；这里只做绑定，避免两个入口漂移。
 */

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const plugin = require('./index.cjs')

export const name = plugin.name
export const inject = plugin.inject
export const apply = plugin.apply
