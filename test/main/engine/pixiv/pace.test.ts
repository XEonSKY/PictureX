import { describe, expect, it } from 'vitest'
import { pixivPaceProfile } from '../../../../src/main/engine/pixiv/pace.ts'

describe('同步节奏档位', () => {
    it('三档参数依次加快', () => {
        const gentle = pixivPaceProfile('gentle')
        const balanced = pixivPaceProfile('balanced')
        const fast = pixivPaceProfile('fast')
        expect(gentle.minIntervalMs).toBeGreaterThan(balanced.minIntervalMs)
        expect(balanced.minIntervalMs).toBeGreaterThan(fast.minIntervalMs)
        expect(gentle.lanes).toBeLessThan(balanced.lanes)
        expect(balanced.lanes).toBeLessThan(fast.lanes)
        // 抖动必须小于基础间隔：否则实际节奏会被抖动吞掉，档位失去意义。
        for (const profile of [gentle, balanced, fast]) {
            expect(profile.jitterMs).toBeLessThanOrEqual(profile.minIntervalMs)
        }
    })

    it('未知值回落到均衡档', () => {
        expect(pixivPaceProfile(undefined)).toEqual(pixivPaceProfile('balanced'))
        expect(pixivPaceProfile('turbo')).toEqual(pixivPaceProfile('balanced'))
        expect(pixivPaceProfile(null)).toEqual(pixivPaceProfile('balanced'))
    })
})
