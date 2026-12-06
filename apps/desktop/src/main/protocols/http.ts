import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { parseRangeHeader } from '../lib/media-range'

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
    if (!range) {
        if (rangeHeader !== null) {
            // 有 Range 但无法满足：按 RFC 返回 416，避免播放器退化为整段下载。
            return new Response(null, {
                status: 416,
                headers: {
                    'Content-Range': `bytes */${String(size)}`,
                    'Accept-Ranges': 'bytes',
                    'Access-Control-Allow-Origin': '*',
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
                'Access-Control-Allow-Origin': '*',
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
            'Access-Control-Allow-Origin': '*',
        },
    })
}
