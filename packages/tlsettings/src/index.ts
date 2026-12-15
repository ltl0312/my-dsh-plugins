// packages/tlsettings/src/index.ts
//
// 服务端半边：**故意什么也不做**。
//
// 合流的内容全在浏览器：页面、页签栏、注册表都在 `src/client/*`。宿主侧只需要一个
// 能被 cordis 装上的空壳条目（`cordis.patch.yml` 里的 insert 需要它），否则
// `dsh.profile.bundles` 里列了这个包也没有任何一行落在 composite 里。
//
// 这里刻意不注册工具、不读配置、不开服务：任何一条都会让这个包在宿主侧产生
// 它并不需要的副作用与启动成本。

export const name = 'tlsettings'

/** 无服务依赖：空 apply 不该被任何其它插件阻塞。 */
export const inject: string[] = []

export function apply(): void {
  // 有意留空（见文件头）。
}
