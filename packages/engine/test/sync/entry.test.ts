import { describe, expect, it } from 'vitest'
import * as engine from '../../src/index.ts'

/** 未接线同步 API 名称，用于锁定公共入口边界。 */
const experimentalNames = [
    'appendJournalRecords',
    'applyJournalRecords',
    'acquireCompactionLease',
    'compactAlbum',
    'createHlcClock',
    'createSnapshot',
    'loadSnapshot',
    'readJournal',
]

describe('同步内核边界', () => {
    it('未接线的同步 API 不从包公共入口导出', () => {
        for (const name of experimentalNames) {
            expect(name in engine).toBe(false)
        }
    })
})
