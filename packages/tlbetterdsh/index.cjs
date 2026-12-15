'use strict'

/**
 * dsh-plugin-tlbetterdsh（CommonJS 入口）
 *
 * 本插件全部行为都在客户端：client.js 接管 sidebar.panellist 的渲染，
 * 自己画常驻导航 + tlbetterdsh 入口 + 右侧收纳浮层。
 * 宿主侧不需要任何服务、工具或路由，所以 apply 是空实现 —— 它只负责
 * 让 bundle 在 profile 里有一个合法的行，从而让 dsh.client 被加载。
 */

const name = 'dsh-plugin-tlbetterdsh'

/** 宿主侧无行为：导航收纳完全由 client.js 的 UI 层完成。 */
function apply() {}

module.exports = {
  name,
  inject: [],
  apply,
}
