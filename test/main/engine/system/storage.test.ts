import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createEngine, type Engine } from '../../../../src/main/engine/engine.ts'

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
    mkdirSync(join(dataDir, 'thumbs', 'packs'), { recursive: true })
    mkdirSync(join(dataDir, 'cache', 'remote'), { recursive: true })
    mkdirSync(join(dataDir, 'pixiv', 'profile'), { recursive: true })
    mkdirSync(join(dataDir, 'pixiv', 'thumbs'), { recursive: true })
    mkdirSync(join(dataDir, 'pixiv', 'backup'), { recursive: true })
    writeFileSync(join(dataDir, 'thumbs', 'packs', 'pack-64'), 'thumb-bytes')
    writeFileSync(join(dataDir, 'cache', 'remote', 'a.jpg'), 'remote-bytes')
    writeFileSync(join(dataDir, 'pixiv', 'cache.db'), 'pixiv-db')
    writeFileSync(join(dataDir, 'pixiv', 'profile', 'avatar.pack'), 'pixiv-avatar')
    writeFileSync(join(dataDir, 'pixiv', 'thumbs', 'large.pack'), 'pixiv-thumb')
    // backup 属于留档而非可重建缓存，不应计入 Pixiv 缓存。
    writeFileSync(join(dataDir, 'pixiv', 'backup', 'old.db'), 'pixiv-backup')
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
    it('统计缩略图、远端缓存与 Pixiv 缓存，并汇总到 totalBytes', async () => {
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
        expect(info.thumbBytes).toBe('thumb-bytes'.length)
        expect(info.remoteBytes).toBe('remote-bytes'.length)
        // cache.db + profile/avatar.pack + thumbs/large.pack；backup/old.db 不计入。
        expect(info.pixivBytes).toBe(
            'pixiv-db'.length + 'pixiv-avatar'.length + 'pixiv-thumb'.length,
        )
        expect(info.totalBytes).toBe(info.thumbBytes + info.remoteBytes + info.pixivBytes)
    })
})

describe('按范围清理缓存', () => {
    it('只清远程缓存时保留缩略图 pack', async () => {
        const dir = await createTempEngine()
        const response = await engine?.handle(clearRequest({ scopes: ['remote'] }))
        expect(response?.ok).toBe(true)
        expect(existsSync(join(dir, 'cache', 'remote'))).toBe(false)
        expect(existsSync(join(dir, 'thumbs', 'packs', 'pack-64'))).toBe(true)
    })

    it('只清缩略图时保留远程缓存', async () => {
        const dir = await createTempEngine()
        const response = await engine?.handle(clearRequest({ scopes: ['thumb'] }))
        expect(response?.ok).toBe(true)
        expect(existsSync(join(dir, 'thumbs', 'packs', 'pack-64'))).toBe(false)
        expect(existsSync(join(dir, 'cache', 'remote', 'a.jpg'))).toBe(true)
    })

    it('同时勾选时两者都清空', async () => {
        const dir = await createTempEngine()
        const response = await engine?.handle(clearRequest({ scopes: ['thumb', 'remote'] }))
        expect(response?.ok).toBe(true)
        expect(existsSync(join(dir, 'thumbs', 'packs', 'pack-64'))).toBe(false)
        expect(existsSync(join(dir, 'cache', 'remote'))).toBe(false)
    })
})
