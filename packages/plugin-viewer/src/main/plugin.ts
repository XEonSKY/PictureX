import { ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { windowIpcChannels } from '@picturex/contracts'
import type { PluginDefinition } from '@picturex/runtime'
import { applyStandaloneViewerAssociation } from './association'
import { registerViewerIpc } from './ipc'
import type { ViewerController } from './controller'

/** 独立查看器插件依赖。 */
export interface ViewerPluginOptions {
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
 * 创建独立查看器插件。
 *
 * 启用时注册文件关联与查看器 IPC；关闭时跳过，设置页也会隐藏对应分类。
 * 卸载时撤销关联、移除 IPC 处理器并关闭全部查看器窗口。
 *
 * @param options 插件依赖
 * @returns 插件定义
 */
export function createViewerPlugin(options: ViewerPluginOptions): PluginDefinition {
    return {
        id: 'viewer',
        name: '独立查看器',
        description: '图片文件关联与独立查看器窗口',
        plugin: {
            inject: ['pxConfig', 'pxLogger'],
            apply(ctx) {
                const enabled = ctx.pxConfig.get('viewer.enabled')
                // IPC 始终注册：开关只控制文件关联与渲染层入口。
                // 运行期打开开关时不再依赖插件重新装配，避免出现「没有处理器」。
                registerViewerIpc(options)
                if (enabled) {
                    applyStandaloneViewerAssociation(true, ctx.pxLogger.warn)
                    ctx.pxLogger.info('Standalone viewer enabled')
                } else {
                    ctx.pxLogger.info('Standalone viewer disabled')
                }
                ctx.effect(() => () => {
                    applyStandaloneViewerAssociation(false, ctx.pxLogger.warn)
                    ipcMain.removeHandler(windowIpcChannels.viewerGetState)
                    ipcMain.removeHandler(windowIpcChannels.viewerOpenPaths)
                    ipcMain.removeHandler(windowIpcChannels.viewerStep)
                    options.controller.closeAll()
                })
            },
        },
    }
}
