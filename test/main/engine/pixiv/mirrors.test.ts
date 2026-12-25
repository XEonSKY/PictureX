import { describe, expect, it } from 'vitest'
import { pixivImageCandidates } from '../../../../src/main/domain/pixiv/mirrors.ts'

const official =
    'https://i.pximg.net/c/540x540_70/img-master/img/2024/01/02/03/04/05/12345678_p0_master1200.jpg'

describe('pixivImageCandidates', () => {
    it('未配置自定义图床时只返回官方地址', () => {
        expect(pixivImageCandidates(official)).toEqual([official])
    })

    it('纯域名替换主机名并保留路径', () => {
        expect(pixivImageCandidates(official, 'i.pixiv.re')).toEqual([
            'https://i.pixiv.re/c/540x540_70/img-master/img/2024/01/02/03/04/05/12345678_p0_master1200.jpg',
            official,
        ])
    })

    it('https 前缀拼接到原图路径，官方地址仍作兜底', () => {
        expect(pixivImageCandidates(official, 'https://proxy.example.com')).toEqual([
            'https://proxy.example.com/c/540x540_70/img-master/img/2024/01/02/03/04/05/12345678_p0_master1200.jpg',
            official,
        ])
    })

    it('非法或非 https 配置会被忽略', () => {
        expect(pixivImageCandidates(official, 'not a host')).toEqual([official])
        expect(pixivImageCandidates(official, 'http://mirror.example.com')).toEqual([official])
    })

    it('非 pximg 地址原样返回', () => {
        const url = 'https://example.com/image.jpg'
        expect(pixivImageCandidates(url, 'i.pixiv.re')).toEqual([url])
    })
})
