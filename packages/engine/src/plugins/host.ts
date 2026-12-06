import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
    hasPluginPermission,
    pluginNetworkPermissionPrefix,
    type EngineEvent,
    type PluginManifest,
    type RouteHandler,
    type RouteSchema,
    type Router,
} from '@picturex/contracts'
import type {
    Disposable,
    EnginePluginHost,
    PluginLogger,
    PluginServices,
    PluginStorage,
} from '@picturex/plugin-sdk'
import { pluginDataDir, readJsonFile, writeJsonFile } from './files'
import type { PluginServiceRegistry } from './services'

/** 创建插件宿主所需的宿主能力。 */
export interface CreateEnginePluginHostOptions {
    /** 插件 manifest */
    readonly manifest: PluginManifest
    /** 插件数据目录 */
    readonly dataDir: string
    /** 宿主日志 */
    readonly logger: PluginLogger
    /** 引擎路由器 */
    readonly router: Router
    /** 事件推送 */
    readonly emit: (event: EngineEvent) => void
    /** 任务重启登记 */
    readonly registerTaskLauncher: (type: string, launcher: (task: unknown) => void) => () => void
    /** 跨插件服务注册表 */
    readonly services: PluginServiceRegistry
}

/**
 * 插件宿主与它的资源回收口。
 *
 * 加载中途抛错时管理器会调用 `dispose()`，撤销已经注册的路由与任务，
 * 避免一个失败的插件把路由表留成半截状态。
 */
export type ScopedEnginePluginHost = EnginePluginHost & {
    /**
     * 释放宿主代插件登记的全部资源。
     *
     * @returns 释放完成
     */
    dispose(): Promise<void>
}

/**
 * 拼出插件命名空间下的路径。
 *
 * @param pluginId 插件标识
 * @param path 插件声明的路径
 * @returns 带 `/plugins/<id>` 前缀的路径
 */
function namespacePath(pluginId: string, path: string): string {
    const suffix = path.startsWith('/') ? path : `/${path}`
    return `/plugins/${pluginId}${suffix === '/' ? '' : suffix}`
}

/**
 * 创建插件作用域存储。
 *
 * @param dir 插件数据目录
 * @returns 作用域存储
 */
function createStorage(dir: string): PluginStorage {
    const file = join(dir, 'storage.json')
    return {
        dir,
        get<T = unknown>(key: string): T | undefined {
            const data = readJsonFile<Record<string, unknown>>(file, {})
            return data[key] as T | undefined
        },
        set(key: string, value: unknown): void {
            const data = readJsonFile<Record<string, unknown>>(file, {})
            data[key] = value
            writeJsonFile(file, data)
        },
        delete(key: string): boolean {
            const data = readJsonFile<Record<string, unknown>>(file, {})
            if (!(key in data)) {
                return false
            }
            delete data[key]
            writeJsonFile(file, data)
            return true
        },
    }
}

/**
 * 创建外部引擎插件的受控宿主。
 *
 * 路由自动加 `/plugins/<id>` 前缀；网络只允许 manifest 声明的域名；
 * 文件与设置只落在插件自己的数据目录。数据库与任意文件系统不暴露。
 *
 * 每项能力都先校验 manifest 是否声明了对应权限：未声明的能力在调用时报明确
 * 错误，而不是静默降级。同进程的能力门面挡的是越权调用与误用，不是恶意代码。
 *
 * @param options 宿主能力
 * @returns 插件宿主
 */
export function createEnginePluginHost(
    options: CreateEnginePluginHostOptions,
): ScopedEnginePluginHost {
    const { manifest, dataDir, logger, router, emit, registerTaskLauncher, services } = options
    const pluginId = manifest.id
    const pluginDir = pluginDataDir(dataDir, pluginId)
    mkdirSync(pluginDir, { recursive: true })

    const allowedHosts = manifest.permissions.engine
        .filter((permission) => permission.startsWith(pluginNetworkPermissionPrefix))
        .map((permission) => permission.slice(pluginNetworkPermissionPrefix.length).toLowerCase())
    const settingsFile = join(pluginDir, 'settings.json')
    const storage = createStorage(pluginDir)
    /** 宿主代插件登记的资源：路由、任务登记等，卸载或加载失败时统一撤销。 */
    const disposables: Disposable[] = []

    /**
     * 校验一项能力是否已被 manifest 声明。
     *
     * @param permission 权限字符串
     * @returns 无
     * @throws {Error} 未声明时抛出
     */
    function requirePermission(permission: string): void {
        if (!hasPluginPermission(manifest.permissions, 'engine', permission)) {
            throw new Error(`插件 ${pluginId} 未声明 ${permission} 权限，宿主拒绝该调用`)
        }
    }

    /**
     * 登记一个可回收资源。
     *
     * @param item 可回收资源
     * @returns 原样返回，便于链式使用
     */
    function track<T extends Disposable>(item: T): T {
        disposables.push(item)
        return item
    }

    /**
     * 注册一条带命名空间的路由。
     *
     * @param method 请求方法
     * @param route 原始路由
     * @param handler 处理器
     * @returns 注销函数
     */
    function registerRoute(
        method: RouteSchema['method'],
        route: RouteSchema,
        handler: RouteHandler<RouteSchema>,
    ): Disposable {
        requirePermission('routes')
        const next: RouteSchema = { ...route, path: namespacePath(pluginId, route.path) }
        switch (method) {
            case 'GET':
                router.get(next, handler)
                break
            case 'POST':
                router.post(next, handler)
                break
            case 'PATCH':
                router.patch(next, handler)
                break
            case 'PUT':
                router.put(next, handler)
                break
            default:
                router.delete(next, handler)
                break
        }
        return track({
            dispose: () => {
                router.remove({ method, path: next.path })
            },
        })
    }

    return {
        id: pluginId,
        manifest,
        dataDir: pluginDir,
        logger: {
            debug: (message, meta) => logger.debug(`[${pluginId}] ${message}`, meta),
            info: (message, meta) => logger.info(`[${pluginId}] ${message}`, meta),
            warn: (message, meta) => logger.warn(`[${pluginId}] ${message}`, meta),
            error: (message, meta) => logger.error(`[${pluginId}] ${message}`, meta),
        },
        storage: {
            dir: storage.dir,
            get: <T = unknown>(key: string): T | undefined => {
                requirePermission('storage')
                return storage.get<T>(key)
            },
            set: (key: string, value: unknown): void => {
                requirePermission('storage')
                storage.set(key, value)
            },
            delete: (key: string): boolean => {
                requirePermission('storage')
                return storage.delete(key)
            },
        },
        net: {
            async fetch(input, init) {
                requirePermission('net')
                const url = new URL(typeof input === 'string' ? input : input.href)
                const hostname = url.hostname.toLowerCase()
                const allowed = allowedHosts.some(
                    (host) =>
                        host === '*' ||
                        host === hostname ||
                        (host.startsWith('*.') && hostname.endsWith(host.slice(1))),
                )
                if (!allowed) {
                    throw new Error(`插件未声明访问 ${url.hostname} 的网络权限`)
                }
                const response = await globalThis.fetch(url, { ...init, redirect: 'manual' })
                if (response.status >= 300 && response.status < 400) {
                    throw new Error('插件网络请求不允许重定向')
                }
                return response
            },
        },
        routes: {
            get: (route, handler) => registerRoute('GET', route, handler),
            post: (route, handler) => registerRoute('POST', route, handler),
            patch: (route, handler) => registerRoute('PATCH', route, handler),
            put: (route, handler) => registerRoute('PUT', route, handler),
            delete: (route, handler) => registerRoute('DELETE', route, handler),
        },
        tasks: {
            register(type, launcher) {
                requirePermission('tasks')
                const remove = registerTaskLauncher(type, launcher)
                return track({ dispose: remove })
            },
        },
        services: {
            provide(name, value): Disposable {
                requirePermission('services')
                return track(services.provide(pluginId, name, value))
            },
            get<T = unknown>(name: string): T | undefined {
                requirePermission('services')
                return services.get<T>(name)
            },
            has(name: string): boolean {
                requirePermission('services')
                return services.has(name)
            },
            list(): string[] {
                requirePermission('services')
                return services.list()
            },
        } satisfies PluginServices,
        settings: {
            get<T = unknown>(): T | null {
                requirePermission('settings')
                return readJsonFile<T | null>(settingsFile, null)
            },
            set(value: unknown): void {
                requirePermission('settings')
                writeJsonFile(settingsFile, value)
            },
        },
        events: {
            emit: (event) => {
                requirePermission('events')
                emit(event)
            },
        },
        async dispose(): Promise<void> {
            while (disposables.length > 0) {
                const item = disposables.pop()
                if (!item) {
                    continue
                }
                try {
                    await item.dispose()
                } catch {
                    // 单个资源撤销失败不应阻断其余资源。
                }
            }
        },
    }
}

/**
 * 清理插件数据目录。
 *
 * @param dataDir 引擎数据目录
 * @param pluginId 插件标识
 * @returns 无
 */
export function removePluginData(dataDir: string, pluginId: string): void {
    const dir = pluginDataDir(dataDir, pluginId)
    if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
    }
}
