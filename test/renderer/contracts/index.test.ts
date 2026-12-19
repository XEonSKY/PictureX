import { describe, expect, it } from 'vitest'
import { fail, ok } from '../../../src/renderer/contracts/index.ts'

describe('响应信封', () => {
    it('构造成功响应', () => {
        expect(ok({ value: 1 })).toEqual({ ok: true, data: { value: 1 } })
    })

    it('构造失败响应', () => {
        expect(fail('NOT_FOUND', 'missing')).toEqual({
            ok: false,
            error: { code: 'NOT_FOUND', message: 'missing' },
        })
    })

    it('保留诊断信息', () => {
        expect(fail('BAD_REQUEST', 'invalid', { field: 'id' })).toEqual({
            ok: false,
            error: { code: 'BAD_REQUEST', message: 'invalid', details: { field: 'id' } },
        })
    })
})
