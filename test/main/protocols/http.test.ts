import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { streamFileResponse } from '../../../src/main/protocols/http.ts'

/** 临时目录，存放被测媒体文件。 */
let dir = ''
/** 被测文件路径。 */
let filePath = ''

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'picturex-http-'))
    filePath = join(dir, 'sample.bin')
    writeFileSync(filePath, Buffer.alloc(1000, 0x41))
})

afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
})

/**
 * 构造带可选 Range 的请求。
 *
 * @param range Range 头；省略时不带该头
 * @returns 请求对象
 */
function makeRequest(range?: string): Request {
    const headers = new Headers()
    if (range !== undefined) {
        headers.set('range', range)
    }
    return new Request('pxasset://media/sample.bin', { headers })
}

describe('streamFileResponse', () => {
    it('无 Range 时返回 200 与完整长度', async () => {
        const response = await streamFileResponse(
            filePath,
            'application/octet-stream',
            makeRequest(),
            'no-store',
        )
        expect(response.status).toBe(200)
        expect(response.headers.get('content-length')).toBe('1000')
        // 编辑器画布依赖该头读取原图字节，缺少会触发 SecurityError。
        expect(response.headers.get('access-control-allow-origin')).toBe('*')
        await response.body?.cancel()
    })

    it('合法 Range 时返回 206', async () => {
        const response = await streamFileResponse(
            filePath,
            'application/octet-stream',
            makeRequest('bytes=0-99'),
            'no-store',
        )
        expect(response.status).toBe(206)
        expect(response.headers.get('content-range')).toBe('bytes 0-99/1000')
        await response.body?.cancel()
    })

    it('起点越界的 Range 返回 416', async () => {
        const response = await streamFileResponse(
            filePath,
            'application/octet-stream',
            makeRequest('bytes=999999999-'),
            'no-store',
        )
        expect(response.status).toBe(416)
        expect(response.headers.get('content-range')).toBe('bytes */1000')
        expect(response.headers.get('accept-ranges')).toBe('bytes')
    })

    it('语法非法的 Range 返回 416', async () => {
        const response = await streamFileResponse(
            filePath,
            'application/octet-stream',
            makeRequest('bytes=abc'),
            'no-store',
        )
        expect(response.status).toBe(416)
        expect(response.headers.get('content-range')).toBe('bytes */1000')
    })
})
