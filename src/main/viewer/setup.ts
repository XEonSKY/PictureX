import { ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { windowIpcChannels } from '../../renderer/contracts'
import { applyStandaloneViewerAssociation } from './association'
import { registerViewerIpc } from './ipc'
import type { ViewerController } from './controller'

/** 独立查看器装配依赖。 */
export interface ViewerSetupOptions {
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

/** 独立查看器注册所需的宿主能力。 */
export interface ViewerSetupContext {
    /** 告警日志（文件关联失败时上报，不阻断启动） */
    readonly warn: (message: string, meta?: unknown) => void
}

/**
 * 注册独立查看器能力。
 *
 * 独立查看器为常驻内置功能：启动时注册 IPC 与文件关联，退出时撤销。
 *
 * @param options 查看器装配依赖
 * @param context 宿主注入的日志
 * @returns 释放函数
 */
export function setupStandaloneViewer(
    options: ViewerSetupOptions,
    context: ViewerSetupContext,
): () => void {
    const { warn } = context
    registerViewerIpc(options)
    // 关联写入改异步：不阻塞主进程事件循环，失败已在内部记日志。
    void applyStandaloneViewerAssociation(true, warn)
    return () => {
        // 退出路径异步撤销关联；IPC 处理器与窗口关闭同步执行，不依赖关联结果。
        void applyStandaloneViewerAssociation(false, warn)
        ipcMain.removeHandler(windowIpcChannels.viewerGetState)
        ipcMain.removeHandler(windowIpcChannels.viewerOpenPaths)
        ipcMain.removeAllListeners(windowIpcChannels.viewerRegisterPaths)
        ipcMain.removeHandler(windowIpcChannels.viewerStep)
        options.controller.closeAll()
    }
}
