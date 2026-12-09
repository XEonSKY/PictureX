import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { protocol } from 'electron'
import { resolveInsideRoot } from '../lib/path-guard'
import { mimeTypes } from './mime'

/** 渲染层页面使用的 CSP，禁止对象、框架与表单越权加载。 */
const CSP =
    "default-src 'self'; img-src 'self' data: blob: pxasset: pxcache: pxfile:; media-src 'self' blob: pxasset: pxfile:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-src 'none'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"

/**
 * 注册 app:// 静态资源协议。
 *
 * 渲染产物从渲染目录读取；`/plugins/*` 映射到数据目录下已安装的插件文件，
 * 两者都追加真实路径校验防止符号链接越界。
 *
 * @param rendererRoot 渲染层产物根目录
 * @param resolvePluginsRoot 插件根目录解析函数
 * @returns 无
 */
export function registerAppProtocol(rendererRoot: string, resolvePluginsRoot: () => string): void {
    protocol.handle('app', async (request) => {
        const url = new URL(request.url)
        let relativePath: string
        try {
            relativePath =
                url.pathname === '/' || url.pathname === ''
                    ? 'index.html'
                    : decodeURIComponent(url.pathname).replace(/^\/+/, '')
        } catch {
            return new Response('Bad Request', { status: 400 })
        }
        const isPlugin = relativePath.startsWith('plugins/')
        const root = isPlugin ? resolvePluginsRoot() : rendererRoot
        const pluginRelative = isPlugin ? relativePath.slice('plugins/'.length) : relativePath
        if (pluginRelative === '') {
            return new Response('Not Found', { status: 404 })
        }
        const filePath = resolve(root, pluginRelative)

        if (
            filePath !== root &&
            !filePath.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`)
        ) {
            return new Response('Forbidden', { status: 403 })
        }

        // 再解析一次真实路径：目录内的符号链接不能把读取引到目录之外。
        const realPath = await resolveInsideRoot(root, filePath)
        if (!realPath) {
            return new Response('Forbidden', { status: 403 })
        }

        try {
            const body = await readFile(realPath)
            const headers: Record<string, string> = {
                'Content-Type':
                    mimeTypes[extname(realPath).toLowerCase()] ?? 'application/octet-stream',
                'Content-Security-Policy': CSP,
                'X-Content-Type-Options': 'nosniff',
                'Cross-Origin-Opener-Policy': 'same-origin',
                'Cross-Origin-Resource-Policy': 'same-origin',
            }
            return new Response(body, { headers })
        } catch {
            return new Response('Not Found', { status: 404 })
        }
    })
}
