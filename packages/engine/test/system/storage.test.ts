import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createEngine, type Engine } from '../../src/engine.ts'

let engine: Engine | undefined
let dataDir: string | undefined

/**
 * 创建临时引擎与缓存文件。
 *
 * @returns 数据目录
 */
async function createTempEngine(): Promise<string> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-storage-'))
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    mkdirSync(join(dataDir, 'cache', 'thumbs'), { recursive: true })
    mkdirSync(join(dataDir, 'cache', 'remote'), { recursive: true })
    writeFileSync(join(dataDir, 'cache', 'thumbs', 'pack-64'), 'thumb-bytes')
    writeFileSync(join(dataDir, 'cache', 'remote', 'a.jpg'), 'remote-bytes')
    return dataDir
}

/**
 * 构造 DELETE 请求信封。
 *
 * @param body 请求体
 * @returns 信封
 */
function clearRequest(body: unknown): {
    id: string
    method: 'DELETE'
    path: string
    params: Record<string, string>
    query: Record<string, string>
    body: unknown
} {
    return { id: 'req-cache', method: 'DELETE', path: '/system/cache', params: {}, query: {}, body }
}

/**
 * 构造 GET 请求信封。
 *
 * @param path 路径
 * @returns 信封
 */
function getRequest(path: string): {
    id: string
    method: 'GET'
    path: string
    params: Record<string, string>
    query: Record<string, string>
    body: unknown
} {
    return { id: 'req-cache', method: 'GET', path, params: {}, query: {}, body: undefined }
}

afterEach(() => {
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
})

describe('存储信息', () => {
    it('pixivBytes 由插件负责，核心统计恒为 0', async () => {
        await createTempEngine()
        const response = await engine?.handle(getRequest('/system/storage'))
        expect(response?.ok).toBe(true)
        if (!response?.ok) {
            return
        }
        const info = response.data as {
            thumbBytes: number
            remoteBytes: number
            pixivBytes: number
            totalBytes: number
        }
        expect(info.pixivBytes).toBe(0)
        expect(info.totalBytes).toBe(info.thumbBytes + info.remoteBytes)
    })
})

describe('按范围清理缓存', () => {
    it('只清远程缓存时保留缩略图 pack', async () => {
        const dir = await createTempEngine()
        const response = await engine?.handle(clearRequest({ scopes: ['remote'] }))
        expect(response?.ok).toBe(true)
        expect(existsSync(join(dir, 'cache', 'remote'))).toBe(false)
        expect(existsSync(join(dir, 'cache', 'thumbs', 'pack-64'))).toBe(true)
    })

    it('只清缩略图时保留远程缓存', async () => {
        const dir = await createTempEngine()
        const response = await engine?.handle(clearRequest({ scopes: ['thumb'] }))
        expect(response?.ok).toBe(true)
        expect(existsSync(join(dir, 'cache', 'thumbs', 'pack-64'))).toBe(false)
        expect(existsSync(join(dir, 'cache', 'remote', 'a.jpg'))).toBe(true)
    })

    it('同时勾选时两者都清空', async () => {
        const dir = await createTempEngine()
        const response = await engine?.handle(clearRequest({ scopes: ['thumb', 'remote'] }))
        expect(response?.ok).toBe(true)
        expect(existsSync(join(dir, 'cache', 'thumbs', 'pack-64'))).toBe(false)
        expect(existsSync(join(dir, 'cache', 'remote'))).toBe(false)
    })
})
