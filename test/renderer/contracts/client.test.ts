import { describe, expect, it } from 'vitest'
import { buildQuery, buildQueryObject } from '../../../src/renderer/contracts/client'

describe('buildQueryObject', () => {
    it('丢弃空值，数组按逗号连接', () => {
        expect(
            buildQueryObject({
                limit: '200',
                cursor: undefined,
                search: '',
                tagIds: ['a', 'b'],
                offset: '40',
            }),
        ).toEqual({ limit: '200', tagIds: 'a,b', offset: '40' })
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
                offset: '40',
            }),
        ).toBe('?limit=200&tagIds=a%2Cb&offset=40')
    })

    it('没有有效参数时返回空串', () => {
        expect(buildQuery({ a: undefined, b: '' })).toBe('')
        expect(buildQuery()).toBe('')
    })
})
