import { describe, expect, it } from 'vitest'
import { createFailureThrottle } from '../../../../../src/main/engine/data/net/log-throttle.ts'

describe('createFailureThrottle', () => {
    it('同一键在窗口内只放行一次，窗口过期后重新放行', () => {
        const throttle = createFailureThrottle(60_000)
        expect(throttle.shouldLog('i.pximg.net', 0)).toBe(true)
        expect(throttle.shouldLog('i.pximg.net', 30_000)).toBe(false)
        expect(throttle.shouldLog('i.pximg.net', 61_000)).toBe(true)
    })

    it('不同主机分别计数', () => {
        const throttle = createFailureThrottle(60_000)
        expect(throttle.shouldLog('a.pximg.net', 0)).toBe(true)
        expect(throttle.shouldLog('b.pximg.net', 0)).toBe(true)
    })
})
