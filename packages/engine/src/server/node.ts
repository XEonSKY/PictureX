import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { FetchHandler } from './fetch'

/**
 * 把 Node 请求头转换为 Fetch Headers。
 *
 * @param raw Node 请求头
 * @returns Fetch Headers
 */
function toHeaders(raw: IncomingHttpHeaders): Headers {
    const headers = new Headers()
    for (const [key, value] of Object.entries(raw)) {
        if (value === undefined) {
            continue
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                headers.append(key, item)
            }
            continue
        }
        headers.set(key, value)
    }
    return headers
}

/**
 * 读取完整请求体。
 *
 * @param request Node 请求
 * @returns 请求体字节；无请求体时返回 undefined
 */
async function readBody(request: IncomingMessage): Promise<Uint8Array | undefined> {
    const chunks: Buffer[] = []
    for await (const chunk of request) {
        chunks.push(chunk as Buffer)
    }
    if (chunks.length === 0) {
        return undefined
    }
    return Buffer.concat(chunks)
}

/**
 * 把 Fetch 处理函数包装成 Node HTTP 请求监听器。
 *
 * 可直接用于 Express（`app.use(handler)`）、Connect 或原生 `http.createServer`。
 *
 * @param handle Fetch 处理函数
 * @returns Node 请求监听器
 */
export function createNodeHandler(
    handle: FetchHandler,
): (request: IncomingMessage, response: ServerResponse) => void {
    return (request, response) => {
        void (async () => {
            try {
                const host = request.headers.host ?? 'localhost'
                const url = new URL(request.url ?? '/', `http://${host}`)
                const body = await readBody(request)
                const init: {
                    method: string
                    headers: Headers
                    body?: Uint8Array
                    duplex?: 'half'
                } = {
                    method: request.method ?? 'GET',
                    headers: toHeaders(request.headers),
                }
                if (body) {
                    init.body = body
                    init.duplex = 'half'
                }
                const fetchRequest = new Request(
                    url,
                    init as ConstructorParameters<typeof Request>[1],
                )
                const fetchResponse = await handle(fetchRequest)
                response.statusCode = fetchResponse.status
                fetchResponse.headers.forEach((value, key) => {
                    response.setHeader(key, value)
                })
                const buffer = Buffer.from(await fetchResponse.arrayBuffer())
                response.end(buffer)
            } catch (error) {
                response.statusCode = 500
                response.setHeader('content-type', 'application/json; charset=utf-8')
                response.end(
                    JSON.stringify({
                        ok: false,
                        error: {
                            code: 'INTERNAL',
                            message: error instanceof Error ? error.message : '引擎处理请求失败',
                        },
                    }),
                )
            }
        })()
    }
}
