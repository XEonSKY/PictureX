import { ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { windowIpcChannels, windowIpcPayloads } from '../../renderer/contracts'
import type { ViewerController } from './controller'
import { mainLogger } from '../util/logger'
import { AppError } from '../../renderer/contracts'
import { pickKnownViewerPaths, rememberViewerPaths } from './path-registry'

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

    // 拖放解析出的路径由 preload 登记：渲染层给的路径本身不可信，
    // 登记一次才能区分「用户刚拖进来的」与「凭空拼出来的」。
    ipcMain.on(windowIpcChannels.viewerRegisterPaths, (event, payload: unknown) => {
        if (!isTrustedSender(event) || !Array.isArray(payload)) {
            return
        }
        const paths = payload.filter(
            (item): item is string => typeof item === 'string' && item.length > 0,
        )
        if (paths.length === 0) {
            return
        }
        rememberViewerPaths(paths.slice(0, 200))
    })

    ipcMain.handle(windowIpcChannels.viewerOpenPaths, (event, payload: unknown) => {
        if (!isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.viewerOpenPaths].safeParse(payload)
        if (!parsed.success) {
            throw new Error('投放路径非法')
        }
        // 路径来源票据（SEC-08）：只放行主进程登记过的路径——对话框选择、拖放投放、
        // 系统文件关联都是用户明确给过的；渲染层自行拼出的绝对路径一律拒绝。
        const allowed = pickKnownViewerPaths(parsed.data)
        if (allowed.length !== parsed.data.length) {
            mainLogger.warn(
                `viewer: 拒绝 ${String(parsed.data.length - allowed.length)} 个未登记的媒体路径`,
            )
        }
        if (allowed.length === 0) {
            throw new AppError('BAD_REQUEST', '媒体路径未授权')
        }
        return controller.drop(event, allowed)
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
