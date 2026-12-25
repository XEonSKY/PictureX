import { afterEach, describe, expect, it } from 'vitest'
import type { KernelRequest } from '../../../../src/renderer/contracts'
import { pageQuerySchema } from '../../../../src/renderer/contracts'
import {
    assetPageSize,
    listAssets,
    listLibraryAssets,
} from '../../../../src/renderer/util/api/assets'

/** 采集到的请求信封，用于断言查询参数。 */
const envelopes: KernelRequest[] = []

/**
 * 安装最小渲染层桥接：记录发出的请求并返回空分页。
 *
 * @returns 无
 */
function installBridge(): void {
    envelopes.length = 0
    ;(globalThis as { window?: unknown }).window = {
        picturex: {
            engine: {
                invoke: async (envelope: KernelRequest) => {
                    envelopes.push(envelope)
                    return { ok: true, data: { items: [], nextCursor: null, total: 0 } }
                },
            },
        },
    }
}

afterEach(() => {
    delete (globalThis as { window?: unknown }).window
})

describe('assetPageSize', () => {
    it('落在契约允许的分页上限内', () => {
        const parsed = pageQuerySchema.safeParse({ limit: assetPageSize })
        expect(parsed.success).toBe(true)
        expect(parsed.success ? parsed.data.limit : 0).toBe(200)
    })
})

describe('标签筛选参数透传', () => {
    it('全局图库列表把 tagId 写进查询参数', async () => {
        installBridge()
        await listLibraryAssets({ tagId: 'tag-a' })
        expect(envelopes).toHaveLength(1)
        expect(envelopes[0]?.command).toBe('listLibraryAssets')
        expect(envelopes[0]?.query['tagId']).toBe('tag-a')
    })

    it('相册资产列表把 tagId 与其余过滤条件一起透传', async () => {
        installBridge()
        await listAssets('album-a', { tagId: 'tag-b', favorite: true, search: '天空' })
        expect(envelopes).toHaveLength(1)
        expect(envelopes[0]?.command).toBe('listAssets')
        expect(envelopes[0]?.params).toEqual({ albumId: 'album-a' })
        expect(envelopes[0]?.query['tagId']).toBe('tag-b')
        expect(envelopes[0]?.query['favorite']).toBe('true')
        expect(envelopes[0]?.query['search']).toBe('天空')
    })

    it('未指定标签时不写 tagId', async () => {
        installBridge()
        await listLibraryAssets()
        expect(envelopes[0]?.query['tagId']).toBeUndefined()
    })
})
