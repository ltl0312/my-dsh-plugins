// packages/tlembed/src/reindex-request.ts
//
// 「重建索引」按钮的命令通道。
//
// 背景：浏览器半边的设置面板只有 `remote.settings` 一条 RPC（dsh-api-gateway 的
// 命名空间是 typert 生成的服务绑定，第三方插件没有自己的 API 控制器），所以面板
// 无法直接调用宿主函数。可行的单向通道是**配置本身**：
//
//   面板写 `reindexRequestAt = Date.now()` → 宿主发现配置变更 → 重启本插件
//   → apply() 里看到「请求戳比上次执行过的大」→ 触发一次重建。
//
// 已执行到哪个时间戳必须跨进程记住，否则宿主每次启动都会重建一遍索引。存在
// %TEMP% 的一个小文件里：这是本插件自己的状态，不碰 tlmemory 的库，也不写回配置
// （写回配置会再次触发重启，形成自激循环）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 标记文件名固定：同一台机器上多个宿主实例共用一份「已执行」记录是可接受的。 */
export function markerPath(tmpDir: string = os.tmpdir()): string {
  return path.join(tmpDir, 'tlembed-reindex.marker')
}

/** 读上次执行过的请求戳；文件缺失/内容损坏一律当 0。 */
export function readExecutedMarker(file: string): number {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim()
    const value = Number.parseInt(raw, 10)
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

/** 记下已执行的请求戳。写失败只影响「下次重启会不会重复重建」，不影响本次结果。 */
export function writeExecutedMarker(file: string, at: number): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, String(Math.trunc(at)), 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 是否需要执行重建。
 *
 * `requested` 为配置里的请求戳（0/undefined = 面板从没按过）。
 * 严格大于才算：同一毫秒内重复点击不会排队出两次重建。
 */
export function shouldRunReindex(requested: number | undefined, executed: number): boolean {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return false
  return requested > 0 && requested > executed
}

/** requestReindex 的成功回执前缀（tlmemory 侧写的），用来判定「真的重建了」。 */
export const REINDEX_SUCCESS_PREFIX = '向量索引已重建'
