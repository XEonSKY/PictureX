import * as Vue from 'vue'
import { hasPluginPermission } from '@picturex/contracts'
import type {
    EngineEvent,
    PluginManifest,
    PluginPermissions,
    RequestMethod,
    RouteHandler,
    RouteSchema,
} from '@picturex/contracts'
import type { RendererPluginContribution } from '@picturex/plugin-api'

export * from 'vue'
export * from '@xeonsky/app-ui'

/**
 * Vue 命名空间作为默认导出。
 *
 * `vue` 的 ESM 入口没有默认导出，外部插件写 `import Vue from 'vue'` 会在运行时
 * 拿到 undefined；这里把命名空间本身作为默认导出，让两种写法都能用。
 */
export { Vue as default }

export type {
    EnginePluginContext,
    ExternalEnginePlugin,
    RendererAlbumBadgeContribution,
    RendererAlbumPanelContribution,
    RendererAssetBadgeContribution,
    RendererAssetGroupContribution,
    RendererAssetMenuContribution,
    RendererBatchActionContribution,
    RendererDashboardShortcutContribution,
    RendererDashboardStatContribution,
    RendererPanelContext,
    RendererPluginContribution,
    RendererSettingsPanelContribution,
    RendererStoragePanelContribution,
    RendererStorageSegmentContribution,
    RendererViewContribution,
    RendererViewerPanelContribution,
    RendererViewerPanelPageContribution,
} from '@picturex/plugin-api'

export {
    PLUGIN_API_VERSION,
    hasPluginPermission,
    pluginEnginePermissions,
    pluginIdSchema,
    pluginInstallBodySchema,
    pluginListSchema,
    pluginManifestSchema,
    pluginParamsSchema,
    pluginPermissionsSchema,
    pluginSourceSchema,
    pluginStatusSchema,
    pluginSummarySchema,
    pluginNetworkPermissionPrefix,
    pluginRendererPermissions,
    pluginToggleBodySchema,
    pluginUninstallBodySchema,
} from '@picturex/contracts'

export type {
    PluginInstallBody,
    PluginInstallSource,
    PluginList,
    PluginManifest,
    PluginPermissions,
    PluginSource,
    PluginStatus,
    PluginSummary,
} from '@picturex/contracts'

/** 可释放资源。 */
export interface Disposable {
    /**
     * 释放资源；重复调用应当安全。
     *
     * @returns 无
     */
    dispose(): void | Promise<void>
}

/**
 * 资源集合：插件把路由、监听、定时器统一登记进来，卸载时一次性释放。
 */
export class DisposableStore implements Disposable {
    private readonly items: Disposable[] = []
    private disposed = false

    /** 是否已释放。 */
    get isDisposed(): boolean {
        return this.disposed
    }

    /**
     * 登记一个可释放资源；已释放时立即执行它的 dispose。
     *
     * @param item 可释放资源
     * @returns 原样返回，便于链式使用
     */
    add<T extends Disposable>(item: T): T {
        if (this.disposed) {
            void item.dispose()
            return item
        }
        this.items.push(item)
        return item
    }

    /**
     * 释放全部资源；单个释放失败不会中断其余资源。
     *
     * @returns 无
     */
    async dispose(): Promise<void> {
        if (this.disposed) {
            return
        }
        this.disposed = true
        while (this.items.length > 0) {
            const item = this.items.pop()
            if (!item) {
                continue
            }
            try {
                await item.dispose()
            } catch {
                // 单个插件资源释放失败不应影响宿主卸载其余资源。
            }
        }
    }
}

/** 插件日志接口。 */
export interface PluginLogger {
    /** 调试日志 */
    debug(message: string, meta?: unknown): void
    /** 普通日志 */
    info(message: string, meta?: unknown): void
    /** 警告日志 */
    warn(message: string, meta?: unknown): void
    /** 错误日志 */
    error(message: string, meta?: unknown): void
}

/** 插件路由注册器：路径会自动加上插件命名空间。 */
export interface PluginRouteRegistrar {
    /** 注册 GET 路由 */
    get(route: RouteSchema, handler: RouteHandler<RouteSchema>): Disposable
    /** 注册 POST 路由 */
    post(route: RouteSchema, handler: RouteHandler<RouteSchema>): Disposable
    /** 注册 PATCH 路由 */
    patch(route: RouteSchema, handler: RouteHandler<RouteSchema>): Disposable
    /** 注册 PUT 路由 */
    put(route: RouteSchema, handler: RouteHandler<RouteSchema>): Disposable
    /** 注册 DELETE 路由 */
    delete(route: RouteSchema, handler: RouteHandler<RouteSchema>): Disposable
}

/** 插件作用域存储：只落在插件自己的数据目录。 */
export interface PluginStorage {
    /** 插件数据目录绝对路径 */
    readonly dir: string
    /**
     * 读取一个 JSON 值。
     *
     * @param key 键名
     * @returns 存储值；不存在时为 undefined
     */
    get<T = unknown>(key: string): T | undefined
    /**
     * 写入一个 JSON 值。
     *
     * @param key 键名
     * @param value 值
     * @returns 无
     */
    set(key: string, value: unknown): void
    /**
     * 删除一个键。
     *
     * @param key 键名
     * @returns 是否确实删除
     */
    delete(key: string): boolean
}

/** 插件网络能力：只允许 manifest 声明的域名。 */
export interface PluginNetwork {
    /**
     * 发起受限的 fetch。
     *
     * @param input 地址
     * @param init 请求配置
     * @returns 响应
     */
    fetch(input: string | URL, init?: RequestInit): Promise<Response>
}

/** 插件任务登记器。 */
export interface PluginTaskRegistrar {
    /**
     * 登记插件自有任务类型的重启逻辑。
     *
     * @param type 任务类型
     * @param launcher 重启函数
     * @returns 注销函数
     */
    register(type: string, launcher: (task: unknown) => void): Disposable
}

/** 插件服务注册表：插件之间通过具名服务协作，不直接 import 对方模块。 */
export interface PluginServices {
    /**
     * 注册一个具名服务；插件卸载时自动注销。
     *
     * @param name 服务名
     * @param value 服务实现
     * @returns 注销句柄
     */
    provide(name: string, value: unknown): Disposable
    /**
     * 读取其它插件提供的服务。
     *
     * @param name 服务名
     * @returns 服务实现；未注册时为 undefined
     */
    get<T = unknown>(name: string): T | undefined
    /**
     * 判断服务是否已注册。
     *
     * @param name 服务名
     * @returns 是否已注册
     */
    has(name: string): boolean
    /**
     * 列出已注册的服务名，便于诊断依赖是否就绪。
     *
     * @returns 服务名列表
     */
    list(): string[]
}

/** 引擎侧外部插件宿主：插件只通过它接触宿主能力。 */
export interface EnginePluginHost {
    /** 插件标识 */
    readonly id: string
    /** 插件 manifest */
    readonly manifest: PluginManifest
    /** 插件数据目录绝对路径 */
    readonly dataDir: string
    /** 日志 */
    readonly logger: PluginLogger
    /** 作用域存储 */
    readonly storage: PluginStorage
    /** 受限网络 */
    readonly net: PluginNetwork
    /** 命名空间路由 */
    readonly routes: PluginRouteRegistrar
    /** 任务重启登记 */
    readonly tasks: PluginTaskRegistrar
    /** 跨插件服务 */
    readonly services: PluginServices
    /** 插件设置读写 */
    readonly settings: {
        /** 读取设置；不存在时返回 null */
        get<T = unknown>(): T | null
        /** 覆盖写入设置 */
        set(value: unknown): void
    }
    /** 事件推送 */
    readonly events: {
        /** 推送一个引擎事件 */
        emit(event: EngineEvent): void
    }
}

/** 引擎插件运行时：宿主卸载时调用 dispose。 */
export interface EnginePluginRuntime extends Disposable {
    /** 可选展示名，缺省使用 manifest.name */
    readonly name?: string
}

/** 生命周期钩子的执行上下文。 */
export interface EnginePluginHookContext {
    /** 迁移前的版本；首次安装或未知时为 null */
    readonly from: string | null
    /** 目标版本 */
    readonly to: string
    /** 卸载时是否同时删除插件数据 */
    readonly removeData?: boolean
}

/** 生命周期钩子；由 manifest 的 `hooks` 指向的模块导出。 */
export type EnginePluginLifecycleHook = (
    host: EnginePluginHost,
    context: EnginePluginHookContext,
) => void | Promise<void>

/** 外部引擎插件模块：默认导出的激活函数。 */
export type EnginePluginModule = (
    host: EnginePluginHost,
) => EnginePluginRuntime | Promise<EnginePluginRuntime>

/** 渲染层插件宿主：提供宿主能力的最小集合。 */
export interface RendererPluginHost {
    /** 插件标识 */
    readonly id: string
    /** 插件 manifest */
    readonly manifest: PluginManifest
    /**
     * 读取插件语言包词条。
     *
     * @param key 语言键
     * @param params 插值参数
     * @returns 本地化文案
     */
    t(key: string, params?: Record<string, string | number>): string
    /** 通知宿主 */
    readonly notify: {
        /** 普通提示 */
        info(message: string): void
        /** 成功提示 */
        success(message: string): void
        /** 错误提示 */
        error(message: string): void
    }
    /**
     * 请求切换视图。
     *
     * @param view 视图键
     * @returns 无
     */
    navigate(view: string): void
    /**
     * 调用引擎路由。
     *
     * @param path 路由路径
     * @param options 方法、查询与请求体
     * @returns 响应数据
     */
    invoke<T = unknown>(
        path: string,
        options?: {
            method?: RequestMethod
            query?: Record<string, string>
            body?: unknown
        },
    ): Promise<T>
}

/** 外部渲染层插件模块：默认导出的激活函数。 */
export type RendererPluginModule = (
    host: RendererPluginHost,
) => RendererPluginContribution | Promise<RendererPluginContribution> | void | Promise<void>

/**
 * 声明一个外部引擎插件。
 *
 * 只做类型收窄，不改变运行时行为。
 *
 * @param module 激活函数
 * @returns 原样返回的激活函数
 */
export function defineEnginePlugin(module: EnginePluginModule): EnginePluginModule {
    return module
}

/**
 * 声明一个外部渲染层插件。
 *
 * 只做类型收窄，不改变运行时行为。
 *
 * @param module 激活函数
 * @returns 原样返回的激活函数
 */
export function defineRendererPlugin(module: RendererPluginModule): RendererPluginModule {
    return module
}

/**
 * 判断 manifest 是否声明了某个权限。
 *
 * 与宿主门面共用契约里的同一份判定：插件作者自检与宿主执行不会各算一套。
 *
 * @param permissions 权限声明
 * @param scope 引擎或渲染层
 * @param permission 权限字符串
 * @returns 是否具备该权限
 */
export function hasPermission(
    permissions: PluginPermissions,
    scope: 'engine' | 'renderer',
    permission: string,
): boolean {
    return hasPluginPermission(permissions, scope, permission)
}

/** 外部插件构建时需要保持 external 的宿主模块。 */
export const HOST_EXTERNAL_MODULES = [
    '@picturex/plugin-sdk',
    '@picturex/plugin-api',
    '@picturex/contracts',
    '@xeonsky/app-ui',
] as const
