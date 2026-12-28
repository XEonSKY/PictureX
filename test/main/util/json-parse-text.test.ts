import { describe, expect, it } from 'vitest'
import { parseJsonText, readResponseTextLimited } from '../../../src/main/util/json-parse-text.ts'

/**
 * 构造分块流式响应。
 *
 * @param chunks 字节块
 * @returns Response
 */
function streamedResponse(chunks: string[]): Response {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk))
            }
            controller.close()
        },
    })
    return new Response(stream)
}

describe('大文本 JSON 解析与响应体上限', () => {
    it('小文本走当前线程解析，结果一致', async () => {
        await expect(parseJsonText('{"a":1,"b":[2,3]}', { thresholdBytes: 1024 })).resolves.toEqual(
            {
                a: 1,
                b: [2, 3],
            },
        )
    })

    it('超过阈值时交给 worker 解析，结果一致', async () => {
        const value = {
            items: Array.from({ length: 40 }, (_, index) => ({
                id: index,
                name: `作品${String(index)}`,
            })),
        }
        const text = JSON.stringify(value)
        await expect(parseJsonText(text, { thresholdBytes: 32 })).resolves.toEqual(value)
    })

    it('非法 JSON 报错而不是返回空值', async () => {
        await expect(parseJsonText('{"a":', { thresholdBytes: 1024 })).rejects.toThrow()
        await expect(parseJsonText('<html>proxy</html>', { thresholdBytes: 1 })).rejects.toThrow()
    })

    it('响应体在字节上限内返回文本，超限时拒绝', async () => {
        await expect(readResponseTextLimited(new Response('{"ok":true}'), 64)).resolves.toBe(
            '{"ok":true}',
        )
        await expect(readResponseTextLimited(new Response('0123456789'), 4)).rejects.toThrow(
            /超过上限/,
        )
        await expect(
            readResponseTextLimited(streamedResponse(['{"a":', '"0123456789"}']), 8),
        ).rejects.toThrow(/超过上限/)
        await expect(readResponseTextLimited(streamedResponse(['{"a":', '1}']), 64)).resolves.toBe(
            '{"a":1}',
        )
    })
})
