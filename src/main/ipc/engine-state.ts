import { ipcMain } from 'electron'
import { windowIpcChannels } from '../../renderer/contracts'
import type { MainIpcContext } from './context'

/**
 * 注册引擎连接状态查询 IPC。
 *
 * @param context 主进程实时依赖
 * @returns 无
 */
export function registerEngineStateIpc(context: MainIpcContext): void {
    ipcMain.handle(windowIpcChannels.engineGetState, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        return context.engineState
    })
    ipcMain.handle(windowIpcChannels.engineRestart, async (event) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        return context.restartEngine()
    })
}
