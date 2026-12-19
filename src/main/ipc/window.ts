import { BrowserWindow, ipcMain } from 'electron'
import { windowIpcChannels } from '../../renderer/contracts'
import { enginePortChannels } from '../../renderer/contracts/window-api'
import type { MainIpcContext } from './context'

/**
 * 注册无边框窗口控制与引擎端口握手 IPC。
 *
 * @param context 主进程实时依赖
 * @returns 无
 */
export function registerWindowIpc(context: MainIpcContext): void {
    ipcMain.on(enginePortChannels.request, (event) => {
        context.handleEnginePortRequest(event)
    })

    ipcMain.handle(windowIpcChannels.windowMinimize, (event) => {
        context.windowFrom(event)?.minimize()
    })

    ipcMain.handle(windowIpcChannels.windowToggleMaximize, (event) => {
        const window = context.windowFrom(event)
        if (!window) {
            return false
        }
        if (window.isMaximized()) {
            window.unmaximize()
        } else {
            window.maximize()
        }
        return window.isMaximized()
    })

    ipcMain.handle(windowIpcChannels.windowClose, (event) => {
        context.windowFrom(event)?.close()
    })

    ipcMain.handle(windowIpcChannels.windowGetState, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const window = BrowserWindow.fromWebContents(event.sender)
        return window ? context.windowStateOf(window) : null
    })

    ipcMain.handle(windowIpcChannels.windowIsMaximized, (event) => {
        return context.windowFrom(event)?.isMaximized() ?? false
    })

    ipcMain.handle(windowIpcChannels.windowSetFullscreen, (event) => {
        const window = context.windowFrom(event)
        if (!window) {
            return false
        }
        const next = !window.isFullScreen()
        window.setFullScreen(next)
        return next
    })

    ipcMain.handle(windowIpcChannels.windowIsFullscreen, (event) => {
        return context.windowFrom(event)?.isFullScreen() ?? false
    })
}
