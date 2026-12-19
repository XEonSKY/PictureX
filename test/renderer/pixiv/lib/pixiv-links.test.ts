import { describe, expect, it } from 'vitest'
import { spotlightArticleUrl } from '../../../../src/renderer/pixiv/lib/pixiv-links.ts'

/**
 * 构造特辑条目。
 *
 * @param id 特辑 ID
 * @param articleUrl 上游地址
 * @returns 条目
 */
function item(id: string, articleUrl: string): { id: string; articleUrl: string } {
    return { id, articleUrl }
}

describe('spotlightArticleUrl', () => {
    it('完整 https 地址原样保留', () => {
        expect(spotlightArticleUrl(item('1', 'https://www.pixiv.net/spotlight/1'))).toBe(
            'https://www.pixiv.net/spotlight/1',
        )
    })

    it('相对路径按 pixiv.net 补全，http 升级为 https', () => {
        expect(spotlightArticleUrl(item('2', '/spotlight/2'))).toBe(
            'https://www.pixiv.net/spotlight/2',
        )
        expect(spotlightArticleUrl(item('3', 'http://www.pixiv.net/spotlight/3'))).toBe(
            'https://www.pixiv.net/spotlight/3',
        )
    })

    it('地址缺失时用 ID 兜底，两者都没有时返回 null', () => {
        expect(spotlightArticleUrl(item('4', ''))).toBe('https://www.pixiv.net/spotlight/4')
        expect(spotlightArticleUrl(item('', ''))).toBeNull()
    })
})
