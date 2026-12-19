import type { AssetSummary } from '../../../src/renderer/contracts'
import { describe, expect, it } from 'vitest'
import {
    groupAssetsByAlbum,
    isCrossAlbum,
    resolveSelectedAssets,
    runAlbumBatchGroups,
} from '../../../src/renderer/util/asset-batch.ts'

/**
 * 构造一张资产摘要，只填充被测逻辑用到的字段。
 *
 * @param albumId 相册 id
 * @param seq 资产序号
 * @returns 资产摘要
 */
function asset(albumId: string, seq: number): AssetSummary {
    return {
        id: `${albumId}-${String(seq)}`,
        albumId,
        seq,
        filename: `${String(seq)}.jpg`,
        kind: 'image',
        width: 100,
        height: 100,
        size: 1,
        takenAt: null,
        addedAt: null,
        favorite: false,
        thumbUrl: null,
        originalUrl: null,
        previewUrl: null,
    }
}

describe('resolveSelectedAssets', () => {
    it('空选择返回空结果', () => {
        expect(resolveSelectedAssets([asset('aaaa', 1)], [])).toEqual([])
    })

    it('按列表顺序还原，并忽略不存在的资产 ID', () => {
        const items = [asset('aaaa', 1), asset('aaaa', 2), asset('aaaa', 3)]
        const picked = resolveSelectedAssets(items, ['aaaa-3', 'aaaa-1', 'zzzz-9'])
        expect(picked.map((item) => item.seq)).toEqual([1, 3])
    })

    it('跨相册同序号互不干扰，按资产 ID 分别选中', () => {
        const items = [asset('aaaa', 1), asset('bbbb', 1)]
        const picked = resolveSelectedAssets(items, ['bbbb-1'])
        expect(picked.map((item) => item.id)).toEqual(['bbbb-1'])
    })
})

describe('groupAssetsByAlbum', () => {
    it('按相册拆组并保持首次出现顺序', () => {
        const groups = groupAssetsByAlbum([
            asset('aaaa', 2),
            asset('bbbb', 1),
            asset('aaaa', 5),
            asset('aaaa', 2),
        ])
        expect(groups).toEqual([
            { albumId: 'aaaa', seqs: [2, 5] },
            { albumId: 'bbbb', seqs: [1] },
        ])
    })

    it('空选择没有分组', () => {
        expect(groupAssetsByAlbum([])).toEqual([])
    })
})

describe('isCrossAlbum', () => {
    it('单相册与空选择都不算跨相册', () => {
        expect(isCrossAlbum([])).toBe(false)
        expect(isCrossAlbum([asset('aaaa', 1), asset('aaaa', 2)])).toBe(false)
    })

    it('多个相册判为跨相册', () => {
        expect(isCrossAlbum([asset('aaaa', 1), asset('bbbb', 1)])).toBe(true)
    })
})

describe('runAlbumBatchGroups', () => {
    it('逐组提交并累加影响数量', async () => {
        const calls: { albumId: string; seqs: number[] }[] = []
        const total = await runAlbumBatchGroups(
            [
                { albumId: 'aaaa', seqs: [1, 2] },
                { albumId: 'bbbb', seqs: [7] },
            ],
            (albumId, seqs) => {
                calls.push({ albumId, seqs })
                return Promise.resolve({ affected: seqs.length })
            },
        )
        expect(total).toBe(3)
        expect(calls).toEqual([
            { albumId: 'aaaa', seqs: [1, 2] },
            { albumId: 'bbbb', seqs: [7] },
        ])
    })

    it('跳过空分组', async () => {
        let calls = 0
        const total = await runAlbumBatchGroups(
            [
                { albumId: 'aaaa', seqs: [] },
                { albumId: 'bbbb', seqs: [4] },
            ],
            () => {
                calls += 1
                return Promise.resolve({ affected: 1 })
            },
        )
        expect(calls).toBe(1)
        expect(total).toBe(1)
    })

    it('任一相册失败即中断并抛出', async () => {
        const seen: string[] = []
        await expect(
            runAlbumBatchGroups(
                [
                    { albumId: 'aaaa', seqs: [1] },
                    { albumId: 'bbbb', seqs: [2] },
                    { albumId: 'cccc', seqs: [3] },
                ],
                (albumId) => {
                    seen.push(albumId)
                    if (albumId === 'bbbb') {
                        return Promise.reject(new Error('引擎不可用'))
                    }
                    return Promise.resolve({ affected: 1 })
                },
            ),
        ).rejects.toThrow('引擎不可用')
        expect(seen).toEqual(['aaaa', 'bbbb'])
    })
})
