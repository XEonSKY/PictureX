import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { protocol } from 'electron'
import { resolveInsideRoot } from '../util/path-guard'
import { mimeTypes } from './mime'

/** 渲染层页面使用的 CSP 基础指令，禁止对象、框架与表单越权加载。 */
const CSP_DIRECTIVES =
    "default-src 'self'; img-src 'self' data: blob: pxasset: pxcache: pxfile:; media-src 'self' blob: pxasset: pxfile:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-src 'none'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"

/** 完整 CSP：脚本只允许同源（外部模块运行时已随 D8 移除，无需内联 import map 白名单）。 */
const APP_CSP = `script-src 'self'; ${CSP_DIRECTIVES}`

/**
 * 注册 app:// 静态资源协议。
 *
 * 渲染产物从渲染目录读取；路径经目录内解析与真实路径校验，防止符号链接越界。
 *
 * @param rendererRoot 渲染层产物根目录
 * @returns 无
 */
export function registerAppProtocol(rendererRoot: string): void {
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
        if (relativePath === '') {
            return new Response('Not Found', { status: 404 })
        }
        const filePath = resolve(rendererRoot, relativePath)

        if (
            filePath !== rendererRoot &&
            !filePath.toLowerCase().startsWith(`${rendererRoot.toLowerCase()}${sep}`)
        ) {
            return new Response('Forbidden', { status: 403 })
        }

        // 再解析一次真实路径：目录内的符号链接不能把读取引到目录之外。
        const realPath = await resolveInsideRoot(rendererRoot, filePath)
        if (!realPath) {
            return new Response('Forbidden', { status: 403 })
        }

        try {
            const body = await readFile(realPath)
            // Vite 带 hash 的静态资源可永久缓存；入口 HTML 每次校验，避免更新后仍加载旧脚本。
            const cacheControl =
                relativePath === 'index.html'
                    ? 'no-cache'
                    : relativePath.startsWith('assets/')
                      ? 'public, max-age=31536000, immutable'
                      : 'public, max-age=300'
            const headers: Record<string, string> = {
                'Content-Type':
                    mimeTypes[extname(realPath).toLowerCase()] ?? 'application/octet-stream',
                'Cache-Control': cacheControl,
                'Content-Security-Policy': APP_CSP,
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
