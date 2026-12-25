import { describe, expect, it } from 'vitest'
import { duplicateModes, readDuplicateMode } from '../../../../../src/main/kernel-helpers.ts'

describe('导入重复策略契约', () => {
    it('四态取值固定且非法值回落 auto', () => {
        expect([...duplicateModes]).toEqual(['auto', 'overwrite', 'skip', 'coexist'])
        for (const mode of duplicateModes) {
            expect(readDuplicateMode(mode)).toBe(mode)
        }
        expect(readDuplicateMode(undefined)).toBe('auto')
        expect(readDuplicateMode('merge')).toBe('auto')
        expect(readDuplicateMode(1)).toBe('auto')
    })
})
