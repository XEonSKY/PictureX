/**
 * 安装外部插件的 import map。
 *
 * 必须在任何外部插件模块加载之前执行：插件通过 `@picturex/plugin-sdk`
 * 复用宿主 Vue 与 `Px*` 组件，不能各自打包第二份运行时。
 *
 * @returns 无
 */
export function installPluginImportMap(): void {
    const url =
        location.protocol === 'app:'
            ? new URL('./plugin-runtime.js', location.href).href
            : import.meta.env.DEV
              ? '/plugin-runtime.ts'
              : new URL('./plugin-runtime.js', location.href).href
    const map = document.createElement('script')
    map.type = 'importmap'
    map.textContent = JSON.stringify({
        imports: {
            '@picturex/plugin-sdk': url,
            '@xeonsky/app-ui': url,
            // 旧外部插件仍可能引用旧包名，保留为兼容别名。
            '@picturex/ui': url,
            vue: url,
        },
    })
    document.head.append(map)
}
