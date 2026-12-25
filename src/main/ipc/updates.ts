import { ipcMain } from 'electron'
import { AppError, windowIpcChannels } from '../../renderer/contracts'
import { checkForUpdatesForUi, getUpdateStatus, tryInstallDownloadedUpdate } from '../updates'
import type { MainIpcContext } from './context'

/**
 * 注册更新状态、检查与安装 IPC。
 *
 * @param context 主进程实时依赖
 * @returns 无
 */
export function registerUpdatesIpc(context: MainIpcContext): void {
    ipcMain.handle(windowIpcChannels.updatesGetStatus, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        return getUpdateStatus()
    })

    ipcMain.handle(windowIpcChannels.updatesCheck, async (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        return checkForUpdatesForUi()
    })

    ipcMain.handle(windowIpcChannels.updatesInstall, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        return tryInstallDownloadedUpdate()
    })
}
