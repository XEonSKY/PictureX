import { describe, expect, it } from 'vitest'
import {
    formatClock,
    frameBucketAt,
    pointerRatio,
    toPercent,
} from '../../../../src/renderer/util/video/time.ts'

describe('视频时间格式化', () => {
    it('把毫秒截断到秒并按分钟/小时展开', () => {
        expect(formatClock(0)).toBe('0:00')
        expect(formatClock(999)).toBe('0:00')
        expect(formatClock(1000)).toBe('0:01')
        expect(formatClock(59_999)).toBe('0:59')
        expect(formatClock(60_000)).toBe('1:00')
        expect(formatClock(61_500)).toBe('1:01')
        expect(formatClock(3_600_000)).toBe('1:00:00')
        expect(formatClock(3_661_000)).toBe('1:01:01')
        expect(formatClock(36_000_000)).toBe('10:00:00')
    })

    it('非法或非正数回退 0:00', () => {
        expect(formatClock(-1)).toBe('0:00')
        expect(formatClock(Number.NaN)).toBe('0:00')
        expect(formatClock(Number.POSITIVE_INFINITY)).toBe('0:00')
    })
})

describe('播放进度换算', () => {
    it('按毫秒比例换算成 0~100 并夹紧', () => {
        expect(toPercent(0, 10_000)).toBe(0)
        expect(toPercent(5000, 10_000)).toBe(50)
        expect(toPercent(10_000, 10_000)).toBe(100)
        expect(toPercent(15_000, 10_000)).toBe(100)
        expect(toPercent(-2500, 10_000)).toBe(0)
    })

    it('时长未知或非法时返回 0', () => {
        expect(toPercent(1000, 0)).toBe(0)
        expect(toPercent(1000, -1)).toBe(0)
        expect(toPercent(1000, Number.NaN)).toBe(0)
        expect(toPercent(Number.NaN, 1000)).toBe(0)
    })
})

describe('悬停时间桶', () => {
    it('按桶粒度向下取整，边界值落在后一桶', () => {
        expect(frameBucketAt(0, 10_000, 1000)).toBe(0)
        expect(frameBucketAt(0.049, 10_000, 1000)).toBe(0)
        expect(frameBucketAt(0.05, 10_000, 1000)).toBe(0)
        expect(frameBucketAt(0.1, 10_000, 1000)).toBe(1)
        expect(frameBucketAt(0.5, 10_000, 1000)).toBe(5)
        expect(frameBucketAt(0.999, 10_000, 1000)).toBe(9)
    })

    it('比例夹紧到 0~1，避免拖动越界时请求不存在的桶', () => {
        expect(frameBucketAt(1, 10_000, 1000)).toBe(10)
        expect(frameBucketAt(1.4, 10_000, 1000)).toBe(10)
        expect(frameBucketAt(-0.4, 10_000, 1000)).toBe(0)
    })

    it('时长或桶粒度非法时回退 0', () => {
        expect(frameBucketAt(0.5, 0, 1000)).toBe(0)
        expect(frameBucketAt(0.5, Number.NaN, 1000)).toBe(0)
        expect(frameBucketAt(0.5, 10_000, 0)).toBe(0)
        expect(frameBucketAt(Number.NaN, 10_000, 1000)).toBe(0)
    })
})

describe('进度条指针换算', () => {
    it('按进度条矩形换算 0~1 比例', () => {
        expect(pointerRatio(100, 100, 200)).toBe(0)
        expect(pointerRatio(200, 100, 200)).toBe(0.5)
        expect(pointerRatio(300, 100, 200)).toBe(1)
        expect(pointerRatio(350, 100, 200)).toBe(1)
        expect(pointerRatio(50, 100, 200)).toBe(0)
    })

    it('宽度非法时返回 0', () => {
        expect(pointerRatio(200, 100, 0)).toBe(0)
        expect(pointerRatio(200, 100, -10)).toBe(0)
        expect(pointerRatio(Number.NaN, 100, 200)).toBe(0)
    })
})
