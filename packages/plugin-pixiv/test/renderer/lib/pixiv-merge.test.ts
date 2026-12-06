import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '@picturex/contracts'
import { mergePixivPages } from '../../../src/renderer/lib/pixiv-merge'

/**
 * 构造测试资产。
 *
 * @param seq 序号
 * @param filename 文件名
 * @returns 资产摘要
 */
function asset(seq: number, filename: string): AssetSummary {
    return { id: 'a' + String(seq), albumId: 'aaaaaaaaaaaa', seq, filename } as AssetSummary
}

describe('mergePixivPages', () => {
    it('同一作品的多页合并到首张，普通文件保持原样', () => {
        const merged = mergePixivPages([
            asset(1, '12345678_p0.jpg'),
            asset(2, 'cover.jpg'),
            asset(3, '12345678_p1.jpg'),
            asset(4, '12345678_p2.jpg'),
        ])
        expect(merged.map((item) => item.seq)).toEqual([1, 2])
        expect(merged[0]?.pageCount).toBe(3)
        expect(merged[0]?.pageAssets?.map((item) => item.seq)).toEqual([1, 3, 4])
        expect(merged[1]?.pageCount).toBeUndefined()
    })

    it('单页 Pixiv 不挂合并字段', () => {
        const merged = mergePixivPages([asset(1, '87654321_p0.jpg')])
        expect(merged[0]?.pageCount).toBeUndefined()
        expect(merged[0]?.pageAssets).toBeUndefined()
    })
})
