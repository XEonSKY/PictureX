import { describe, expect, it } from 'vitest'
import {
    isAllowedExternalUrl,
    normalizeExternalUrl,
} from '../../../src/renderer/contracts/external-link'

describe('外部链接白名单', () => {
    it('只放行白名单主机的 https 地址', () => {
        expect(isAllowedExternalUrl('https://www.pixiv.net/artworks/123')).toBe(true)
        expect(isAllowedExternalUrl('https://pixiv.net/member.php?id=1')).toBe(true)
        expect(isAllowedExternalUrl('https://picturex.xeonsky.com/')).toBe(true)
        expect(isAllowedExternalUrl('https://www.electronjs.org/')).toBe(true)
        expect(
            isAllowedExternalUrl(
                'https://github.com/XEonSKY/PictureX?tab=Apache-2.0-1-ov-file#Apache-2.0-1-ov-file',
            ),
        ).toBe(true)
        // 主机名大小写不敏感。
        expect(isAllowedExternalUrl('https://WWW.PIXIV.NET/')).toBe(true)
    })

    it('拒绝非 https 与非白名单主机', () => {
        expect(isAllowedExternalUrl('http://www.pixiv.net/artworks/123')).toBe(false)
        expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false)
        expect(isAllowedExternalUrl('data:text/html,<script>alert(1)</script>')).toBe(false)
        expect(isAllowedExternalUrl('https://evil.example/artworks/123')).toBe(false)
        // 伪装成子域名与账号信息都不算白名单主机。
        expect(isAllowedExternalUrl('https://www.pixiv.net.evil.example/')).toBe(false)
        expect(isAllowedExternalUrl('https://user@www.pixiv.net/')).toBe(false)
        expect(isAllowedExternalUrl('https://www.pixiv.net:8443/')).toBe(false)
        expect(isAllowedExternalUrl('')).toBe(false)
        expect(isAllowedExternalUrl('not a url')).toBe(false)
    })

    it('规范化后返回绝对地址', () => {
        expect(normalizeExternalUrl('https://www.pixiv.net/artworks/1')).toBe(
            'https://www.pixiv.net/artworks/1',
        )
        expect(normalizeExternalUrl('http://www.pixiv.net/')).toBeNull()
    })
})
