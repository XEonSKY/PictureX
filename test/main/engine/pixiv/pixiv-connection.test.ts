import { describe, expect, it } from 'vitest'
import { configureNetwork } from '../../../../src/main/engine/data/net/proxy.ts'
import {
    configurePixivConnection,
    createPixivConnectOptions,
    createPixivLookup,
    getPixivEnhancedDispatcher,
    pixivFetch,
    probePixivConnection,
    readPixivConnection,
    resolvePixivFixedAddress,
    type PixivLookup,
} from '../../../../src/main/engine/pixiv/pixiv-connection.ts'

/** 预期固定地址（PIXEZ compat 的 Pixiv 源站地址）。 */
const fixedAddresses = ['210.140.139.155']
const imageAddresses = ['210.140.139.133']

/**
 * 调用 lookup 并等待结果。
 *
 * @param lookup 解析函数
 * @param hostname 主机名
 * @param all 是否返回全部地址
 * @returns 解析结果
 */
function resolveLookup(
    lookup: PixivLookup,
    hostname: string,
    all = false,
): Promise<{ address: unknown; family?: number | undefined }> {
    return new Promise((resolve, reject) => {
        lookup(hostname, { all }, (error, address, family) => {
            if (error) {
                reject(error)
                return
            }
            resolve({ address, family })
        })
    })
}

describe('Pixiv 连接模式', () => {
    it('默认走代理并可切换模式', () => {
        configurePixivConnection('proxy')
        expect(readPixivConnection()).toBe('proxy')
        configurePixivConnection('enhanced')
        expect(readPixivConnection()).toBe('enhanced')
        configurePixivConnection('proxy')
    })

    it('固定地址覆盖 API 与图床域名', async () => {
        expect(resolvePixivFixedAddress('app-api.pixiv.net')).toEqual(fixedAddresses)
        expect(resolvePixivFixedAddress('oauth.secure.pixiv.net')).toEqual(fixedAddresses)
        expect(resolvePixivFixedAddress('accounts.pixiv.net')).toEqual(fixedAddresses)
        expect(resolvePixivFixedAddress('i.pximg.net')).toEqual(imageAddresses)

        const queried: string[] = []
        const fallback: PixivLookup = (hostname, _options, callback) => {
            queried.push(hostname)
            callback(null, '203.0.113.9', 4)
        }
        const lookup = createPixivLookup(fallback)

        const api = await resolveLookup(lookup, 'app-api.pixiv.net')
        expect(api.address).toBe(fixedAddresses[0])
        expect(api.family).toBe(4)
        expect(queried).toEqual([])

        const image = await resolveLookup(lookup, 'i.pximg.net')
        expect(image.address).toBe(imageAddresses[0])
        expect(queried).toEqual([])

        const all = await resolveLookup(lookup, 'app-api.pixiv.net', true)
        expect(all.address).toEqual([{ address: fixedAddresses[0], family: 4 }])
    })

    it('增强连接只替换 DNS：保留 SNI 与证书校验', async () => {
        const lookup = createPixivLookup(() => {})
        const options = createPixivConnectOptions(lookup)
        expect(Object.keys(options)).toEqual(['lookup', 'rejectUnauthorized'])
        expect(options.rejectUnauthorized).toBe(true)
        // 不覆盖 servername：undici 会用请求 URL 的 hostname 发送 SNI。
        expect('servername' in options).toBe(false)

        const first = await getPixivEnhancedDispatcher()
        const second = await getPixivEnhancedDispatcher()
        expect(first).toBe(second)
    })

    it('enhanced 请求失败回退一次直连', async () => {
        let enhancedCalls = 0
        let directCalls = 0
        const fetcher = pixivFetch('enhanced', {
            undiciFetch: (async () => {
                enhancedCalls += 1
                throw new Error('固定地址不可达')
            }) as typeof fetch,
            dispatcher: {},
            directFetch: (async () => {
                directCalls += 1
                return new Response('ok', { status: 200 })
            }) as typeof fetch,
        })

        const response = await fetcher('https://app-api.pixiv.net/v1/illust/detail?illust_id=1')

        expect(response.status).toBe(200)
        expect(enhancedCalls).toBe(1)
        expect(directCalls).toBe(1)
    })

    it('调用方取消时不回退直连', async () => {
        let directCalls = 0
        const fetcher = pixivFetch('enhanced', {
            undiciFetch: (async () => {
                throw new Error('已取消')
            }) as typeof fetch,
            dispatcher: {},
            directFetch: (async () => {
                directCalls += 1
                return new Response('ok')
            }) as typeof fetch,
        })
        const controller = new AbortController()
        controller.abort()

        await expect(
            fetcher('https://app-api.pixiv.net/v1/illust/detail?illust_id=1', {
                signal: controller.signal,
            }),
        ).rejects.toThrow()
        expect(directCalls).toBe(0)
    })

    it('proxy 模式沿用网络模块逻辑', async () => {
        configureNetwork({
            proxyMode: 'none',
            proxyProtocol: 'http',
            proxyHost: '',
            proxyPort: 10808,
            proxyScope: 'all',
            proxyModules: { models: true, pixiv: true, ai: true, updates: true },
        })
        const original = globalThis.fetch
        let calls = 0
        globalThis.fetch = (async () => {
            calls += 1
            return new Response('ok')
        }) as typeof fetch
        try {
            await pixivFetch('proxy')('https://app-api.pixiv.net/')
        } finally {
            globalThis.fetch = original
        }
        expect(calls).toBe(1)
        configurePixivConnection('proxy')
    })

    it('direct 模式使用注入的全局 fetch', async () => {
        let calls = 0
        const fetcher = pixivFetch('direct', {
            directFetch: (async () => {
                calls += 1
                return new Response('ok')
            }) as typeof fetch,
        })
        await fetcher('https://app-api.pixiv.net/')
        expect(calls).toBe(1)
    })
})

describe('Pixiv 连接测试', () => {
    it('拿到 HTTP 响应即视为连通', async () => {
        let clock = 1000
        const result = await probePixivConnection('direct', {
            fetchImpl: (async () => new Response('', { status: 401 })) as typeof fetch,
            now: () => {
                clock += 32
                return clock
            },
        })
        expect(result).toMatchObject({ ok: true, connection: 'direct', error: null })
        expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    })

    it('超时返回连接超时', async () => {
        const hanging: typeof fetch = (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                    reject(init.signal?.reason)
                })
            })
        const result = await probePixivConnection('direct', {
            fetchImpl: hanging,
            timeoutMs: 10,
        })
        expect(result.ok).toBe(false)
        expect(result.connection).toBe('direct')
        expect(result.error).toBe('连接超时')
    })

    it('错误信息不含完整 URL 与令牌', async () => {
        const result = await probePixivConnection('direct', {
            fetchImpl: (async () => {
                throw new Error(
                    '请求 https://app-api.pixiv.net/x?illust_id=1&access_token=SECRET 失败',
                )
            }) as typeof fetch,
        })
        expect(result.ok).toBe(false)
        expect(result.error).not.toContain('SECRET')
        expect(result.error).not.toContain('https://')
        expect(result.error).not.toContain('access_token=')
    })
})
