import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { parseRangeHeader } from '../util/media-range'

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
    // 无 Origin 的请求来自主进程/测试/同源导航，不经过浏览器跨域策略，保持兼容通配头。
    if (origin === null || origin === '') {
        return { 'Access-Control-Allow-Origin': '*' }
    }
    const trusted =
        origin === 'app://shell' || /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)
    if (!trusted) {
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
    const info = await stat(filePath)
    if (!info.isFile()) {
        return new Response('Not Found', { status: 404 })
    }
    const size = info.size
    const rangeHeader = request.headers.get('range')
    const range = parseRangeHeader(rangeHeader, size)
    const cors = mediaCorsHeaders(request)
    if (!range) {
        if (rangeHeader !== null) {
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
        const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream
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
        createReadStream(filePath, { start: range.start, end: range.end }),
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
