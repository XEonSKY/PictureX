import { describe, expect, it, vi } from 'vitest'
import { nowSeconds, resetNowSecondsCache } from '../../../../src/main/data/util/time.ts'
import {
    isPathInside,
    normalizePathForCompare,
} from '../../../../src/main/data/util/path-safety.ts'

describe('热路径时间与路径规范化', () => {
    it('同一秒内复用整秒时间，跨秒后刷新', () => {
        resetNowSecondsCache()
        const spy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_100)
        expect(nowSeconds()).toBe(1_700_000_000)
        spy.mockReturnValue(1_700_000_000_900)
        expect(nowSeconds()).toBe(1_700_000_000)
        spy.mockReturnValue(1_700_000_001_050)
        expect(nowSeconds()).toBe(1_700_000_001)
        spy.mockRestore()
        resetNowSecondsCache()
    })

    it('Windows 比较键忽略大小写，POSIX 分支保留大小写', () => {
        expect(normalizePathForCompare('C:\\Photos\\A.JPG', true)).toBe(
            normalizePathForCompare('c:\\photos\\a.jpg', true),
        )
        expect(normalizePathForCompare('/Photos/A.JPG', false)).not.toBe(
            normalizePathForCompare('/photos/a.jpg', false),
        )
        expect(isPathInside('C:\\Photos', 'c:\\photos\\sub\\a.jpg')).toBe(
            process.platform === 'win32',
        )
        expect(isPathInside('/Photos', '/photos/a.jpg')).toBe(process.platform === 'win32')
    })
})
