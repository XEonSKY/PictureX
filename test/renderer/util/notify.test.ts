import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    clearNotifications,
    dismissNotify,
    notifications,
    notifyError,
    notifyInfo,
    notifySuccess,
} from '../../../src/renderer/util/notify.ts'

beforeEach(() => {
    vi.useFakeTimers()
    // 该用例在 node 环境运行，notify 内部用 window.setTimeout 排定消失时间。
    vi.stubGlobal('window', globalThis)
    clearNotifications()
})

afterEach(() => {
    clearNotifications()
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

describe('通知自动消失', () => {
    it('错误通知不会自动消失', () => {
        const id = notifyError('导入失败')

        vi.advanceTimersByTime(60_000)

        // 错误必须由用户确认，超时后仍在列表中。
        expect(notifications.value.some((entry) => entry.id === id)).toBe(true)
    })

    it('成功与信息通知仍按时消失', () => {
        const ok = notifySuccess('已保存')
        const info = notifyInfo('提示')

        vi.advanceTimersByTime(7_000)

        expect(notifications.value.some((entry) => entry.id === ok)).toBe(false)
        expect(notifications.value.some((entry) => entry.id === info)).toBe(false)
    })

    it('同键错误更新后依旧不自动消失', () => {
        const first = notifyError('第一次失败', { key: 'import' })
        const second = notifyError('第二次失败', { key: 'import' })
        expect(second).toBe(first)

        vi.advanceTimersByTime(60_000)

        const remaining = notifications.value.filter((entry) => entry.id === first)
        expect(remaining).toHaveLength(1)
        expect(remaining[0]?.message).toBe('第二次失败')
    })

    it('手动关闭错误通知有效', () => {
        const id = notifyError('磁盘已满')
        dismissNotify(id)
        expect(notifications.value.some((entry) => entry.id === id)).toBe(false)
    })
})
