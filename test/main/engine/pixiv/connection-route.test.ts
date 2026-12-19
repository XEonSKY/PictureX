import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    createEngine,
    configVersion,
    defaultSettings,
    loadSettings,
    type Engine,
} from '../../../helpers/pixiv-engine.ts'

let engine: Engine | undefined
let dataDir: string | undefined
const originalFetch = globalThis.fetch

/**
 * 创建关闭镜像探测的临时引擎，避免测试触发外部请求。
 *
 * @returns 引擎实例
 */
async function createTempEngine(): Promise<Engine> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixnet-'))
    writeFileSync(
        join(dataDir, 'config.json'),
        // 自动模式才会触发首次镜像探测；直接固定官方源，避免测试访问外网。
        JSON.stringify({
            version: configVersion,
            dataDir: null,
            settings: { ...defaultSettings, hfMirrorMode: 'official' },
        }),
    )
    engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    return engine
}

/**
 * 构造请求信封。
 *
 * @param path 路径
 * @param method 方法
 * @param body 请求体
 * @returns 信封
 */
function request(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
): {
    id: string
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    path: string
    params: Record<string, string>
    query: Record<string, string>
    body: unknown
} {
    return { id: 'req-1', method, path, params: {}, query: {}, body }
}

/**
 * 替换全局 fetch。
 *
 * @param handler 响应工厂
 * @returns 请求地址记录
 */
function stubFetch(handler: () => Response): string[] {
    const urls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
        urls.push(String(input))
        return handler()
    }) as typeof fetch
    return urls
}

afterEach(() => {
    globalThis.fetch = originalFetch
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
})

describe('Pixiv 连接路由', () => {
    it('登录路由使用 body.connection 并写入设置', async () => {
        const created = await createTempEngine()
        const urls = stubFetch(
            () =>
                new Response(
                    JSON.stringify({
                        response: {
                            access_token: 'access-token',
                            refresh_token: 'refresh-token-2',
                            expires_in: 3600,
                            user: { id: '42', name: '画师' },
                        },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                ),
        )

        const response = await created.handle(
            request('/pixiv/login', 'POST', {
                refreshToken: 'refresh-token-1234567890',
                connection: 'direct',
            }),
        )

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        expect(response.data).toMatchObject({
            configured: true,
            loggedIn: true,
            connection: 'direct',
        })
        expect(loadSettings(dataDir as string).pixivConnection).toBe('direct')
        expect(urls[0]).toContain('oauth.secure.pixiv.net')
    })

    it('PATCH 连接方式更新状态与设置', async () => {
        const created = await createTempEngine()

        const response = await created.handle(
            request('/pixiv/connection', 'PATCH', { connection: 'enhanced' }),
        )

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        expect((response.data as { connection: string }).connection).toBe('enhanced')
        expect(loadSettings(dataDir as string).pixivConnection).toBe('enhanced')
    })

    it('连接测试返回延迟与连通性', async () => {
        const created = await createTempEngine()
        stubFetch(() => new Response('', { status: 403 }))

        const response = await created.handle(
            request('/pixiv/connection-test', 'POST', { connection: 'direct' }),
        )

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        expect(response.data).toMatchObject({ ok: true, connection: 'direct', error: null })
        expect((response.data as { latencyMs: number }).latencyMs).toBeGreaterThanOrEqual(0)
    })
})
