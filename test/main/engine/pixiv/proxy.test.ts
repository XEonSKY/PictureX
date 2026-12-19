import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    configureNetwork,
    describeProxy,
    resolveProxy,
} from '../../../../src/main/engine/data/net/proxy.ts'
import {
    configurePixivConnection,
    pixivFetch,
} from '../../../../src/main/engine/pixiv/pixiv-connection.ts'
import { PixivClient } from '../../../../src/main/engine/pixiv/client.ts'

/** 全部模块都开代理的网络设置。 */
const allModules = { models: true, pixiv: true, ai: true, updates: true }

/**
 * 构造一份网络设置。
 *
 * @param overrides 覆盖字段
 * @returns 网络设置
 */
function settings(
    overrides: Partial<{
        proxyMode: 'system' | 'global' | 'none'
        proxyProtocol: 'http' | 'https'
        proxyHost: string
        proxyPort: number
        proxyScope: 'all' | 'modules'
        proxyModules: typeof allModules
    }> = {},
) {
    return {
        proxyMode: 'global' as const,
        proxyProtocol: 'http' as const,
        proxyHost: '127.0.0.1',
        proxyPort: 7890,
        proxyScope: 'all' as const,
        proxyModules: allModules,
        ...overrides,
    }
}

afterEach(() => {
    configureNetwork(settings({ proxyMode: 'none' }))
    configurePixivConnection('proxy')
    vi.unstubAllGlobals()
})

describe('Pixiv 代理解析', () => {
    it('global 模式返回设置里的代理地址', () => {
        configureNetwork(settings())
        expect(resolveProxy('pixiv')).toBe('http://127.0.0.1:7890')
        expect(describeProxy('pixiv')).toBe('http://127.0.0.1:7890')
    })

    it('global 模式但地址为空时视为直连', () => {
        configureNetwork(settings({ proxyHost: '   ' }))
        expect(resolveProxy('pixiv')).toBeNull()
        expect(describeProxy('pixiv')).toBe('direct')
    })

    it('modules 范围下 pixiv 关闭时直连，打开时走代理', () => {
        configureNetwork(
            settings({ proxyScope: 'modules', proxyModules: { ...allModules, pixiv: false } }),
        )
        expect(resolveProxy('pixiv')).toBeNull()
        configureNetwork(settings({ proxyScope: 'modules' }))
        expect(resolveProxy('pixiv')).toBe('http://127.0.0.1:7890')
    })

    it('none 模式一律直连', () => {
        configureNetwork(settings({ proxyMode: 'none' }))
        expect(resolveProxy('pixiv')).toBeNull()
    })

    it('system 模式沿用环境变量代理', () => {
        const original = process.env['HTTPS_PROXY']
        process.env['HTTPS_PROXY'] = 'http://10.0.0.2:8080'
        try {
            configureNetwork(settings({ proxyMode: 'system', proxyHost: '' }))
            expect(resolveProxy('pixiv')).toBe('http://10.0.0.2:8080')
        } finally {
            if (original === undefined) {
                delete process.env['HTTPS_PROXY']
            } else {
                process.env['HTTPS_PROXY'] = original
            }
        }
    })
})

describe('Pixiv 客户端确实走模块化请求', () => {
    it('未注入 fetch 时经由 moduleFetch 落到当前模块 fetch', async () => {
        configureNetwork(settings({ proxyMode: 'none' }))
        configurePixivConnection('proxy')
        const calls: string[] = []
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: string | URL | Request) => {
                calls.push(String(input))
                return new Response(
                    JSON.stringify({
                        illust: {
                            id: '123',
                            title: '海边',
                            user: { id: '7', name: '画师' },
                            page_count: 1,
                            image_urls: { square_medium: 'https://img/sq.jpg' },
                            tags: [],
                        },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                )
            }),
        )

        const client = new PixivClient({ accessToken: 'token', minIntervalMs: 0 })
        const detail = await client.illustDetail('123')

        expect(detail.id).toBe('123')
        expect(calls).toHaveLength(1)
        expect(calls[0]).toContain('https://app-api.pixiv.net/v1/illust/detail')
    })

    it('注入 fetch 工厂时客户端调用工厂而不是裸 fetch', async () => {
        const injected = vi.fn(async () => new Response('{}', { status: 200 }))
        const factory = vi.fn(() => injected as unknown as typeof fetch)
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchFactory: factory,
        })
        await client.illustDetail('456').catch(() => null)

        expect(factory).toHaveBeenCalledTimes(1)
        expect(injected).toHaveBeenCalledTimes(1)
    })

    it('代理模式返回的是模块化 fetch，而不是全局 fetch', () => {
        configureNetwork(settings())
        configurePixivConnection('proxy')
        const fetcher = pixivFetch('proxy')
        const original = globalThis.fetch
        try {
            expect(fetcher).not.toBe(original)
        } finally {
            globalThis.fetch = original
        }
    })
})
