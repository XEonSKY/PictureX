import type { Context, PluginDefinition } from '@picturex/runtime'

/** 主进程能力插件参数。 */
export interface MainPluginOptions {
    /** 插件标识 */
    readonly id: string
    /** 展示名称 */
    readonly name: string
    /** 功能说明 */
    readonly description?: string
    /** 初始化逻辑；在依赖服务就绪后同步执行 */
    readonly setup: (ctx: Context) => void
}

/**
 * 创建主进程能力插件。
 *
 * 主进程的窗口、协议、IPC、托盘等能力按职责拆成插件，
 * 插件只通过上下文服务通信，生命周期由 Cordis 宿主统一管理。
 *
 * @param options 插件参数
 * @returns 插件定义
 */
export function createMainPlugin(options: MainPluginOptions): PluginDefinition {
    return {
        id: options.id,
        name: options.name,
        ...(options.description === undefined ? {} : { description: options.description }),
        mandatory: true,
        plugin: {
            inject: ['pxLogger'],
            apply: options.setup,
        },
    }
}
