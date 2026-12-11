import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { protocol } from 'electron'
import { resolveInsideRoot } from '../lib/path-guard'
import { mimeTypes } from './mime'

/** 渲染层页面使用的 CSP 基础指令，禁止对象、框架与表单越权加载。 */
const CSP_DIRECTIVES =
    "default-src 'self'; img-src 'self' data: blob: pxasset: pxcache: pxfile:; media-src 'self' blob: pxasset: pxfile:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-src 'none'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"

/**
 * 为内联 import map 放行单条 CSP 哈希。
 *
 * 页面用静态 import map 映射外部插件的裸模块名；CSP 是 script-src 'self'，
 * 只有按内容哈希把它加进白名单，链接才会有意义。
 *
 * @param inlineScript 内联脚本正文（与页面里出现的字节完全一致）
 * @returns 完整 CSP 头
 */
export function withInlineScriptHash(inlineScript: string): string {
    const hash = createHash('sha256').update(inlineScript, 'utf8').digest('base64')
    return `script-src 'self' 'sha256-${hash}'; ${CSP_DIRECTIVES}`
}

/**
 * 提取 index.html 里的第一条内联 import map。
 *
 * 只放行这一种内联脚本：其余内联片段不参与哈希白名单。
 *
 * @param html 页面源码
 * @returns 内联脚本正文；没有 import map 时返回 null
 */
export function importMapSource(html: string): string | null {
    const match = /(<script type="importmap">)([\s\S]*?)(<\/script>)/i.exec(html)
    return match ? (match[2] ?? '') : null
}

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
    /** index.html 里静态 import map 的正文；首次读取后缓存。 */
    let inlineImportMap: string | null = null
    /** 缓存失败时在短时间内重试，避免每次请求都读一次 index.html。 */
    let inlineImportMapReadAt = 0
    const inlineImportMapCacheMs = 5_000

    /**
     * 读取（并缓存）index.html 的静态 import map。
     *
     * @returns 内联脚本正文；页面缺失或没有 import map 时返回 null
     */
    const resolveInlineImportMap = async (): Promise<string | null> => {
        if (
            inlineImportMap !== null &&
            Date.now() - inlineImportMapReadAt < inlineImportMapCacheMs
        ) {
            return inlineImportMap
        }
        try {
            const html = await readFile(resolve(rendererRoot, 'index.html'), 'utf8')
            inlineImportMap = importMapSource(html)
        } catch {
            inlineImportMap = null
        }
        inlineImportMapReadAt = Date.now()
        return inlineImportMap
    }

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
        const isIndex = relativePath === 'index.html'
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
            const importMap = isIndex && !isPlugin ? await resolveInlineImportMap() : null
            const headers: Record<string, string> = {
                'Content-Type':
                    mimeTypes[extname(realPath).toLowerCase()] ?? 'application/octet-stream',
                'Content-Security-Policy': importMap
                    ? withInlineScriptHash(importMap)
                    : `script-src 'self'; ${CSP_DIRECTIVES}`,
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
