// packages/tlembed/src/client/entry.ts
//
// 客户端 bundle 的唯一入口（scripts/build-client.mjs 只打这一个文件）。
// 只做 re-export：宿主按名字取 apply / inject，多写别的成员只会增大产物。
export { apply, inject } from './index.js'
