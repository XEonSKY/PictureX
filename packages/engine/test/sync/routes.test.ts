import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createEngine, type Engine } from '../../src/engine.ts'

/** 临时工作目录。 */
let workDir: string | undefined
/** 引擎实例。 */
let engine: Engine | undefined

/**
 * 调用引擎路由，失败时抛错。
 *
 * @param path 路径
 * @param method 方法
 * @param body 请求体
 * @returns 响应数据
 */
async function call<T>(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<T> {
    const response = await engine!.handle({
        id: 'r',
        method,
        path,
        params: {},
        query: {},
        body,
    })
    if (!response.ok) {
        throw new Error('路由失败 ' + JSON.stringify(response.error))
    }
    return response.data as T
}

afterEach(() => {
    engine?.close()
    engine = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('同步路由', () => {
    it('读取状态并执行一次空的同步', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-sync-routes-'))
        const dataDir = join(workDir, 'data')
        const albumRoot = join(workDir, 'album')
        mkdirSync(dataDir, { recursive: true })
        mkdirSync(albumRoot, { recursive: true })
        engine = await createEngine({
            dataDir,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        })
        const album = await call<{ id: string }>('/albums', 'POST', {
            name: '同步相册',
            rootPath: albumRoot,
        })

        const status = await call<{ deviceId: string; journalSegments: number }>(
            `/albums/${album.id}/sync`,
        )
        expect(status.deviceId).toMatch(/^[0-9a-f]{8}$/)
        expect(status.journalSegments).toBe(0)

        const run = await call<{ applied: number; ignored: number }>(
            `/albums/${album.id}/sync`,
            'POST',
        )
        expect(run).toMatchObject({ applied: 0, ignored: 0 })
    })
})
