import { describe, expect, it } from 'vitest'
import { isSameAppUrl } from '../../../src/main/util/app-url.ts'

describe('isSameAppUrl', () => {
    it('接受同源同路径的地址', () => {
        expect(isSameAppUrl('app://shell', 'app://shell')).toBe(true)
        expect(isSameAppUrl('app://shell?viewer=1', 'app://shell')).toBe(true)
        expect(isSameAppUrl('http://localhost:5173/', 'http://localhost:5173')).toBe(true)
        expect(isSameAppUrl('http://localhost:5173/src/main.ts', 'http://localhost:5173')).toBe(
            true,
        )
    })

    it('拒绝前缀相同但主机不同的地址', () => {
        expect(isSameAppUrl('http://localhost:5173@evil.com/', 'http://localhost:5173')).toBe(false)
        expect(isSameAppUrl('http://localhost:51730/', 'http://localhost:5173')).toBe(false)
        expect(isSameAppUrl('https://localhost:5173/', 'http://localhost:5173')).toBe(false)
        expect(isSameAppUrl('app://shell.evil.com', 'app://shell')).toBe(false)
    })

    it('拒绝其他路径前缀与非法地址', () => {
        expect(isSameAppUrl('app://shell/other', 'app://shell/only')).toBe(false)
        expect(isSameAppUrl('not a url', 'app://shell')).toBe(false)
    })
})
