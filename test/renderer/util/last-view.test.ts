import { describe, expect, it } from 'vitest'
import {
    readLastView,
    saveLastView,
    type ViewStorage,
} from '../../../src/renderer/util/last-view.ts'
import type { ShellView } from '../../../src/renderer/util/navigation.ts'

function memoryStorage(initial?: string): ViewStorage & { value: string | null } {
    return {
        value: initial ?? null,
        getItem() {
            return this.value
        },
        setItem(_key, value) {
            this.value = value
        },
    }
}

const isView = (value: string): value is ShellView =>
    value === 'dashboard' || value === 'albums' || value === 'settings'

describe('上次视图恢复', () => {
    it('读取合法视图，非法/缺失时回退 dashboard', () => {
        expect(readLastView(memoryStorage('settings'), isView)).toBe('settings')
        expect(readLastView(memoryStorage('unknown'), isView)).toBe('dashboard')
        expect(readLastView(memoryStorage(), isView)).toBe('dashboard')
    })

    it('只保存合法视图，存储异常不抛出', () => {
        const storage = memoryStorage()
        saveLastView(storage, 'albums', isView)
        expect(readLastView(storage, isView)).toBe('albums')
        storage.setItem = () => {
            throw new Error('quota')
        }
        expect(() => saveLastView(storage, 'settings', isView)).not.toThrow()
    })
})
