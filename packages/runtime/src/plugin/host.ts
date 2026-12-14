import { Context, type Component, type Fiber } from 'cordis'
import type { ConfigStore } from '../config/store'
import {
    ConfigService,
    LoggerService,
    PluginRegistryService,
    consoleLogger,
    type HostLogger,
    type PluginInfo,
} from './services'
import { runtimeLogger } from '../logger'

/** 一个可装载的插件定义。 */
export interface PluginDefinition {
    /** 插件标识，全局唯一 */
    readonly id: string
    /** 展示名称 */
    readonly name: string
    /** 功能说明 */
    readonly description?: string
    /** 是否必需：失败时中断宿主启动 */
    readonly mandatory?: boolean
    /** Cordis 插件实现 */
    readonly plugin: Component
    /** 插件配置 */
    readonly config?: unknown
}

/** 插件宿主创建参数。 */
export interface PluginHostOptions {
    /** 分组配置存储 */
    readonly config: ConfigStore
    /** 日志实现 */
    readonly logger?: HostLogger
    /** 启动时装载的插件 */
    readonly plugins?: readonly PluginDefinition[]
}

/** 插件宿主。 */
export interface PluginHost {
    /** Cordis 根上下文；未启动时为 null */
    readonly ctx: Context | null
    /**
     * 启动宿主并装载排队的插件。
     *
     * @returns 启动完成
     */
    start(): Promise<void>
    /**
     * 装载插件；宿主未启动时先排队。
     *
     * @param definition 插件定义
     * @returns 装载完成
     */
    use(definition: PluginDefinition): Promise<void>
    /**
     * 读取已装载插件的定义。
     *
     * @param id 插件标识
     * @returns 已装载时返回定义，否则 undefined
     */
    get(id: string): PluginDefinition | undefined
    /**
     * 是否已装载该插件。
     *
     * @param id 插件标识
     * @returns 已装载时为 true
     */
    has(id: string): boolean
    /**
     * 卸载单个插件并释放其注册项。
     *
     * 数据表与用户设置不会被删除，仅释放运行时资源。
     *
     * @param id 插件标识
     * @returns 确实卸载时为 true
     */
    remove(id: string): Promise<boolean>
    /**
     * 列出已登记插件。
     *
     * @returns 插件信息
     */
    list(): readonly PluginInfo[]
    /**
     * 卸载全部插件并释放上下文。
     *
     * @returns 卸载完成
     */
    dispose(): Promise<void>
}

/**
 * 创建 Cordis 插件宿主。
 *
 * 宿主只负责上下文、配置、日志与插件注册表等基础设施；
 * 业务能力由插件提供，插件之间只通过 `ctx` 通信。
 *
 * @param options 创建参数
 * @returns 插件宿主
 */
export function createPluginHost(options: PluginHostOptions): PluginHost {
    let ctx: Context | null = null
    let starting: Promise<void> | null = null
    let disposed = false
    const queue: PluginDefinition[] = [...(options.plugins ?? [])]
    const definitions = new Map<string, PluginDefinition>()
    const fibers = new Map<string, Fiber>()

    /**
     * 实际装载一个插件并记录状态。
     *
     * @param definition 插件定义
     * @returns 装载完成
     */
    async function apply(definition: PluginDefinition): Promise<void> {
        if (!ctx) {
            queue.push(definition)
            return
        }
        if (fibers.has(definition.id)) {
            return
        }
        const registry = ctx.pxPlugins
        registry.register({
            id: definition.id,
            name: definition.name,
            ...(definition.description === undefined
                ? {}
                : { description: definition.description }),
            status: 'pending',
        })
        try {
            // Cordis 4 的 Fiber 是 thenable：直接 await 会丢掉 Fiber 引用，先取引用再等待装载完成。
            const fiber = ctx.use(definition.plugin, definition.config)
            await fiber
            definitions.set(definition.id, definition)
            fibers.set(definition.id, fiber)
            registry.mark(definition.id, 'active')
            ctx.pxLogger.info(`Plugin loaded: ${definition.name}`)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            registry.mark(definition.id, 'failed', message)
            if (definition.mandatory) {
                throw error
            }
            ctx.pxLogger.error(`Plugin failed to load: ${definition.name}`, error)
        }
    }

    return {
        get ctx() {
            return ctx
        },
        async start(): Promise<void> {
            if (disposed) {
                throw new Error('插件宿主已释放，不能再次启动')
            }
            if (starting) {
                await starting
                return
            }
            starting = (async () => {
                const root = new Context()
                ctx = root
                await root.use(LoggerService, options.logger ?? consoleLogger)
                await root.use(ConfigService, options.config)
                await root.use(PluginRegistryService)
                for (const definition of queue.splice(0)) {
                    await apply(definition)
                }
            })()
            await starting
        },
        async use(definition: PluginDefinition): Promise<void> {
            if (disposed) {
                throw new Error('插件宿主已释放，不能装载插件')
            }
            if (!ctx) {
                queue.push(definition)
                return
            }
            await apply(definition)
        },
        get(id) {
            return definitions.get(id)
        },
        has(id) {
            return fibers.has(id)
        },
        async remove(id): Promise<boolean> {
            if (!ctx) {
                const index = queue.findIndex((definition) => definition.id === id)
                if (index < 0) {
                    return false
                }
                queue.splice(index, 1)
                return true
            }
            const fiber = fibers.get(id)
            if (!fiber) {
                return false
            }
            fibers.delete(id)
            const definition = definitions.get(id)
            definitions.delete(id)
            try {
                await fiber.dispose()
            } catch (error) {
                runtimeLogger.warn('Plugin dispose failed', { error })
            }
            ctx.pxPlugins.mark(id, 'disabled')
            if (definition) {
                ctx.pxLogger.info(`Plugin unloaded: ${definition.name}`)
            }
            return true
        },
        list(): readonly PluginInfo[] {
            return ctx?.pxPlugins.list() ?? []
        },
        async dispose(): Promise<void> {
            if (disposed) {
                return
            }
            disposed = true
            for (const id of [...fibers.keys()].reverse()) {
                const fiber = fibers.get(id)
                if (!fiber) {
                    continue
                }
                try {
                    await fiber.dispose()
                } catch (error) {
                    runtimeLogger.warn('Plugin dispose failed', { error })
                }
            }
            fibers.clear()
            definitions.clear()
            if (ctx) {
                try {
                    await ctx.fiber.dispose()
                } catch (error) {
                    runtimeLogger.warn('Plugin root context dispose failed', { error })
                }
                ctx = null
            }
        },
    }
}
