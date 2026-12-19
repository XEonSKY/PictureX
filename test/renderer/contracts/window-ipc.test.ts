import { describe, expect, it } from 'vitest'
import { windowIpcChannels } from '../../../src/renderer/contracts/window-ipc.ts'

describe('windowIpcChannels', () => {
    it('通道名唯一且都有命名空间前缀', () => {
        const names = Object.values(windowIpcChannels)
        expect(new Set(names).size).toBe(names.length)
        for (const name of names) {
            expect(name).toMatch(/^[a-z]+:[a-z-]+$/)
        }
    })
})
