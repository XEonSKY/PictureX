import { describe, expect, it } from 'vitest'
import { thumbPackRevision } from '../../../../../../src/main/engine/data/media/thumbs/gc.ts'

describe('thumbPackRevision', () => {
    it('pack 缺失时返回 missing', () => {
        expect(thumbPackRevision(null)).toBe('missing')
    })

    it('大小或 mtime 变化时版本键变化', () => {
        expect(thumbPackRevision({ size: 100, mtimeMs: 1 })).not.toBe(
            thumbPackRevision({ size: 100, mtimeMs: 2 }),
        )
        expect(thumbPackRevision({ size: 100, mtimeMs: 1 })).not.toBe(
            thumbPackRevision({ size: 101, mtimeMs: 1 }),
        )
    })

    it('相同物理状态得到相同版本键', () => {
        expect(thumbPackRevision({ size: 8, mtimeMs: 12 })).toBe(
            thumbPackRevision({ size: 8, mtimeMs: 12 }),
        )
    })
})
