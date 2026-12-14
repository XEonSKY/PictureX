import type { Context, PluginDefinition } from '@picturex/runtime'

/** 路由插件参数。 */
export interface RoutePluginOptions {
    /** 插件标识，全局唯一 */
    readonly id: string
    /** 展示名称 */
    readonly name: string
    /** 功能说明 */
    readonly description?: string
    /** 路由注册回调 */
    readonly register: () => void
}

/**
 * 创建路由注册插件。
 *
 * 插件只负责把模块路由注册到引擎路由表，生命周期与引擎进程一致。
 *
 * @param options 插件参数
 * @returns 插件定义
 */
export function createRoutePlugin(options: RoutePluginOptions): PluginDefinition {
    return {
        id: options.id,
        name: options.name,
        description: options.description,
        mandatory: true,
        plugin: {
            inject: ['pxLogger'],
            apply: (ctx: Context) => {
                options.register()
                ctx.pxLogger.info(`路由模块已加载：${options.name}`)
            },
        },
    }
}
