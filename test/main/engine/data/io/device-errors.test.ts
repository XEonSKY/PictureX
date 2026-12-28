import { describe, expect, it } from 'vitest'
import {
    classifyIoFailure,
    isDeviceUnavailableFailure,
    isImmediateRetryableFailure,
    offlineRetryDelayMs,
    withIoTimeout,
} from '../../../../../src/main/data/io/device-errors.ts'

/**
 * 构造带系统错误码的异常。
 *
 * @param code 错误码
 * @returns 异常
 */
function errorWithCode(code: string): Error & { code: string } {
    return Object.assign(new Error(code), { code })
}

describe('I/O 失败分类与离线退避', () => {
    it('离线/超时归为设备不可用，需快速失败并退避', () => {
        expect(classifyIoFailure(errorWithCode('ENODEV'))).toBe('offline')
        expect(classifyIoFailure(errorWithCode('EHOSTUNREACH'))).toBe('offline')
        expect(classifyIoFailure(errorWithCode('ETIMEDOUT'))).toBe('timeout')
        expect(isDeviceUnavailableFailure(errorWithCode('ENETUNREACH'))).toBe(true)
        expect(isDeviceUnavailableFailure(errorWithCode('ETIMEDOUT'))).toBe(true)
        expect(isImmediateRetryableFailure(errorWithCode('ENODEV'))).toBe(false)
        expect(isImmediateRetryableFailure(errorWithCode('ETIMEDOUT'))).toBe(false)
    })

    it('缺失/忙/未知可立即重试，权限错误不归类为可重试', () => {
        expect(classifyIoFailure(errorWithCode('ENOENT'))).toBe('missing')
        expect(classifyIoFailure(errorWithCode('EBUSY'))).toBe('busy')
        expect(classifyIoFailure(errorWithCode('EACCES'))).toBe('permission')
        expect(classifyIoFailure(new Error('无错误码'))).toBe('unknown')
        expect(isImmediateRetryableFailure(errorWithCode('ENOENT'))).toBe(true)
        expect(isImmediateRetryableFailure(errorWithCode('EACCES'))).toBe(false)
    })

    it('退避延迟指数增长并封顶', () => {
        expect(offlineRetryDelayMs(1, 1000, 10_000)).toBe(1000)
        expect(offlineRetryDelayMs(2, 1000, 10_000)).toBe(2000)
        expect(offlineRetryDelayMs(3, 1000, 10_000)).toBe(4000)
        expect(offlineRetryDelayMs(10, 1000, 10_000)).toBe(10_000)
        expect(offlineRetryDelayMs(0, 1000, 10_000)).toBe(1000)
    })
})

describe('I/O 超时包装', () => {
    it('在时限内完成时返回原结果，超时转为 ETIMEDOUT', async () => {
        await expect(withIoTimeout(Promise.resolve(42), 50)).resolves.toBe(42)
        const hanging = new Promise<never>(() => undefined)
        await expect(withIoTimeout(hanging, 10, '读取')).rejects.toMatchObject({
            code: 'ETIMEDOUT',
        })
        await expect(withIoTimeout(Promise.resolve('ok'), 0)).resolves.toBe('ok')
    })
})
