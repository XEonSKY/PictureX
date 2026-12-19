import { describe, expect, it } from 'vitest'
import { buildPath, buildQuery } from '../../../src/renderer/contracts/client.ts'
import { listAssetsRoute } from '../../../src/renderer/contracts/routes.ts'

describe('buildPath', () => {
    it('替换路径参数并编码', () => {
        expect(
            buildPath({ path: '/albums/:albumId/assets/:seq' }, { albumId: 'a b', seq: 3 }),
        ).toBe('/albums/a%20b/assets/3')
        expect(buildPath(listAssetsRoute, { albumId: '0a1b2c3d4e5f' })).toBe(
            '/albums/0a1b2c3d4e5f/assets',
        )
    })

    it('缺少参数时报错', () => {
        expect(() => buildPath({ path: '/albums/:albumId/assets' }, {})).toThrow('缺少路由参数')
    })
})

describe('buildQuery', () => {
    it('丢弃空值，数组按逗号连接', () => {
        expect(
            buildQuery({
                limit: '200',
                cursor: undefined,
                search: '',
                tagIds: ['a', 'b'],
                semantic: 'true',
            }),
        ).toBe('?limit=200&tagIds=a%2Cb&semantic=true')
    })

    it('没有有效参数时返回空串', () => {
        expect(buildQuery({ a: undefined, b: '' })).toBe('')
        expect(buildQuery()).toBe('')
    })
})
