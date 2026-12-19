import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestEnvelope } from '../../../../src/renderer/contracts'
import {
    exportPixivData,
    getPixivOverview,
    getPixivWork,
    listPixivAuthors,
    listPixivTags,
    listPixivWorks,
    loginPixiv,
    searchPixivWorks,
    setPixivConnection,
    testPixivConnection,
} from '../../../../src/renderer/pixiv/api/pixiv'

/** 捕获渲染层发给引擎的请求。 */
const invoke = vi.fn()

/**
 * 构造成功的响应信封。
 *
 * @param data 响应数据
 * @returns 响应信封
 */
function okResponse(data: unknown): { ok: true; data: unknown } {
    return { ok: true, data }
}

/**
 * 读取第 n 次引擎调用的请求信封。
 *
 * @param index 调用序号
 * @returns 请求信封
 */
function envelopeAt(index: number): RequestEnvelope {
    return invoke.mock.calls[index]?.[0] as RequestEnvelope
}

beforeEach(() => {
    invoke.mockReset()
    invoke.mockResolvedValue(okResponse({}))
    vi.stubGlobal('window', { picturex: { engine: { invoke } } })
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('Pixiv 连接接口', () => {
    it('登录请求携带所选连接方式', async () => {
        await loginPixiv('token-abcdefgh', 'enhanced')
        const envelope = envelopeAt(0)
        expect(envelope.method).toBe('POST')
        expect(envelope.path).toBe('/pixiv/login')
        expect(envelope.body).toEqual({ refreshToken: 'token-abcdefgh', connection: 'enhanced' })
    })

    it('未指定连接方式时登录请求不写入 connection', async () => {
        await loginPixiv('token-abcdefgh')
        expect(envelopeAt(0).body).toEqual({ refreshToken: 'token-abcdefgh' })
    })

    it('切换连接方式走 PATCH /pixiv/connection', async () => {
        await setPixivConnection('direct')
        const envelope = envelopeAt(0)
        expect(envelope.method).toBe('PATCH')
        expect(envelope.path).toBe('/pixiv/connection')
        expect(envelope.body).toEqual({ connection: 'direct' })
    })

    it('连接测试走 POST /pixiv/connection-test 并解包结果', async () => {
        const result = { ok: true, connection: 'proxy', latencyMs: 42, error: null }
        invoke.mockResolvedValue(okResponse(result))
        await expect(testPixivConnection('proxy')).resolves.toEqual(result)
        const envelope = envelopeAt(0)
        expect(envelope.method).toBe('POST')
        expect(envelope.path).toBe('/pixiv/connection-test')
        expect(envelope.body).toEqual({ connection: 'proxy' })
    })

    it('引擎失败时抛出带错误码的异常', async () => {
        invoke.mockResolvedValue({ ok: false, error: { code: 'network', message: '连接失败' } })
        await expect(setPixivConnection('direct')).rejects.toMatchObject({ code: 'network' })
    })
})

describe('Pixiv 本地作品接口', () => {
    it('作品列表把筛选与排序写进查询串', async () => {
        invoke.mockResolvedValue(okResponse({ items: [], nextCursor: null }))
        await listPixivWorks({
            cursor: 'c1',
            search: '黄昏',
            authorId: '42',
            tag: '风景',
            sort: 'pages',
            direction: 'asc',
            localOnly: true,
            offset: 5,
        })
        const envelope = envelopeAt(0)
        expect(envelope.method).toBe('GET')
        expect(envelope.path).toBe('/pixiv/works')
        expect(envelope.query).toMatchObject({
            cursor: 'c1',
            search: '黄昏',
            authorId: '42',
            tag: '风景',
            sort: 'pages',
            direction: 'asc',
            localOnly: 'true',
            offset: '5',
        })
    })

    it('作品列表在无筛选时只写单页数量', async () => {
        invoke.mockResolvedValue(okResponse({ items: [], nextCursor: null }))
        await listPixivWorks()
        expect(envelopeAt(0).query).toEqual({ limit: '60' })
    })

    it('作品详情按作品号取值', async () => {
        invoke.mockResolvedValue(okResponse({ illustId: '123', pages: [] }))
        await expect(getPixivWork('123')).resolves.toMatchObject({ illustId: '123' })
        expect(envelopeAt(0).path).toBe('/pixiv/works/123')
    })

    it('作者与标签聚合走各自路由并支持 offset 跳转', async () => {
        invoke.mockResolvedValue(okResponse({ items: [], nextCursor: null }))
        await listPixivAuthors({ cursor: 'a1', offset: 120 })
        await listPixivTags({ offset: 240 })
        expect(envelopeAt(0).path).toBe('/pixiv/authors')
        expect(envelopeAt(0).query['cursor']).toBe('a1')
        expect(envelopeAt(0).query['offset']).toBe('120')
        expect(envelopeAt(1).path).toBe('/pixiv/tags')
        expect(envelopeAt(1).query['offset']).toBe('240')
    })

    it('总览走 GET /pixiv/overview 并解包本地/全部计数', async () => {
        const result = {
            works: { local: 2, total: 4 },
            authors: { local: 1, total: 3 },
            tags: { local: 1, total: 2 },
        }
        invoke.mockResolvedValue(okResponse(result))
        await expect(getPixivOverview()).resolves.toEqual(result)
        expect(envelopeAt(0).method).toBe('GET')
        expect(envelopeAt(0).path).toBe('/pixiv/overview')
    })

    it('导出走 POST /pixiv/export 并解包统计', async () => {
        const result = { path: 'E:/tmp/out', works: 3, authors: 2, tags: 5, bytes: 2048 }
        invoke.mockResolvedValue(okResponse(result))
        await expect(exportPixivData()).resolves.toEqual(result)
        expect(envelopeAt(0).method).toBe('POST')
        expect(envelopeAt(0).path).toBe('/pixiv/export')
    })

    it('在线搜索带上关键词、排序与游标', async () => {
        invoke.mockResolvedValue(okResponse({ items: [], nextCursor: null }))
        await searchPixivWorks({ word: ' 風景 ', sort: 'popular', limit: 24, cursor: '48' })
        const envelope = envelopeAt(0)
        expect(envelope.method).toBe('GET')
        expect(envelope.path).toBe('/pixiv/search')
        expect(envelope.query).toEqual({
            word: '風景',
            sort: 'popular',
            target: 'tags',
            limit: '24',
            cursor: '48',
        })
    })

    it('在线搜索省略排序时按新到旧', async () => {
        invoke.mockResolvedValue(okResponse({ items: [], nextCursor: null }))
        await searchPixivWorks({ word: 'cat' })
        expect(envelopeAt(0).query).toEqual({
            word: 'cat',
            sort: 'new',
            target: 'tags',
            limit: '30',
        })
    })
})
