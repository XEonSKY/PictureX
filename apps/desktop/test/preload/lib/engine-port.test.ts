import { describe, expect, it } from 'vitest'
import {
    shouldDropEnginePort,
    shouldRequestEnginePort,
} from '../../../src/preload/lib/engine-port.ts'

describe('shouldRequestEnginePort', () => {
    it('仅在就绪且没有端口与在途请求时发起握手', () => {
        expect(shouldRequestEnginePort({ state: 'ready', hasPort: false, requested: false })).toBe(
            true,
        )
    })

    it('引擎未就绪时不请求', () => {
        for (const state of ['connecting', 'restarting', 'unavailable'] as const) {
            expect(shouldRequestEnginePort({ state, hasPort: false, requested: false })).toBe(false)
        }
    })

    it('已有端口或在途请求时不重复请求', () => {
        expect(shouldRequestEnginePort({ state: 'ready', hasPort: true, requested: false })).toBe(
            false,
        )
        expect(shouldRequestEnginePort({ state: 'ready', hasPort: false, requested: true })).toBe(
            false,
        )
    })
})

describe('shouldDropEnginePort', () => {
    it('重启与不可用时释放端口', () => {
        expect(shouldDropEnginePort('restarting')).toBe(true)
        expect(shouldDropEnginePort('unavailable')).toBe(true)
    })

    it('连接中与就绪时保留端口', () => {
        expect(shouldDropEnginePort('connecting')).toBe(false)
        expect(shouldDropEnginePort('ready')).toBe(false)
    })
})
