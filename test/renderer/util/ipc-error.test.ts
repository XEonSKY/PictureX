import { describe, expect, it } from 'vitest'
import { describeIpcError } from '../../../src/renderer/util/ipc-error.ts'

describe('describeIpcError', () => {
    it('剥掉 Electron 的调用包装前缀', () => {
        const error = new Error(
            "Error invoking remote method 'data:migrate': Error: EBUSY: resource busy or locked",
        )
        expect(describeIpcError(error, '兜底')).toBe('EBUSY: resource busy or locked')
    })

    it('保留普通错误文案', () => {
        expect(describeIpcError(new Error('目标目录非法'), '兜底')).toBe('目标目录非法')
    })

    it('字符串异常按原文返回', () => {
        expect(describeIpcError('忙', '兜底')).toBe('忙')
    })

    it('信息为空时退回兜底文案', () => {
        expect(describeIpcError(new Error('   '), '兜底')).toBe('兜底')
        expect(describeIpcError(undefined, '兜底')).toBe('兜底')
        expect(
            describeIpcError(new Error("Error invoking remote method 'x': Error: "), '兜底'),
        ).toBe('兜底')
    })
})
