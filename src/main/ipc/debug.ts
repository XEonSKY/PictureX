import { app, ipcMain } from 'electron'
import { AppError, windowIpcChannels, windowIpcPayloads } from '../../renderer/contracts'
import { readDebugApiStatus } from '../debug'
import type { MainIpcContext } from './context'

/**
 * 注册开发者模式与调试 API IPC。
 *
 * @param context 主进程实时依赖
 * @returns 无
 */
export function registerDebugIpc(context: MainIpcContext): void {
    ipcMain.handle(windowIpcChannels.debugStatus, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        return readDebugApiStatus()
    })

    ipcMain.handle(windowIpcChannels.debugApply, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.debugApply].safeParse(payload)
        if (!parsed.success) {
            throw new Error('开发者选项非法')
        }
        const settings = parsed.data
        if (settings.debugApiPort !== null) {
            // 调试端口只在显式开启开发者模式且非安装版时可用，避免渲染层被动拉起监听。
            if (!settings.developerMode || app.isPackaged) {
                throw new Error('调试端口仅限开发版手动开启')
            }
        }
        const forced = context.getForcedDeveloperSettings()
        context.applyDeveloperSettings({
            developerMode: forced.developerMode ?? settings.developerMode,
            debugApiPort:
                forced.debugApiPort === undefined ? settings.debugApiPort : forced.debugApiPort,
        })
    })
}
