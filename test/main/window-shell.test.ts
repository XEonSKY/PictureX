import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

vi.mock('electron', () => ({
    app: { isPackaged: false },
    BrowserWindow: class {},
    dialog: {},
    nativeTheme: { shouldUseDarkColors: true },
    screen: {},
    session: { fromPartition: vi.fn() },
}))

import {
    broadcastWindowState,
    supportsWindowMaterial,
    windowStateOf,
} from '../../src/main/window-shell.ts'

/** 构造模拟窗口。 */
function fakeWindow(state: {
    maximized?: boolean
    minimized?: boolean
    fullscreen?: boolean
    focused?: boolean
    destroyed?: boolean
}) {
    const send = vi.fn()
    return {
        send,
        window: {
            isMaximized: () => state.maximized ?? false,
            isMinimized: () => state.minimized ?? false,
            isFullScreen: () => state.fullscreen ?? false,
            isFocused: () => state.focused ?? false,
            isDestroyed: () => state.destroyed ?? false,
            webContents: { send },
        } as unknown as BrowserWindow,
    }
}

describe('window-shell 纯函数', () => {
    it('windowStateOf 读取四态快照', () => {
        const { window } = fakeWindow({ maximized: true, focused: true })
        expect(windowStateOf(window)).toEqual({
            maximized: true,
            minimized: false,
            fullscreen: false,
            focused: true,
        })
    })

    it('broadcastWindowState 广播状态与最大化标记；销毁窗口跳过', () => {
        const { window, send } = fakeWindow({ maximized: true })
        broadcastWindowState(window)
        expect(send).toHaveBeenNthCalledWith(1, 'window:state-changed', {
            maximized: true,
            minimized: false,
            fullscreen: false,
            focused: false,
        })
        expect(send).toHaveBeenNthCalledWith(2, 'window:maximized-changed', true)

        const destroyed = fakeWindow({ destroyed: true })
        broadcastWindowState(destroyed.window)
        expect(destroyed.send).not.toHaveBeenCalled()
    })

    it('macOS 始终支持窗口材质', () => {
        expect(supportsWindowMaterial(true)).toBe(true)
    })
})
