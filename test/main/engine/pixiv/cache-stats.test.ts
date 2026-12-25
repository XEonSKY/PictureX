import { describe, expect, it } from 'vitest'
import type { PixivCachePartition } from '../../../../src/renderer/contracts'
import {
    PIXIV_CACHE_STATS_TTL_MS,
    createPixivCacheStatsReader,
    type PixivCacheSizes,
} from '../../../../src/main/domain/pixiv/storage.ts'

/** 测试分区顺序。 */
const PARTITIONS: PixivCachePartition[] = ['thumb', 'large', 'avatar', 'cover', 'original']

/**
 * 构造缓存尺寸。
 *
 * @param thumbBytes thumb 分区字节数
 * @returns 全分区尺寸
 */
function sizes(thumbBytes: number): PixivCacheSizes {
    const bytes = {} as Record<PixivCachePartition, number>
    const files = {} as Record<PixivCachePartition, number>
    for (const partition of PARTITIONS) {
        bytes[partition] = 0
        files[partition] = 0
    }
    bytes.thumb = thumbBytes
    files.thumb = thumbBytes === 0 ? 0 : 1
    bytes.cover = 5
    files.cover = 1
    return { bytes, files }
}

describe('createPixivCacheStatsReader', () => {
    it('TTL 内复用同一份统计，合计等于各分区之和', async () => {
        let calls = 0
        const reader = createPixivCacheStatsReader({
            measure: async () => {
                calls += 1
                return sizes(10)
            },
            now: () => 1000,
        })
        const first = await reader.read()
        expect(calls).toBe(1)
        expect(first.totalBytes).toBe(15)
        expect(first.measuredAt).toBe(1000)
        expect(await reader.read()).toBe(first)
        expect(calls).toBe(1)
    })

    it('超过 TTL 后重新测量并更新统计', async () => {
        let now = 0
        let calls = 0
        let thumbBytes = 10
        const reader = createPixivCacheStatsReader({
            measure: async () => {
                calls += 1
                return sizes(thumbBytes)
            },
            now: () => now,
        })
        expect((await reader.read()).totalBytes).toBe(15)
        thumbBytes = 20
        now = PIXIV_CACHE_STATS_TTL_MS - 1
        expect((await reader.read()).totalBytes).toBe(15)
        expect(calls).toBe(1)
        now = PIXIV_CACHE_STATS_TTL_MS
        const refreshed = await reader.read()
        expect(refreshed.totalBytes).toBe(25)
        expect(refreshed.measuredAt).toBe(PIXIV_CACHE_STATS_TTL_MS)
        expect(calls).toBe(2)
    })

    it('主动失效后立即重新测量', async () => {
        let calls = 0
        const reader = createPixivCacheStatsReader({
            measure: async () => {
                calls += 1
                return sizes(calls)
            },
            now: () => 0,
        })
        expect((await reader.read()).totalBytes).toBe(6)
        reader.invalidate()
        expect((await reader.read()).totalBytes).toBe(7)
        expect(calls).toBe(2)
    })
})
