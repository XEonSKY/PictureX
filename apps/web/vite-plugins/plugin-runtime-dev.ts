import type { Plugin, ViteDevServer } from 'vite'

/** import map 里的固定目标路径（只存在于构建产物中）。 */
export const RUNTIME_ENTRY_URL = '/assets/plugin-sdk-entry.js'
/** 开发模式下的等价源码入口。 */
export const RUNTIME_SOURCE_URL = '/plugin-runtime.ts'

/**
 * 把固定目标地址重写为源码入口。
 *
 * 只替换路径部分，查询串原样保留（Vite 用它做热更新版本号）。
 *
 * @param url 请求地址
 * @returns 重写后的地址；不是目标地址时原样返回
 */
export function rewriteRuntimeEntryUrl(url: string): string {
    if (url !== RUNTIME_ENTRY_URL && !url.startsWith(`${RUNTIME_ENTRY_URL}?`)) {
        return url
    }
    return url.replace(RUNTIME_ENTRY_URL, RUNTIME_SOURCE_URL)
}

/**
 * 开发模式下把 import map 的固定目标转发到源码入口。
 *
 * `index.html` 的 import map 指向构建产物 `/assets/plugin-sdk-entry.js`，
 * 该文件只在打包时生成。开发模式由这里把请求重写成 `/plugin-runtime.ts`，
 * 让外部插件在 dev 下也能解析裸模块名，而不必两套 import map。
 *
 * @returns Vite 插件
 */
export function pluginRuntimeDevEntry(): Plugin {
    return {
        name: 'picturex-plugin-runtime-dev',
        apply: 'serve',
        configureServer(server: ViteDevServer) {
            server.middlewares.use((request, _response, next) => {
                request.url = rewriteRuntimeEntryUrl(request.url ?? '')
                next()
            })
        },
    }
}
