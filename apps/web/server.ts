/**
 * PictureX Web 模式服务器。
 *
 * 同一个引擎进程同时提供：HTTP 请求入口、SSE 事件流、签名媒体文件与前端静态资源。
 * 开发模式由 Vite 以 middleware 方式挂进来，生产模式直接托管 `dist/out/web`。
 */
import { randomBytes } from 'node:crypto'
import {
    createReadStream,
    existsSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { createEngine } from '@picturex/engine'
import { createPixivEnginePlugin } from '@picturex/plugin-pixiv'
import { verifyCacheUrl } from '@picturex/contracts/cache-url'
import { isPathInside, LruMap } from '@picturex/core/utils'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { verifyFileUrl } from '@picturex/contracts/file-url'
import { verifyMediaUrl } from '@picturex/contracts/media-url'
import { resolveInsideRoot } from '@picturex/core/utils'
import {
    parseProfileCacheKey,
    profileImageMime,
    profilePackDirFor,
    readProfileImage,
} from '@picturex/plugin-pixiv/backend/profile-pack'
import { pixivCacheDir } from '@picturex/plugin-pixiv/backend/paths'
import type { EngineEvent, RequestEnvelope } from '@picturex/contracts'
import {
    PayloadTooLargeError,
    WEB_JSON_BODY_LIMIT,
    WEB_TOKEN_HEADER,
    accessTokenCookie,
    isJsonContentType,
    isTrustedRequestOrigin,
    readBodyWithLimit,
    resolveAccessToken,
    securityHeaders,
    tokenFromCookie,
    tokensMatch,
} from './src/lib/web-security'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '../..')
/** 应用版本：与根 package.json 保持一致，供引擎系统信息展示。 */
if (!process.env['PX_APP_VERSION']) {
    try {
        const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
            version?: unknown
        }
        if (typeof manifest.version === 'string') {
            process.env['PX_APP_VERSION'] = manifest.version
        }
    } catch {
        // 读取失败时保留引擎自身的兜底版本，不影响 Web 模式启动。
    }
}
/** 前端构建产物目录。 */
const webDist = join(repoRoot, 'dist', 'out', 'web')
/** 开发数据目录；可用 PX_DATA_DIR 覆盖。 */
const dataDir = process.env['PX_DATA_DIR'] ?? join(repoRoot, '.dev', 'web-data')
/** 监听端口。 */
const port = Number(process.env['PX_WEB_PORT'] ?? '8787')
/** 监听地址；默认只绑定本机。 */
const host = process.env['PX_WEB_HOST'] ?? '127.0.0.1'
/** 媒体签名密钥；与引擎共享，浏览器只拿到签名后的 URL。 */
const mediaSecret = process.env['PX_MEDIA_SECRET'] ?? randomBytes(32).toString('hex')
/** 是否开发模式。 */
const dev = process.argv.includes('--dev')
/** SSE 连接集合。 */
const sseClients = new Set<ServerResponse>()
/** SSE 并发上限：超出后拒绝新连接，避免慢客户端把事件广播拖成 O(n)。 */
const maxSseClients = 32
/** 是否允许自动生成访问令牌（仅回环地址）。 */
let accessToken = ''
try {
    accessToken = resolveAccessToken(host, process.env['PX_WEB_TOKEN'])
} catch (error) {
    console.error(`[web] ${error instanceof Error ? error.message : '访问令牌配置无效'}`)
    process.exit(1)
}
if (accessToken === '') {
    accessToken = randomBytes(32).toString('hex')
}
mkdirSync(dataDir, { recursive: true })
/**
 * 令牌落盘路径：命令行工具与非浏览器客户端从这里读取令牌。
 */
const tokenFile = join(dataDir, 'web-token')
writeFileSync(tokenFile, accessToken, { mode: 0o600 })

process.env['PX_MEDIA_SECRET'] = mediaSecret

/** 扩展名到内容类型。 */
const mimeByExt: Record<string, string> = {
    '.css': 'text/css; charset=utf-8',
    '.gif': 'image/gif',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mp4': 'video/mp4',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webm': 'video/webm',
    '.webp': 'image/webp',
    '.woff2': 'font/woff2',
}

/**
 * 解析内容类型。
 *
 * @param file 文件路径
 * @returns 内容类型
 */
function contentType(file: string): string {
    return mimeByExt[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 向客户端写 JSON。
 *
 * @param response 响应
 * @param status HTTP 状态码
 * @param value 数据
 * @returns 无
 */
function json(response: ServerResponse, status: number, value: unknown): void {
    response.statusCode = status
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.end(JSON.stringify(value))
}

/**
 * 读取请求携带的访问令牌。
 *
 * @param request 请求
 * @returns 令牌或 undefined
 */
function requestToken(request: IncomingMessage): string | undefined {
    const header = request.headers[WEB_TOKEN_HEADER]
    const fromHeader = Array.isArray(header) ? header[0] : header
    if (fromHeader !== undefined) {
        return fromHeader
    }
    return tokenFromCookie(request.headers.cookie)
}

/**
 * 校验路径必须位于根目录内。
 *
 * @param root 根目录
 * @param target 目标路径
 * @returns 是否合法
 */
/**
 * 发送媒体文件，支持 Range。
 *
 * @param request 请求
 * @param response 响应
 * @param file 文件路径
 * @param mime 内容类型
 * @returns 无
 */
/** 可压缩的静态类型：字体与图片本身已压缩，跳过。 */
const compressiblePattern = /\.(?:js|mjs|css|html|json|svg|txt|map)$/i

/** 压缩结果缓存：同一文件的 brotli 结果复用，避免每次请求重新压缩。 */
const compressionCache = new LruMap<string, Buffer>({
    maxEntries: 32,
    maxBytes: 64 * 1024 * 1024,
    sizeOf: (value) => value.length,
})

/**
 * 为静态资源做内容压缩。
 *
 * @param file 文件路径
 * @param mtimeMs 修改时间
 * @param encoding 目标编码
 * @returns 压缩后的字节
 */
function compressStatic(file: string, mtimeMs: number, encoding: 'br' | 'gzip'): Buffer {
    const key = `${file}|${String(mtimeMs)}|${encoding}`
    const cached = compressionCache.get(key)
    if (cached) {
        return cached
    }
    const source = readFileSync(file)
    const compressed = encoding === 'br' ? brotliCompressSync(source) : gzipSync(source)
    compressionCache.set(key, compressed)
    return compressed
}

function sendFile(
    request: IncomingMessage,
    response: ServerResponse,
    file: string,
    mime: string,
): void {
    if (!existsSync(file) || !statSync(file).isFile()) {
        response.statusCode = 404
        response.end('Not Found')
        return
    }
    const stat = statSync(file)
    const size = stat.size
    const range = request.headers.range
    response.setHeader('accept-ranges', 'bytes')
    response.setHeader('content-type', mime)
    if (!range && size > 1024 && compressiblePattern.test(file)) {
        const accepted = request.headers['accept-encoding'] ?? ''
        const encoding =
            accepted.includes('br') && size > 4096
                ? 'br'
                : accepted.includes('gzip')
                  ? 'gzip'
                  : null
        if (encoding) {
            const compressed = compressStatic(file, stat.mtimeMs, encoding)
            response.setHeader('content-encoding', encoding)
            response.setHeader('vary', 'accept-encoding')
            response.setHeader('content-length', String(compressed.length))
            response.end(compressed)
            return
        }
    }
    if (!range) {
        response.setHeader('content-length', String(size))
        createReadStream(file).pipe(response)
        return
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (!match) {
        response.statusCode = 416
        response.setHeader('content-range', `bytes */${String(size)}`)
        response.end()
        return
    }
    const start = match[1] ? Number(match[1]) : 0
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
    if (start > end || start >= size) {
        response.statusCode = 416
        response.setHeader('content-range', `bytes */${String(size)}`)
        response.end()
        return
    }
    response.statusCode = 206
    response.setHeader('content-range', `bytes ${String(start)}-${String(end)}/${String(size)}`)
    response.setHeader('content-length', String(end - start + 1))
    createReadStream(file, { start, end }).pipe(response)
}

/** 引擎实例。 */
const engine = await createEngine({
    dataDir,
    events: (event: EngineEvent) => {
        const payload = `data: ${JSON.stringify(event)}\n\n`
        for (const client of sseClients) {
            client.write(payload)
        }
    },
    externalPlugins: [createPixivEnginePlugin()],
})

/**
 * 处理引擎请求。
 *
 * @param request 请求
 * @param response 响应
 * @returns 无
 */
async function handleEngine(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isTrustedRequestOrigin(request.headers)) {
        json(response, 403, {
            ok: false,
            error: { code: 'FORBIDDEN_ORIGIN', message: '请求来源不受信任' },
        })
        return
    }
    if (!tokensMatch(accessToken, requestToken(request))) {
        json(response, 401, {
            ok: false,
            error: { code: 'UNAUTHORIZED', message: '缺少或无效的访问令牌' },
        })
        return
    }
    if (!isJsonContentType(request.headers)) {
        json(response, 415, {
            ok: false,
            error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: '请求必须是 JSON' },
        })
        return
    }
    try {
        const body = await readBodyWithLimit(request, WEB_JSON_BODY_LIMIT)
        const envelope = JSON.parse(body) as RequestEnvelope
        const result = await engine.handle(envelope)
        json(response, 200, result)
    } catch (error) {
        if (error instanceof PayloadTooLargeError) {
            json(response, 413, {
                ok: false,
                error: { code: 'PAYLOAD_TOO_LARGE', message: error.message },
            })
            return
        }
        json(response, 400, {
            ok: false,
            error: {
                code: 'BAD_REQUEST',
                message: error instanceof Error ? error.message : '请求解析失败',
            },
        })
    }
}

/**
 * 处理签名媒体地址。
 *
 * @param request 请求
 * @param response 响应
 * @param url 原始签名地址
 * @returns 无
 */
async function handleMedia(
    request: IncomingMessage,
    response: ServerResponse,
    url: string,
): Promise<void> {
    const media = verifyMediaUrl(mediaSecret, url)
    if (media) {
        if (media.kind === 'thumb') {
            const result = await engine.handle({
                id: randomBytes(8).toString('hex'),
                method: 'GET',
                path: `/albums/${media.albumId}/assets/${String(media.seq)}/thumbnails/${String(media.size ?? 256)}`,
                params: {},
                query: {},
                body: undefined,
            })
            if (!result.ok) {
                json(response, 404, result)
                return
            }
            const bytes = (result.data as { bytes: Uint8Array | null }).bytes
            if (!bytes) {
                response.statusCode = 404
                response.end('Not Found')
                return
            }
            response.setHeader('content-type', 'image/webp')
            response.setHeader('cache-control', 'public, max-age=86400')
            response.end(Buffer.from(bytes))
            return
        }
        const result = await engine.handle({
            id: randomBytes(8).toString('hex'),
            method: 'GET',
            path: `/albums/${media.albumId}/assets/${String(media.seq)}/media`,
            params: {},
            query: {},
            body: undefined,
        })
        if (!result.ok) {
            json(response, 404, result)
            return
        }
        const source = result.data as { path: string; mime: string }
        sendFile(request, response, source.path, source.mime)
        return
    }
    const cached = verifyCacheUrl(mediaSecret, url)
    if (cached) {
        // 头像/封面不是普通文件，而是 cache/pixiv/profile 里 pack 的定长切片。
        const profile = parseProfileCacheKey(cached)
        if (profile) {
            const packDir = profilePackDirFor(dataDir, profile.kind)
            const bytes = readProfileImage(packDir, profile.kind, profile.cacheKey)
            if (!bytes) {
                response.statusCode = 404
                response.end('Not Found')
                return
            }
            response.setHeader('content-type', profileImageMime(bytes))
            response.setHeader('cache-control', 'private, max-age=86400')
            response.end(Buffer.from(bytes))
            return
        }
        // 与桌面协议一致：带分区的键落在 Pixiv 插件缓存，单文件键落在通用远端缓存。
        const cacheRoot = cached.includes('/')
            ? pixivCacheDir(dataDir)
            : join(dataDir, 'cache', 'remote')
        const file = join(cacheRoot, ...cached.split('/'))
        const realFile = isPathInside(cacheRoot, file, { allowEqual: true })
            ? await resolveInsideRoot(cacheRoot, file)
            : null
        if (realFile === null) {
            response.statusCode = 403
            response.end('Forbidden')
            return
        }
        sendFile(request, response, realFile, contentType(realFile))
        return
    }
    const external = verifyFileUrl(mediaSecret, url)
    if (external) {
        sendFile(request, response, external, contentType(external))
        return
    }
    response.statusCode = 403
    response.end('Forbidden')
}

/**
 * 处理外部插件静态文件。
 *
 * @param request 请求
 * @param response 响应
 * @param pathname 请求路径
 * @returns 无
 */
async function handlePluginAsset(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
): Promise<void> {
    const pluginsRoot = join(dataDir, 'plugins')
    let relative: string
    try {
        relative = decodeURIComponent(pathname.slice('/__plugins/'.length))
    } catch {
        response.statusCode = 400
        response.end('Bad Request')
        return
    }
    const file = resolve(pluginsRoot, relative)
    // 词法前缀之外还要解析真实路径：插件目录里的符号链接不能越界读取。
    const realFile = await resolveInsideRoot(pluginsRoot, file)
    if (!isPathInside(pluginsRoot, file, { allowEqual: true }) || realFile === null) {
        response.statusCode = 403
        response.end('Forbidden')
        return
    }
    sendFile(request, response, realFile, contentType(realFile))
}

/**
 * 生产模式静态资源。
 *
 * @param request 请求
 * @param response 响应
 * @param pathname 请求路径
 * @returns 无
 */
async function handleStatic(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
): Promise<void> {
    if (!existsSync(webDist)) {
        response.statusCode = 503
        response.end('Web 前端尚未构建，请先运行 bun run web:build')
        return
    }
    let decoded: string
    try {
        decoded = decodeURIComponent(pathname)
    } catch {
        response.statusCode = 400
        response.end('Bad Request')
        return
    }
    const file = resolve(webDist, `.${decoded === '/' ? '/index.html' : decoded}`)
    const realFile = isPathInside(webDist, file, { allowEqual: true })
        ? await resolveInsideRoot(webDist, file)
        : null
    if (realFile !== null && existsSync(realFile) && statSync(realFile).isFile()) {
        sendFile(request, response, realFile, contentType(realFile))
        return
    }
    // 带扩展名的请求是静态资源：未命中就返回 404，不能把 index.html 当作 JS/CSS 发出去。
    if (extname(decoded).length > 0) {
        response.statusCode = 404
        response.end('Not Found')
        return
    }
    sendFile(request, response, join(webDist, 'index.html'), 'text/html; charset=utf-8')
}

/** 前端请求处理器类型。 */
type FrontendHandler = (
    request: IncomingMessage,
    response: ServerResponse,
    next: (error?: unknown) => void,
) => void

/**
 * 创建开发模式的前端中间件；生产模式返回 null。
 *
 * @returns Vite 中间件或 null
 */
async function createFrontendHandler(): Promise<FrontendHandler | null> {
    if (!dev) {
        return null
    }
    const { createServer: createViteServer } = await import('vite')
    const vite = await createViteServer({
        configFile: join(import.meta.dirname, 'vite.config.ts'),
        server: { middlewareMode: true },
        appType: 'spa',
    })
    return vite.middlewares as unknown as FrontendHandler
}

/** Vite 开发中间件。 */
const viteMiddleware = await createFrontendHandler()

/** HTTP 服务器。 */
const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', `http://${host}`).pathname
    for (const [name, value] of Object.entries(securityHeaders(dev))) {
        response.setHeader(name, value)
    }
    if (!pathname.startsWith('/api/')) {
        response.setHeader('set-cookie', accessTokenCookie(accessToken))
    }
    if (pathname === '/api/engine' && request.method === 'POST') {
        void handleEngine(request, response)
        return
    }
    if (pathname === '/api/events' && request.method === 'GET') {
        // 同源 EventSource 自动带 HttpOnly Cookie；查询串里不接受令牌，
        // 避免令牌进浏览器历史、代理日志与 Referer。
        if (
            !isTrustedRequestOrigin(request.headers) ||
            !tokensMatch(accessToken, requestToken(request))
        ) {
            response.statusCode = 401
            response.end('Unauthorized')
            return
        }
        if (sseClients.size >= maxSseClients) {
            response.statusCode = 429
            response.end('Too Many Connections')
            return
        }
        response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
        })
        response.write(': connected\n\n')
        sseClients.add(response)
        request.on('close', () => {
            sseClients.delete(response)
        })
        return
    }
    if (pathname === '/api/media' && request.method === 'GET') {
        // 媒体地址只有签名一条凭证，但仍拒绝跨源页面发起的请求：
        // 签名可能出现在页面文本里，<img> 跨源加载与直接读取同样要挡住。
        if (!isTrustedRequestOrigin(request.headers)) {
            response.statusCode = 403
            response.end('Forbidden')
            return
        }
        const url = new URL(request.url ?? '/', `http://${host}`).searchParams.get('url')
        if (!url) {
            response.statusCode = 400
            response.end('Missing url')
            return
        }
        void handleMedia(request, response, url)
        return
    }
    if (pathname.startsWith('/api/')) {
        response.statusCode = 405
        response.end('Method Not Allowed')
        return
    }
    if (pathname.startsWith('/__plugins/')) {
        void handlePluginAsset(request, response, pathname)
        return
    }
    if (viteMiddleware) {
        viteMiddleware(request, response, () => {
            response.statusCode = 404
            response.end('Not Found')
        })
        return
    }
    void handleStatic(request, response, pathname)
})

server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
        console.error(`[web] 端口 ${String(port)} 已被占用，请用 PX_WEB_PORT 指定其它端口`)
    } else {
        console.error(`[web] 服务器启动失败：${error.message}`)
    }
    process.exit(1)
})

server.listen(port, host, () => {
    console.log(`[web] PictureX Web 运行于 http://${host}:${String(port)}`)
    console.log(`[web] 数据目录：${dataDir}`)
    // 令牌只写进数据目录（权限 0600），供命令行与脚本等非浏览器客户端使用。
    console.log(`[web] 访问令牌文件：${tokenFile}`)
})

/**
 * 关闭服务器与引擎。
 *
 * @returns 无
 */
async function shutdown(): Promise<void> {
    for (const client of sseClients) {
        client.end()
    }
    sseClients.clear()
    server.close()
    engine.close()
    process.exit(0)
}

process.on('SIGINT', () => {
    void shutdown()
})
process.on('SIGTERM', () => {
    void shutdown()
})

/** SSE 保活，避免代理层断开空闲连接。 */
setInterval(() => {
    for (const client of sseClients) {
        client.write(': ping\n\n')
    }
}, 25_000).unref()
