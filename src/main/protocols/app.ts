import { readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { protocol } from 'electron'
import { isPathInside, resolveInsideRoot } from '../data/util'
import { mimeTypes } from './mime'

/** 渲染层页面使用的 CSP 基础指令，禁止对象、框架与表单越权加载。 */
const CSP_DIRECTIVES =
    "default-src 'self'; img-src 'self' data: blob: pxasset: pxcache: pxfile:; media-src 'self' blob: pxasset: pxfile:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-src 'none'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"

/** 完整 CSP：脚本只允许同源（外部模块运行时已随 D8 移除，无需内联 import map 白名单）。 */
const APP_CSP = `script-src 'self'; ${CSP_DIRECTIVES}`

/**
 * 已读取的不可变静态资源缓存（带容量上限）。
 *
 * `assets/` 下文件名带内容哈希，不会原地变化；缓存 Buffer 避免每次字体/脚本请求都重复读盘并分配内存。
 * 缓存按字节数封顶，超出后按插入顺序淘汰最早放入的条目（FIFO）。
 */
const immutableAssetCache = new Map<string, Buffer>()
const maxImmutableAssetCacheBytes = 64 * 1024 * 1024
const maxSingleCachedAssetBytes = 16 * 1024 * 1024
let immutableAssetCacheBytes = 0
/** 静态资源词法路径 → 已校验 realpath；资源集合启动后不变，避免每请求重复 realpath。 */
const staticRealPathCache = new Map<string, string>()

/**
 * 读取静态资源；不可变资源走进程内缓存。
 *
 * @param realPath 已校验的真实文件路径
 * @param cacheable 是否可缓存
 * @returns 文件字节
 */
async function readStaticAsset(realPath: string, cacheable: boolean): Promise<Buffer> {
    if (cacheable) {
        const cached = immutableAssetCache.get(realPath)
        if (cached !== undefined) {
            return cached
        }
    }
    const body = await readFile(realPath)
    if (cacheable && body.length <= maxSingleCachedAssetBytes) {
        while (
            immutableAssetCacheBytes + body.length > maxImmutableAssetCacheBytes &&
            immutableAssetCache.size > 0
        ) {
            const oldest = immutableAssetCache.entries().next().value
            if (oldest === undefined) {
                break
            }
            immutableAssetCache.delete(oldest[0])
            immutableAssetCacheBytes -= oldest[1].length
        }
        if (immutableAssetCacheBytes + body.length > maxImmutableAssetCacheBytes) {
            return body
        }
        immutableAssetCache.set(realPath, body)
        immutableAssetCacheBytes += body.length
    }
    return body
}

/**
 * 注册 app:// 静态资源协议。
 *
 * 渲染产物从渲染目录读取；路径经目录内解析与真实路径校验，防止符号链接越界。
 *
 * @param rendererRoot 渲染层产物根目录
 * @returns 无
 */
export function registerAppProtocol(rendererRoot: string): void {
    // 根目录先归一化：末尾分隔符或相对路径会让后续词法比较误判。
    const root = resolve(rendererRoot)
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
        const filePath = resolve(root, relativePath)

        if (!isPathInside(root, filePath, { allowEqual: true })) {
            return new Response('Forbidden', { status: 403 })
        }

        // 再解析一次真实路径：目录内的符号链接不能把读取引到目录之外。
        // 已校验路径缓存 realpath；静态资源集合不变，避免每请求重复系统调用。
        let realPath = staticRealPathCache.get(filePath) ?? null
        if (realPath === null) {
            realPath = await resolveInsideRoot(root, filePath)
            if (realPath !== null) {
                if (staticRealPathCache.size >= 2048) {
                    const oldest = staticRealPathCache.keys().next().value
                    if (oldest !== undefined) staticRealPathCache.delete(oldest)
                }
                staticRealPathCache.set(filePath, realPath)
            }
        }
        if (!realPath) {
            return new Response('Forbidden', { status: 403 })
        }

        try {
            const cacheable = relativePath.startsWith('assets/') && relativePath !== 'assets/'
            const body = await readStaticAsset(realPath, cacheable)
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
            const payload = body as unknown as ConstructorParameters<typeof Response>[0]
            return new Response(payload, { headers })
        } catch {
            return new Response('Not Found', { status: 404 })
        }
    })
}
