import { ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { windowIpcChannels, windowIpcPayloads } from '@picturex/contracts'
import type { ViewerController } from './controller'

/** 查看器 IPC 注册依赖。 */
export interface ViewerIpcOptions {
    /** 查看器控制器 */
    readonly controller: ViewerController
    /**
     * 校验 IPC 是否来自受信任的主框架。
     *
     * @param event IPC 事件
     * @returns 是否允许处理
     */
    readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean
}

/**
 * 注册查看器状态查询、拖拽投放与翻页 IPC。
 *
 * @param options 注册依赖
 * @returns 无
 */
export function registerViewerIpc(options: ViewerIpcOptions): void {
    const { controller, isTrustedSender } = options

    ipcMain.handle(windowIpcChannels.viewerGetState, (event) => {
        if (!isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const entry = controller.entryFrom(event.sender)
        return entry ? controller.stateOf(entry) : null
    })

    ipcMain.handle(windowIpcChannels.viewerOpenPaths, (event, payload: unknown) => {
        if (!isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.viewerOpenPaths].safeParse(payload)
        if (!parsed.success) {
            throw new Error('投放路径非法')
        }
        return controller.drop(event, parsed.data)
    })

    ipcMain.handle(windowIpcChannels.viewerStep, (event, payload: unknown) => {
        if (!isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.viewerStep].safeParse(payload)
        if (!parsed.success) {
            throw new Error('翻页方向非法')
        }
        const entry = controller.entryFrom(event.sender)
        return entry ? controller.step(entry, parsed.data.delta) : null
    })
}
