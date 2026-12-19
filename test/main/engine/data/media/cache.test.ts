import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cacheRemoteFile } from '../../../../../src/main/engine/data/media/cache.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建临时数据目录。
 *
 * @returns 目录路径
 */
function createDataDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-cache-'))
    return workDir
}

/**
 * 构造固定响应。
 *
 * @param body 响应体
 * @param contentType 响应类型
 * @returns 响应
 */
function responseOf(body: string, contentType: string): Response {
    return new Response(body, { status: 200, headers: { 'content-type': contentType } })
}

describe('远端文件缓存', () => {
    it('Pixiv 图床图片按 MIME 落成 jpg', async () => {
        const dataDir = createDataDir()
        const result = await cacheRemoteFile({
            dataDir,
            url: 'https://i.pximg.net/img/1.jpg',
            fetchImpl: (async () =>
                responseOf('image', 'image/jpeg; charset=binary')) as typeof fetch,
        })

        expect(result.key.endsWith('.jpg')).toBe(true)
        expect(result.bytes).toBe(5)
        expect(readFileSync(result.path, 'utf8')).toBe('image')
    })

    it('拒绝白名单之外的域名，且不发起请求', async () => {
        const dataDir = createDataDir()
        let called = false
        await expect(
            cacheRemoteFile({
                dataDir,
                url: 'http://127.0.0.1:8787/admin',
                fetchImpl: (async () => {
                    called = true
                    return responseOf('x', 'text/html')
                }) as typeof fetch,
            }),
        ).rejects.toThrow('不在允许的域名内')
        expect(called).toBe(false)
    })

    it('非图片类型落成 bin，不会写成 html', async () => {
        const dataDir = createDataDir()
        const result = await cacheRemoteFile({
            dataDir,
            url: 'https://i.pximg.net/img/1.html',
            fetchImpl: (async () => responseOf('<html>', 'text/html')) as typeof fetch,
        })

        expect(result.key.endsWith('.bin')).toBe(true)
    })

    it('超过体积上限时报错', async () => {
        const dataDir = createDataDir()
        await expect(
            cacheRemoteFile({
                dataDir,
                url: 'https://i.pximg.net/img/1.jpg',
                maxBytes: 2,
                fetchImpl: (async () => responseOf('image', 'image/jpeg')) as typeof fetch,
            }),
        ).rejects.toThrow('上限')
    })
})
