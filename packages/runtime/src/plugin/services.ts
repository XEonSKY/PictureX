import { Service, type Context } from 'cordis'
import type { Settings } from '@picturex/contracts'
import type { ConfigStore, ConfigChangeListener } from '../config/store'
import type { ConfigGroup, ConfigPath, GroupSettingsKey, ValueOfPath } from '../config/groups'

/** 宿主日志接口。 */
export interface HostLogger {
    /** 调试日志 */
    debug(message: string, meta?: unknown): void
    /** 普通日志 */
    info(message: string, meta?: unknown): void
    /** 警告日志 */
    warn(message: string, meta?: unknown): void
    /** 错误日志 */
    error(message: string, meta?: unknown): void
}

/** 默认控制台日志。 */
export const consoleLogger: HostLogger = {
    debug: (message, meta) => {
        console.debug(message, meta ?? '')
    },
    info: (message, meta) => {
        console.info(message, meta ?? '')
    },
    warn: (message, meta) => {
        console.warn(message, meta ?? '')
    },
    error: (message, meta) => {
        console.error(message, meta ?? '')
    },
}

declare module 'cordis' {
    interface Context {
        /** 分组配置服务 */
        pxConfig: ConfigService
        /** 宿主日志服务 */
        pxLogger: LoggerService
        /** 插件注册表 */
        pxPlugins: PluginRegistryService
    }
}

/**
 * 配置服务。
 *
 * 把分组配置存储挂到 Cordis 上下文，插件通过 `ctx.pxConfig.get('pixiv.enabled')`
 * 形式读写，不直接接触文件系统。
 */
export class ConfigService extends Service {
    private readonly store: ConfigStore

    /**
     * 创建配置服务。
     *
     * @param ctx 当前上下文
     * @param store 配置存储
     */
    constructor(ctx: Context, store: ConfigStore) {
        super(ctx, 'pxConfig')
        this.store = store
    }

    /** 配置文件结构版本。 */
    get version(): number {
        return this.store.version
    }

    /** 数据目录指针。 */
    get dataDir(): string | null {
        return this.store.dataDir
    }

    /**
     * 读取完整设置快照。
     *
     * @returns 扁平设置
     */
    snapshot(): Settings {
        return this.store.snapshot()
    }

    /**
     * 按点路径读取配置。
     *
     * @param path 点路径
     * @returns 配置值
     */
    get<P extends ConfigPath>(path: P): ValueOfPath<P> {
        return this.store.get(path)
    }

    /**
     * 按点路径写入配置。
     *
     * @param path 点路径
     * @param value 新值
     * @returns 无
     */
    set<P extends ConfigPath>(path: P, value: ValueOfPath<P>): void {
        this.store.set(path, value)
    }

    /**
     * 按分组批量写入配置。
     *
     * @param group 分组名
     * @param values 字段补丁
     * @returns 无
     */
    patch<G extends ConfigGroup>(
        group: G,
        values: Partial<Pick<Settings, GroupSettingsKey<G>>>,
    ): void {
        this.store.patch(group, values)
    }

    /**
     * 用完整设置替换当前配置。
     *
     * @param settings 完整设置
     * @returns 写入后的设置
     */
    replace(settings: Settings): Settings {
        return this.store.replace(settings)
    }

    /**
     * 订阅配置变更。
     *
     * @param listener 变更回调
     * @returns 取消订阅函数
     */
    subscribe(listener: ConfigChangeListener): () => void {
        return this.store.subscribe(listener)
    }
}

/**
 * 日志服务。
 *
 * 把宿主注入的日志实现挂到上下文，插件通过 `ctx.pxLogger` 输出。
 */
export class LoggerService extends Service {
    private readonly impl: HostLogger

    /**
     * 创建日志服务。
     *
     * @param ctx 当前上下文
     * @param impl 日志实现
     */
    constructor(ctx: Context, impl: HostLogger) {
        super(ctx, 'pxLogger')
        this.impl = impl
    }

    /**
     * 输出调试日志。
     *
     * @param message 日志内容
     * @param meta 附加信息
     * @returns 无
     */
    debug(message: string, meta?: unknown): void {
        this.impl.debug(message, meta)
    }

    /**
     * 输出普通日志。
     *
     * @param message 日志内容
     * @param meta 附加信息
     * @returns 无
     */
    info(message: string, meta?: unknown): void {
        this.impl.info(message, meta)
    }

    /**
     * 输出警告日志。
     *
     * @param message 日志内容
     * @param meta 附加信息
     * @returns 无
     */
    warn(message: string, meta?: unknown): void {
        this.impl.warn(message, meta)
    }

    /**
     * 输出错误日志。
     *
     * @param message 日志内容
     * @param meta 附加信息
     * @returns 无
     */
    error(message: string, meta?: unknown): void {
        this.impl.error(message, meta)
    }
}

/** 插件状态。 */
export type PluginStatus = 'pending' | 'active' | 'failed' | 'disabled'

/** 插件注册信息。 */
export interface PluginInfo {
    /** 插件标识 */
    readonly id: string
    /** 展示名称 */
    readonly name: string
    /** 功能说明 */
    readonly description?: string
    /** 当前状态 */
    readonly status: PluginStatus
    /** 失败原因 */
    readonly error?: string
}

/**
 * 插件注册表服务。
 *
 * 记录插件清单与状态，供设置页展示；插件本身仍由 Cordis 管理生命周期。
 */
export class PluginRegistryService extends Service {
    private readonly entries = new Map<string, PluginInfo>()

    /**
     * 创建插件注册表。
     *
     * @param ctx 当前上下文
     */
    constructor(ctx: Context) {
        super(ctx, 'pxPlugins')
    }

    /**
     * 登记插件。
     *
     * @param info 插件信息
     * @returns 无
     */
    register(info: PluginInfo): void {
        this.entries.set(info.id, { ...info })
    }

    /**
     * 更新插件状态。
     *
     * @param id 插件标识
     * @param status 新状态
     * @param error 失败原因
     * @returns 无
     */
    mark(id: string, status: PluginStatus, error?: string): void {
        const current = this.entries.get(id)
        if (!current) {
            return
        }
        this.entries.set(id, { ...current, status, ...(error === undefined ? {} : { error }) })
    }

    /**
     * 列出全部插件。
     *
     * @returns 插件信息列表
     */
    list(): readonly PluginInfo[] {
        return [...this.entries.values()]
    }
}
