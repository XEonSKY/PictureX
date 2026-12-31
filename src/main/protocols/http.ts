import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { parseRangeHeader } from '../util/media-range'
import { mainLogger } from '../util/logger'

/**
 * 把协议处理器的内部异常映射成保留原因的 HTTP 响应。
 *
 * 只有确实不存在才返回 404；权限不足、超时、引擎/IO 错误各有稳定状态码，
 * 响应体带上脱敏后的原因，避免所有异常都被吞成同一个 404。
 *
 * @param error 捕获到的异常
 * @param context 日志上下文（协议名与请求路径等）
 * @returns HTTP 响应
 */
export function protocolErrorResponse(error: unknown, context: Record<string, unknown>): Response {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    const message = error instanceof Error ? error.message : String(error)
    let status = 500
    let label = 'Internal Error'
    if (code === 'ENOENT' || code === 'ENOTDIR') {
        status = 404
        label = 'Not Found'
    } else if (code === 'EACCES' || code === 'EPERM') {
        status = 403
        label = 'Forbidden'
    } else if (code === 'ETIMEDOUT' || (error instanceof Error && error.name === 'AbortError')) {
        status = 504
        label = 'Gateway Timeout'
    }
    mainLogger.warn('Protocol request failed', { ...context, status, error: message })
    return new Response(`${label}: ${message}`, {
        status,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
}

/**
 * 为文件流挂上错误日志，避免响应开始后读盘失败变成静默挂起或未处理异常。
 *
 * @param stream 文件流
 * @param filePath 文件路径
 * @returns 原流
 */
function guardFileStream(
    stream: ReturnType<typeof createReadStream>,
    filePath: string,
): ReturnType<typeof createReadStream> {
    stream.on('error', (error) => {
        mainLogger.warn('Media stream failed after response started', {
            path: filePath,
            error: error instanceof Error ? error.message : String(error),
        })
    })
    return stream
}

/**
 * 计算受信任渲染入口的 CORS 响应头。
 *
 * 媒体地址已签名，但不应再对任意 origin 开放；仅回显正式态 `app://shell` 与开发态本机 dev server。
 *
 * @param request 原始请求
 * @returns 需要附加的响应头
 */
export function mediaCorsHeaders(request: Request): Record<string, string> {
    const origin = request.headers.get('origin')
    // 无 Origin 的请求不经过浏览器跨域策略，不需要也不应回发通配 CORS 头。
    if (origin === null || origin === '') {
        return {}
    }
    // 只回显已知渲染入口来源：正式态 app://shell，以及开发态 electron-vite 注入的 dev server。
    const trusted = new Set<string>(['app://shell'])
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
        try {
            trusted.add(new URL(devUrl).origin)
        } catch {
            // 非法 URL 忽略，仅保留正式态来源。
        }
    }
    if (!trusted.has(origin)) {
        return {}
    }
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
}

/**
 * 以流式响应返回本地文件，支持 Range 以便视频拖动进度。
 *
 * 大文件不再整块读入内存，避免主进程 OOM；分片响应返回 206 与 Content-Range。
 * 响应统一带 CORS 头：地址本身已有签名，编辑器画布需要可读原图字节才不会污染画布。
 * @param filePath 文件绝对路径
 * @param mime 响应类型
 * @param request 原始请求
 * @param cacheControl 缓存策略
 * @returns 流式响应
 * @throws {Error} 文件不可读时抛出
 */
export async function streamFileResponse(
    filePath: string,
    mime: string,
    request: Request,
    cacheControl: string,
): Promise<Response> {
    // 一次 open + fstat 完成存在性与大小检查，Range 流复用同一句柄，避免 stat+open+close 三次路径解析。
    const handle = await open(filePath, 'r')
    let info
    try {
        info = await handle.stat()
        if (!info.isFile()) {
            await handle.close()
            return new Response('Not Found', { status: 404 })
        }
    } catch (error) {
        await handle.close().catch(() => undefined)
        throw error
    }
    const size = info.size
    const rangeHeader = request.headers.get('range')
    const range = parseRangeHeader(rangeHeader, size)
    const cors = mediaCorsHeaders(request)
    if (!range) {
        if (rangeHeader !== null) {
            await handle.close()
            // 有 Range 但无法满足：按 RFC 返回 416，避免播放器退化为整段下载。
            return new Response(null, {
                status: 416,
                headers: {
                    'Content-Range': `bytes */${String(size)}`,
                    'Accept-Ranges': 'bytes',
                    ...cors,
                },
            })
        }
        const stream = Readable.toWeb(
            guardFileStream(handle.createReadStream({ autoClose: true }), filePath),
        ) as ReadableStream
        return new Response(stream, {
            status: 200,
            headers: {
                'Content-Type': mime,
                'Content-Length': String(size),
                'Accept-Ranges': 'bytes',
                'Cache-Control': cacheControl,
                ...cors,
            },
        })
    }
    const length = range.end - range.start + 1
    const stream = Readable.toWeb(
        guardFileStream(
            handle.createReadStream({ start: range.start, end: range.end, autoClose: true }),
            filePath,
        ),
    ) as ReadableStream
    return new Response(stream, {
        status: 206,
        headers: {
            'Content-Type': mime,
            'Content-Length': String(length),
            'Content-Range': `bytes ${String(range.start)}-${String(range.end)}/${String(size)}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': cacheControl,
            ...cors,
        },
    })
}
