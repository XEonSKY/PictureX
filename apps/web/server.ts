/**
 * PictureX Web 模式服务器。
 *
 * 同一个引擎进程同时提供：HTTP 请求入口、SSE 事件流、签名媒体文件与前端静态资源。
 * 开发模式由 Vite 以 middleware 方式挂进来，生产模式直接托管 `dist/out/web`。
 */
import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { createEngine } from '@picturex/engine'
import { createPixivEnginePlugin } from '@picturex/plugin-pixiv'
import { verifyCacheUrl } from '@picturex/contracts/cache-url'
import { verifyFileUrl } from '@picturex/contracts/file-url'
import { verifyMediaUrl } from '@picturex/contracts/media-url'
import type { EngineEvent, RequestEnvelope } from '@picturex/contracts'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '../..')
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
 * 读取请求体。
 *
 * @param request 请求
 * @returns 文本；空请求体返回空字符串
 */
async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of request) {
        chunks.push(chunk as Buffer)
    }
    return Buffer.concat(chunks).toString('utf8')
}

/**
 * 校验路径必须位于根目录内。
 *
 * @param root 根目录
 * @param target 目标路径
 * @returns 是否合法
 */
function inside(root: string, target: string): boolean {
    const normalizedRoot = normalize(root)
    const normalizedTarget = normalize(target)
    return (
        normalizedTarget === normalizedRoot ||
        normalizedTarget.startsWith(`${normalizedRoot}${sep}`)
    )
}

/**
 * 发送媒体文件，支持 Range。
 *
 * @param request 请求
 * @param response 响应
 * @param file 文件路径
 * @param mime 内容类型
 * @returns 无
 */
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
    const size = statSync(file).size
    const range = request.headers.range
    response.setHeader('accept-ranges', 'bytes')
    response.setHeader('content-type', mime)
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
    try {
        const envelope = JSON.parse(await readBody(request)) as RequestEnvelope
        const result = await engine.handle(envelope)
        json(response, 200, result)
    } catch (error) {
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
            response.setHeader('content-type', 'image/jpeg')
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
        const file = join(dataDir, 'cache', 'pixiv', ...cached.split('/'))
        if (!inside(join(dataDir, 'cache', 'pixiv'), file)) {
            response.statusCode = 403
            response.end('Forbidden')
            return
        }
        sendFile(request, response, file, contentType(file))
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
function handlePluginAsset(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
): void {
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
    if (!inside(pluginsRoot, file)) {
        response.statusCode = 403
        response.end('Forbidden')
        return
    }
    sendFile(request, response, file, contentType(file))
}

/**
 * 生产模式静态资源。
 *
 * @param request 请求
 * @param response 响应
 * @param pathname 请求路径
 * @returns 无
 */
function handleStatic(request: IncomingMessage, response: ServerResponse, pathname: string): void {
    if (!existsSync(webDist)) {
        response.statusCode = 503
        response.end('Web 前端尚未构建，请先运行 bun run build:web')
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
    if (inside(webDist, file) && existsSync(file) && statSync(file).isFile()) {
        sendFile(request, response, file, contentType(file))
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
    if (pathname === '/api/engine' && request.method === 'POST') {
        void handleEngine(request, response)
        return
    }
    if (pathname === '/api/events' && request.method === 'GET') {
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
        const url = new URL(request.url ?? '/', `http://${host}`).searchParams.get('url')
        if (!url) {
            response.statusCode = 400
            response.end('Missing url')
            return
        }
        void handleMedia(request, response, url)
        return
    }
    if (pathname.startsWith('/__plugins/')) {
        handlePluginAsset(request, response, pathname)
        return
    }
    if (viteMiddleware) {
        viteMiddleware(request, response, () => {
            response.statusCode = 404
            response.end('Not Found')
        })
        return
    }
    handleStatic(request, response, pathname)
})

server.listen(port, host, () => {
    console.log(`[web] PictureX Web 运行于 http://${host}:${String(port)}`)
    console.log(`[web] 数据目录：${dataDir}`)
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
