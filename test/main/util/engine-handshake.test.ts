import { describe, expect, it } from 'vitest'
import { shouldDeliverEnginePort } from '../../../src/main/util/engine-handshake.ts'

describe('shouldDeliverEnginePort', () => {
    it('请求、窗口与就绪三者齐备时交付', () => {
        expect(
            shouldDeliverEnginePort({ engineState: 'ready', requested: true, hasWindow: true }),
        ).toBe(true)
    })

    it('引擎未就绪时保留请求', () => {
        for (const engineState of ['connecting', 'restarting', 'unavailable'] as const) {
            expect(shouldDeliverEnginePort({ engineState, requested: true, hasWindow: true })).toBe(
                false,
            )
        }
    })

    it('渲染层未请求或窗口已销毁时不交付', () => {
        expect(
            shouldDeliverEnginePort({ engineState: 'ready', requested: false, hasWindow: true }),
        ).toBe(false)
        expect(
            shouldDeliverEnginePort({ engineState: 'ready', requested: true, hasWindow: false }),
        ).toBe(false)
    })
})
