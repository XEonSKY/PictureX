import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readErrorCode } from '@picturex/core/utils/error-code'
import type { Context } from '@picturex/runtime'
import {
    AppError,
    getPluginSettingsRoute,
    installPluginRoute,
    listPluginsRoute,
    pluginManifestSchema,
    previewPluginRoute,
    resolvePluginSettings,
    setPluginEnabledRoute,
    uninstallPluginRoute,
    updatePluginSettingsRoute,
    type EngineEvent,
    type PluginInstallBody,
    type PluginManifest,
    type PluginPreview,
    type PluginSettingsForm,
    type PluginSettingsState,
    type PluginSource,
    type PluginStatus,
    type PluginSummary,
    type Router,
} from '@picturex/contracts'
import type { PluginDefinition, PluginHost } from '@picturex/runtime'
import type {
    EnginePluginLifecycleHook,
    EnginePluginModule,
    PluginLogger,
} from '@picturex/plugin-sdk'
import { createEnginePluginHost, removePluginData, type ScopedEnginePluginHost } from './host'
import { createPluginServiceRegistry } from './services'
import { extractPluginSource, removeDirectory } from './installer'
import {
    readSettingsForm,
    readSettingsValues,
    withSettingsDefaults,
    writeSettingsValues,
} from './settings-form'

/** 内置插件句柄：由组合根提供 manifest 与开关映射。 */
export interface BuiltinPluginHandle {
    /** 插件 manifest */
    readonly manifest: PluginManifest
    /** 当前是否启用 */
    enabled(): boolean
    /** 写入启用状态；不提供时表示不可在插件页切换 */
    setEnabled?(enabled: boolean): void | Promise<void>
}

/** 已安装插件的注册表项。 */
interface RegistryEntry {
    /** 数据目录下的目录名 */
    readonly dirName: string
    /** 安装来源 */
    readonly source: PluginSource
    /** 安装时间 */
    readonly installedAt: number
    /** 是否启用 */
    enabled: boolean
    /** 最近一次成功装载的插件版本；用于判断是否需要跑升级钩子 */
    version?: string | null
    /**
     * 安装钩子是否已执行。
     *
     * 安装只登记文件，钩子延后到首次启用：用户点「启用」之前不执行任何插件代码。
     */
    installHookDone?: boolean
}

/** 插件注册表文件。 */
interface PluginRegistryFile {
    /** 结构版本 */
    readonly version: 1
    /** 按插件标识索引 */
    readonly plugins: Record<string, RegistryEntry>
}

/** 已安装插件记录。 */
interface InstalledPlugin {
    readonly manifest: PluginManifest
    readonly dir: string
    readonly dirName: string
    readonly source: PluginSource
    readonly installedAt: number
    enabled: boolean
}

/** 插件管理参数。 */
export interface PluginManagerOptions {
    /** 引擎数据目录 */
    readonly dataDir: string
    /** Cordis 插件宿主 */
    readonly host: PluginHost
    /** 路由器 */
    readonly router: Router
    /** 日志 */
    readonly logger: PluginLogger
    /** 事件推送 */
    readonly emit: (event: EngineEvent) => void
    /** 任务重启登记 */
    readonly registerTaskLauncher: (type: string, launcher: (task: unknown) => void) => () => void
    /** 内置插件 */
    readonly builtins?: readonly BuiltinPluginHandle[]
    /**
     * 是否允许安装第三方插件。
     *
     * 引擎按设置注入；省略时视为允许（仅供测试与嵌入式使用），
     * 生产入口必须显式传入用户设置里的开关。
     */
    readonly canInstallExternal?: () => boolean
}

/**
 * 插件管理器：扫描数据目录、安装/卸载、启停与健康状态。
 *
 * 外部插件与内置插件共用同一份 manifest 视图；内置插件的加载仍由组合根负责，
 * 这里只提供状态与开关，避免重复装载。
 */
export class PluginManager {
    private readonly dataDir: string
    private readonly pluginsRoot: string
    private readonly registryPath: string
    private readonly host: PluginHost
    private readonly router: Router
    private readonly logger: PluginLogger
    private readonly emitEvent: (event: EngineEvent) => void
    private readonly registerTaskLauncher: (
        type: string,
        launcher: (task: unknown) => void,
    ) => () => void
    private readonly builtins: readonly BuiltinPluginHandle[]
    private readonly canInstallExternal: () => boolean
    private readonly services = createPluginServiceRegistry()
    private readonly installed = new Map<string, InstalledPlugin>()
    /** 每个已装载插件对应的受控宿主；卸载时用它撤销路由与任务登记。 */
    private readonly hosts = new Map<string, ScopedEnginePluginHost>()
    private readonly errors = new Map<string, string>()
    private registry: PluginRegistryFile = { version: 1, plugins: {} }

    /**
     * 创建插件管理器。
     *
     * @param options 宿主与目录
     */
    constructor(options: PluginManagerOptions) {
        this.dataDir = options.dataDir
        this.pluginsRoot = join(options.dataDir, 'plugins')
        this.registryPath = join(options.dataDir, 'plugins.json')
        this.host = options.host
        this.router = options.router
        this.logger = options.logger
        this.emitEvent = options.emit
        this.registerTaskLauncher = options.registerTaskLauncher
        this.builtins = options.builtins ?? []
        this.canInstallExternal = options.canInstallExternal ?? (() => true)
    }

    /**
     * 启动管理器：建目录、读注册表、扫描已安装插件并装载启用的外部插件。
     *
     * @returns 无
     */
    async start(): Promise<void> {
        await mkdir(this.pluginsRoot, { recursive: true })
        await mkdir(join(this.dataDir, 'plugin-data'), { recursive: true })
        this.registry = await this.readRegistry()
        await this.scan()
        this.registerRoutes()
        // 依赖必须先于被依赖方装载；解析失败的插件记下原因，不再尝试装载。
        const plan = this.planStartup()
        for (const [pluginId, message] of plan.failures) {
            this.errors.set(pluginId, message)
            this.logger.error(`插件未装载：${pluginId} —— ${message}`)
        }
        for (const plugin of plan.order) {
            await this.load(plugin)
        }
    }

    /**
     * 列出内置与外部插件。
     *
     * @returns 插件清单
     */
    list(): PluginSummary[] {
        const items: PluginSummary[] = []
        for (const builtin of this.builtins) {
            const enabled = builtin.enabled()
            items.push(
                this.toSummary(builtin.manifest, {
                    source: 'builtin',
                    enabled,
                    status: this.host.has(builtin.manifest.id)
                        ? 'active'
                        : enabled
                          ? 'pending'
                          : 'disabled',
                    installedAt: 0,
                    error: null,
                    toggleable: Boolean(builtin.setEnabled),
                }),
            )
        }
        for (const plugin of this.installed.values()) {
            const enabled = plugin.enabled
            const status: PluginStatus = !enabled
                ? 'disabled'
                : !plugin.manifest.engine
                  ? 'active'
                  : this.host.has(plugin.manifest.id)
                    ? 'active'
                    : this.errors.has(plugin.manifest.id)
                      ? 'failed'
                      : 'pending'
            items.push(
                this.toSummary(plugin.manifest, {
                    source: plugin.source,
                    enabled,
                    status,
                    installedAt: plugin.installedAt,
                    error: this.errors.get(plugin.manifest.id) ?? null,
                    dirName: plugin.dirName,
                    dir: plugin.dir,
                }),
            )
        }
        return items.sort((left, right) => left.name.localeCompare(right.name))
    }

    /**
     * 预览插件安装：读出 manifest 并检测冲突，不写入插件目录。
     *
     * 目录来源直接读原目录的 `plugin.json`；压缩包与 npm 规格解到临时目录读后即清理。
     *
     * @param body 安装请求
     * @returns 安装预览
     * @throws {AppError} 来源缺失、清单非法或 API 版本不兼容时抛出
     */
    async preview(body: PluginInstallBody): Promise<PluginPreview> {
        this.assertExternalInstallAllowed()
        const tempDir = join(this.pluginsRoot, `.preview-${randomUUID()}`)
        let manifest: PluginManifest
        let manifestDir: string
        try {
            if (body.source === 'directory') {
                if (!body.path) {
                    throw new AppError('BAD_REQUEST', '缺少插件目录路径')
                }
                manifestDir = resolve(body.path)
            } else {
                await extractPluginSource(body, tempDir)
                manifestDir = tempDir
            }
            manifest = await this.readManifest(manifestDir)
            this.assertManifest(manifest, manifestDir)
        } catch (error) {
            if (error instanceof AppError) {
                throw error
            }
            const message = error instanceof Error ? error.message : String(error)
            throw new AppError('BAD_REQUEST', `插件预览失败：${message}`)
        } finally {
            await removeDirectory(tempDir)
        }
        const installed = this.installed.get(manifest.id)
        // 依赖尚未安装或未启用的插件装上去也跑不起来，预览阶段先告诉用户。
        const missingDependencies = manifest.dependsOn.filter(
            (dependency) => !this.manifestOf(dependency) || !this.isEnabled(dependency),
        )
        return {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            apiVersion: manifest.apiVersion,
            description: manifest.description ?? null,
            permissions: manifest.permissions,
            hasEngine: Boolean(manifest.engine),
            hasRenderer: Boolean(manifest.renderer),
            bundled: manifest.bundled,
            source: body.source,
            builtinConflict: this.builtins.some((item) => item.manifest.id === manifest.id),
            dependsOn: manifest.dependsOn,
            missingDependencies,
            installedVersion: installed?.manifest.version ?? null,
            replaces: Boolean(installed),
        }
    }

    /**
     * 确认当前设置允许安装第三方插件。
     *
     * @returns 无
     * @throws {AppError} 用户未开启第三方插件安装时抛出
     */
    private assertExternalInstallAllowed(): void {
        if (!this.canInstallExternal()) {
            throw new AppError('BAD_REQUEST', '当前设置禁止安装第三方插件，请先在设置中开启')
        }
    }

    /**
     * 安装插件。
     *
     * @param body 安装请求
     * @returns 安装后的清单项
     */
    async install(body: PluginInstallBody): Promise<PluginSummary> {
        this.assertExternalInstallAllowed()
        // 外部插件与宿主同进程运行，权限声明只是能力清单而非安全边界。
        // 安装必须由界面显式确认风险，避免脚本或误操作静默写入第三方代码。
        if (!body.acknowledgeRisk) {
            throw new AppError(
                'BAD_REQUEST',
                '外部插件拥有与宿主相同的本机权限，安装前必须确认风险',
            )
        }
        const tempDir = join(this.pluginsRoot, `.tmp-${randomUUID()}`)
        try {
            await extractPluginSource(body, tempDir)
            const manifest = await this.readManifest(tempDir)
            this.assertManifest(manifest, tempDir)
            if (this.builtins.some((item) => item.manifest.id === manifest.id)) {
                throw new AppError('CONFLICT', '插件标识与内置插件冲突')
            }
            const targetName = `${manifest.id}@${manifest.version}`
            const targetDir = join(this.pluginsRoot, targetName)
            this.assertInsidePlugins(targetDir)
            if (existsSync(targetDir)) {
                await rm(targetDir, { recursive: true, force: true })
            }
            await rename(tempDir, targetDir)
            const installedAt = Date.now()
            const plugin: InstalledPlugin = {
                manifest,
                dir: targetDir,
                dirName: targetName,
                source: body.source,
                installedAt,
                enabled: false,
            }
            const entry: RegistryEntry = {
                dirName: targetName,
                source: body.source,
                installedAt,
                enabled: false,
                version: null,
                // 安装只登记文件，install 钩子留到用户首次启用时再执行。
                installHookDone: false,
            }
            this.registry.plugins[manifest.id] = entry
            await this.saveRegistry()
            this.installed.set(manifest.id, plugin)
            this.logger.info(`插件已安装：${manifest.name} ${manifest.version}`)
            return this.toSummary(manifest, {
                source: entry.source,
                enabled: false,
                status: 'disabled',
                installedAt: entry.installedAt,
                error: null,
                dirName: targetName,
            })
        } catch (error) {
            if (error instanceof AppError) {
                throw error
            }
            const message = error instanceof Error ? error.message : String(error)
            throw new AppError('BAD_REQUEST', `插件安装失败：${message}`)
        } finally {
            await removeDirectory(tempDir)
        }
    }

    /**
     * 启用或禁用插件。
     *
     * @param pluginId 插件标识
     * @param enabled 目标状态
     * @returns 更新后的清单项
     */
    async setEnabled(pluginId: string, enabled: boolean): Promise<PluginSummary> {
        const builtin = this.builtins.find((item) => item.manifest.id === pluginId)
        if (builtin) {
            if (!builtin.setEnabled) {
                throw new AppError('CONFLICT', '该内置插件不能在这里切换')
            }
            await builtin.setEnabled(enabled)
            this.emitEvent({
                type: 'plugins.changed',
                seq: Date.now(),
                scope: 'renderer',
                pluginId,
                enabled,
                at: Date.now(),
            })
            return this.toSummary(builtin.manifest, {
                source: 'builtin',
                enabled: builtin.enabled(),
                status: this.host.has(pluginId) ? 'active' : enabled ? 'pending' : 'disabled',
                installedAt: 0,
                error: null,
            })
        }
        const plugin = this.installed.get(pluginId)
        if (!plugin) {
            throw new AppError('NOT_FOUND', '插件不存在')
        }
        if (enabled) {
            const problem = this.dependencyProblem(plugin.manifest)
            if (problem) {
                throw new AppError('CONFLICT', problem)
            }
        } else {
            // 只有「正在运行」的依赖方会被打断；已禁用的依赖方等它重新启用时再报错。
            const dependents = this.enabledDependentsOf(pluginId)
            if (dependents.length > 0) {
                throw new AppError(
                    'CONFLICT',
                    `插件 ${dependents.join('、')} 依赖它，请先禁用这些插件`,
                )
            }
        }
        plugin.enabled = enabled
        const entry = this.registry.plugins[pluginId]
        if (entry) {
            entry.enabled = enabled
        }
        await this.saveRegistry()
        if (enabled) {
            // 用户明确启用时才执行第三方代码；钩子失败这里会抛出，
            // 注册表已回滚为「已安装未启用」，界面按失败展示。
            await this.ensureInstallHook(plugin)
            await this.load(plugin)
        } else {
            await this.host.remove(pluginId)
            await this.releaseHost(pluginId)
        }
        this.emitEvent({
            type: 'plugins.changed',
            seq: Date.now(),
            scope: 'renderer',
            pluginId,
            enabled,
            at: Date.now(),
        })
        const status: PluginStatus = !enabled
            ? 'disabled'
            : !plugin.manifest.engine || this.host.has(pluginId)
              ? 'active'
              : this.errors.has(pluginId)
                ? 'failed'
                : 'pending'
        return this.toSummary(plugin.manifest, {
            source: plugin.source,
            enabled,
            status,
            installedAt: plugin.installedAt,
            error: this.errors.get(pluginId) ?? null,
            dirName: plugin.dirName,
            dir: plugin.dir,
        })
    }

    /**
     * 卸载插件。
     *
     * @param pluginId 插件标识
     * @param removeData 是否同时删除插件数据
     * @returns 卸载后的清单项
     */
    async uninstall(pluginId: string, removeData: boolean): Promise<PluginSummary> {
        if (this.builtins.some((item) => item.manifest.id === pluginId)) {
            throw new AppError('CONFLICT', '内置插件不能卸载')
        }
        const plugin = this.installed.get(pluginId)
        if (!plugin) {
            throw new AppError('NOT_FOUND', '插件不存在')
        }
        const dependents = this.dependentsOf(pluginId)
        if (dependents.length > 0) {
            throw new AppError('CONFLICT', `插件 ${dependents.join('、')} 依赖它，请先卸载这些插件`)
        }
        await this.host.remove(pluginId)
        await this.releaseHost(pluginId)
        try {
            await this.runHook(plugin, 'uninstall', {
                from: null,
                to: plugin.manifest.version,
                removeData,
            })
        } catch (error) {
            // 卸载是用户的明确意图：钩子失败只记录，不能把插件留在磁盘上。
            this.logger.warn(
                `插件卸载钩子失败：${plugin.manifest.name}`,
                error instanceof Error ? error.message : error,
            )
        }
        await rm(plugin.dir, { recursive: true, force: true })
        delete this.registry.plugins[pluginId]
        await this.saveRegistry()
        this.installed.delete(pluginId)
        if (removeData) {
            removePluginData(this.dataDir, pluginId)
        }
        this.logger.info(`Plugin unloaded: ${plugin.manifest.name}`)
        return this.toSummary(plugin.manifest, {
            source: plugin.source,
            enabled: false,
            status: 'disabled',
            installedAt: plugin.installedAt,
            error: null,
            dirName: plugin.dirName,
            dir: plugin.dir,
        })
    }

    /**
     * 装载一个已安装插件的引擎入口。
     *
     * 依赖未就绪时不装载，并记录可直接展示的原因；激活函数抛错时回滚它已经
     * 注册的路由与任务登记，避免留下半截插件。
     *
     * @param plugin 已安装插件
     * @returns 无
     */
    private async load(plugin: InstalledPlugin): Promise<void> {
        const { manifest } = plugin
        if (!manifest.engine || this.host.has(manifest.id)) {
            return
        }
        const problem = this.dependencyProblem(manifest)
        if (problem) {
            this.errors.set(manifest.id, problem)
            this.logger.error(`插件未装载：${manifest.name} —— ${problem}`)
            return
        }
        const entryPath = join(plugin.dir, manifest.engine)
        if (!existsSync(entryPath)) {
            const message = `引擎入口不存在：${manifest.engine}`
            this.errors.set(manifest.id, message)
            this.logger.error(`插件未装载：${manifest.name} —— ${message}`)
            return
        }
        const lastVersion = this.registry.plugins[manifest.id]?.version ?? null
        if (lastVersion && lastVersion !== manifest.version && manifest.hooks.upgrade) {
            try {
                await this.runHook(plugin, 'upgrade', {
                    from: lastVersion,
                    to: manifest.version,
                })
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                this.errors.set(manifest.id, `升级钩子失败：${message}`)
                this.logger.error(`插件升级失败：${manifest.name}`, error)
                return
            }
        }
        const scopedHost = this.createScopedHost(manifest)
        this.hosts.set(manifest.id, scopedHost)
        try {
            const entry = pathToFileURL(entryPath)
            const module = (await import(`${entry.href}?v=${String(plugin.installedAt)}`)) as {
                default?: EnginePluginModule
                activate?: EnginePluginModule
            }
            const activate = module.default ?? module.activate
            if (typeof activate !== 'function') {
                throw new Error('插件引擎入口没有导出默认激活函数')
            }
            const definition: PluginDefinition = {
                id: manifest.id,
                name: manifest.name,
                description: manifest.description ?? '',
                plugin: {
                    inject: ['pxLogger'],
                    async apply(ctx: Context) {
                        const runtime = await activate(scopedHost)
                        ctx.effect(() => () => {
                            void runtime.dispose()
                        })
                    },
                },
            }
            await this.host.use(definition)
            this.errors.delete(manifest.id)
            const registryEntry = this.registry.plugins[manifest.id]
            if (registryEntry && registryEntry.version !== manifest.version) {
                registryEntry.version = manifest.version
                await this.saveRegistry()
            }
        } catch (error) {
            // 激活失败时路由可能已经登记了一部分，按宿主记录的资源逐个撤销。
            await scopedHost.dispose()
            this.hosts.delete(manifest.id)
            const message = error instanceof Error ? error.message : String(error)
            this.errors.set(manifest.id, message)
            this.logger.error(`Plugin failed to load: ${manifest.name}`, error)
        }
    }

    /**
     * 为插件创建受控宿主；装载与生命周期钩子共用同一套能力门面。
     *
     * @param manifest 插件 manifest
     * @returns 受控宿主
     */
    private createScopedHost(manifest: PluginManifest): ScopedEnginePluginHost {
        return createEnginePluginHost({
            manifest,
            dataDir: this.dataDir,
            logger: this.logger,
            router: this.router,
            emit: this.emitEvent,
            registerTaskLauncher: this.registerTaskLauncher,
            services: this.services,
        })
    }

    /**
     * 首次启用前执行安装钩子。
     *
     * 安装只登记文件与注册表，第三方代码在用户显式启用之前不运行；
     * 钩子失败时撤销启用并回滚注册表，插件保持「已安装未启用」。
     *
     * @param plugin 已安装插件
     * @returns 无
     */
    private async ensureInstallHook(plugin: InstalledPlugin): Promise<void> {
        if (this.registry.plugins[plugin.manifest.id]?.installHookDone !== false) {
            return
        }
        if (!plugin.manifest.hooks.install) {
            this.markInstallHookDone(plugin.manifest.id)
            await this.saveRegistry()
            return
        }
        try {
            await this.runHook(plugin, 'install', {
                from: null,
                to: plugin.manifest.version,
            })
        } catch (error) {
            plugin.enabled = false
            const entry = this.registry.plugins[plugin.manifest.id]
            if (entry) {
                entry.enabled = false
            }
            await this.saveRegistry()
            const message = error instanceof Error ? error.message : String(error)
            throw new AppError('BAD_REQUEST', `插件安装钩子失败：${message}`)
        }
        this.markInstallHookDone(plugin.manifest.id)
        await this.saveRegistry()
    }

    /**
     * 记录安装钩子已完成。
     *
     * @param pluginId 插件标识
     * @returns 无
     */
    private markInstallHookDone(pluginId: string): void {
        const entry = this.registry.plugins[pluginId]
        if (entry) {
            entry.installHookDone = true
        }
    }

    /**
     * 执行插件的生命周期钩子。
     *
     * 钩子模块与引擎入口分开：安装、升级、卸载时插件还没（或已经）装载，
     * 不能复用引擎入口。宿主在钩子结束后立即释放，钩子里登记的资源不会外溢。
     *
     * @param plugin 已安装插件
     * @param hook 钩子名
     * @param context 钩子上下文
     * @returns 无
     */
    private async runHook(
        plugin: InstalledPlugin,
        hook: 'install' | 'upgrade' | 'uninstall',
        context: { from: string | null; to: string; removeData?: boolean },
    ): Promise<void> {
        const entry = plugin.manifest.hooks[hook]
        if (!entry) {
            return
        }
        const host = this.createScopedHost(plugin.manifest)
        try {
            const url = pathToFileURL(join(plugin.dir, entry))
            const module = (await import(
                `${url.href}?v=${String(plugin.installedAt)}-${hook}`
            )) as Record<string, unknown>
            const handler = module[hook]
            if (typeof handler !== 'function') {
                throw new Error(`生命周期钩子 ${hook} 没有导出同名函数`)
            }
            await (handler as EnginePluginLifecycleHook)(host, context)
        } finally {
            await host.dispose()
        }
    }

    /**
     * 释放插件对应的受控宿主。
     *
     * @param pluginId 插件标识
     * @returns 无
     */
    private async releaseHost(pluginId: string): Promise<void> {
        const host = this.hosts.get(pluginId)
        if (!host) {
            return
        }
        this.hosts.delete(pluginId)
        await host.dispose()
    }

    /**
     * 读取某个插件的 manifest（含内置插件）。
     *
     * @param pluginId 插件标识
     * @returns manifest；未安装时返回 undefined
     */
    private manifestOf(pluginId: string): PluginManifest | undefined {
        const installed = this.installed.get(pluginId)
        if (installed) {
            return installed.manifest
        }
        return this.builtins.find((item) => item.manifest.id === pluginId)?.manifest
    }

    /**
     * 判断插件当前是否启用。
     *
     * @param pluginId 插件标识
     * @returns 是否启用
     */
    private isEnabled(pluginId: string): boolean {
        const builtin = this.builtins.find((item) => item.manifest.id === pluginId)
        if (builtin) {
            return builtin.enabled()
        }
        return this.installed.get(pluginId)?.enabled ?? false
    }

    /**
     * 返回依赖该插件的已安装插件。
     *
     * @param pluginId 插件标识
     * @returns 依赖方标识列表
     */
    private dependentsOf(pluginId: string): string[] {
        return [...this.installed.values()]
            .filter(
                (plugin) =>
                    plugin.manifest.id !== pluginId && plugin.manifest.dependsOn.includes(pluginId),
            )
            .map((plugin) => plugin.manifest.id)
    }

    /**
     * 返回当前启用、且依赖该插件的插件。
     *
     * @param pluginId 插件标识
     * @returns 依赖方标识列表
     */
    private enabledDependentsOf(pluginId: string): string[] {
        return [...this.installed.values()]
            .filter(
                (plugin) =>
                    plugin.enabled &&
                    plugin.manifest.id !== pluginId &&
                    plugin.manifest.dependsOn.includes(pluginId),
            )
            .map((plugin) => plugin.manifest.id)
    }

    /**
     * 检查插件的依赖是否都已安装、启用并处于激活状态。
     *
     * @param manifest 插件 manifest
     * @returns 问题描述；依赖就绪时返回 null
     */
    private dependencyProblem(manifest: PluginManifest): string | null {
        for (const dependency of manifest.dependsOn) {
            if (!this.manifestOf(dependency)) {
                return `缺少依赖插件 ${dependency}`
            }
            if (!this.isEnabled(dependency)) {
                return `依赖插件 ${dependency} 未启用`
            }
            const external = this.installed.has(dependency)
            if (external && !this.host.has(dependency)) {
                return `依赖插件 ${dependency} 未能加载`
            }
        }
        return null
    }

    /**
     * 计算启动装载顺序：依赖先行，循环依赖与缺依赖记入失败表。
     *
     * @returns 装载顺序与失败原因
     */
    private planStartup(): {
        order: InstalledPlugin[]
        failures: Map<string, string>
    } {
        const enabled = [...this.installed.values()].filter((plugin) => plugin.enabled)
        const byId = new Map(enabled.map((plugin) => [plugin.manifest.id, plugin]))
        const failures = new Map<string, string>()
        const order: InstalledPlugin[] = []
        const state = new Map<string, 'visiting' | 'done'>()

        /**
         * 记录失败原因；循环检测先写入的具体链路不会被上层泛化描述覆盖。
         *
         * @param pluginId 插件标识
         * @param message 失败原因
         * @returns 无
         */
        const fail = (pluginId: string, message: string): void => {
            if (!failures.has(pluginId)) {
                failures.set(pluginId, message)
            }
        }

        /**
         * 深度优先访问一个插件及其依赖。
         *
         * @param pluginId 插件标识
         * @param trail 当前访问路径，用于报告循环
         * @returns 是否可装载
         */
        const visit = (pluginId: string, trail: readonly string[]): boolean => {
            const seen = state.get(pluginId)
            if (seen === 'done') {
                return !failures.has(pluginId)
            }
            if (seen === 'visiting') {
                fail(pluginId, `插件依赖存在循环：${[...trail, pluginId].join(' → ')}`)
                return false
            }
            const plugin = byId.get(pluginId)
            if (!plugin) {
                return false
            }
            state.set(pluginId, 'visiting')
            let ready = true
            for (const dependency of plugin.manifest.dependsOn) {
                if (!this.manifestOf(dependency)) {
                    fail(pluginId, `缺少依赖插件 ${dependency}`)
                    ready = false
                    break
                }
                if (!this.isEnabled(dependency)) {
                    fail(pluginId, `依赖插件 ${dependency} 未启用`)
                    ready = false
                    break
                }
                // 内置插件由组合根装载，不参与这里的排序。
                if (byId.has(dependency) && !visit(dependency, [...trail, pluginId])) {
                    fail(pluginId, `依赖插件 ${dependency} 未能装载`)
                    ready = false
                    break
                }
            }
            state.set(pluginId, 'done')
            if (ready) {
                order.push(plugin)
            }
            return ready
        }

        for (const plugin of enabled) {
            visit(plugin.manifest.id, [])
        }
        return { order, failures }
    }

    /**
     * 校验目标目录位于插件根目录内，防止清单字段把文件写到用户其它目录。
     *
     * @param dir 目标目录
     * @returns 无
     * @throws {AppError} 目录越界时抛出
     */
    private assertInsidePlugins(dir: string): void {
        const root = resolve(this.pluginsRoot)
        const target = resolve(dir)
        if (target !== root && !target.startsWith(`${root}${sep}`)) {
            throw new AppError('BAD_REQUEST', '插件目录必须位于插件根目录内')
        }
    }

    /**
     * 读取注册表；文件损坏时回退为空表。
     *
     * @returns 注册表
     */
    private async readRegistry(): Promise<PluginRegistryFile> {
        try {
            const raw = JSON.parse(await readFile(this.registryPath, 'utf8')) as PluginRegistryFile
            return { version: 1, plugins: raw.plugins ?? {} }
        } catch {
            return { version: 1, plugins: {} }
        }
    }

    /**
     * 原子写入注册表。
     *
     * @returns 无
     */
    private async saveRegistry(): Promise<void> {
        const temp = `${this.registryPath}.${randomUUID()}.tmp`
        await writeFile(temp, JSON.stringify(this.registry, null, 2), 'utf8')
        await renameWithRetry(temp, this.registryPath)
    }

    /**
     * 扫描插件目录，重建已安装列表。
     *
     * @returns 无
     */
    private async scan(): Promise<void> {
        const entries = await readdir(this.pluginsRoot, { withFileTypes: true })
        const found: InstalledPlugin[] = []
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) {
                continue
            }
            const dir = join(this.pluginsRoot, entry.name)
            try {
                const manifest = await this.readManifest(dir)
                // plugin.json 可在安装后被改动：扫描时重新校验入口路径，防止指向目录外。
                this.assertManifest(manifest, dir)
                const registryEntry = this.registry.plugins[manifest.id]
                found.push({
                    manifest,
                    dir,
                    dirName: entry.name,
                    source:
                        registryEntry?.dirName === entry.name ? registryEntry.source : 'directory',
                    installedAt:
                        registryEntry?.dirName === entry.name ? registryEntry.installedAt : 0,
                    enabled: registryEntry?.dirName === entry.name ? registryEntry.enabled : false,
                })
            } catch (error) {
                this.logger.warn(`跳过无效插件目录：${entry.name}`, error)
            }
        }
        this.installed.clear()
        for (const plugin of found) {
            const current = this.installed.get(plugin.manifest.id)
            if (!current || plugin.installedAt > current.installedAt) {
                this.installed.set(plugin.manifest.id, plugin)
            }
        }
        // 清理注册表中已经不存在目录的条目。
        const valid = new Set([...this.installed.values()].map((item) => item.dirName))
        for (const [id, entry] of Object.entries(this.registry.plugins)) {
            if (!valid.has(entry.dirName)) {
                delete this.registry.plugins[id]
            }
        }
        await this.saveRegistry()
    }

    /**
     * 读取并校验插件目录里的 manifest。
     *
     * @param dir 插件目录
     * @returns 插件 manifest
     */
    private async readManifest(dir: string): Promise<PluginManifest> {
        const raw = JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8')) as unknown
        const parsed = pluginManifestSchema.safeParse(raw)
        if (!parsed.success) {
            throw new AppError('BAD_REQUEST', `plugin.json 校验失败：${parsed.error.message}`)
        }
        return parsed.data
    }

    /**
     * 校验 manifest 的版本、依赖与入口路径。
     *
     * 入口按解析后的真实路径判断是否越出插件目录：只检查字符串里的 `..` 会漏掉
     * `a/../../x.js` 这类写法。给出 `dir` 时还会确认入口文件确实存在。
     *
     * @param manifest 插件 manifest
     * @param dir 插件目录；预览与安装时传入
     * @returns 无
     */
    private assertManifest(manifest: PluginManifest, dir?: string): void {
        if (manifest.apiVersion !== 1) {
            throw new AppError(
                'CONFLICT',
                `插件 API 版本 ${String(manifest.apiVersion)} 与宿主 1 不兼容`,
            )
        }
        if (manifest.dependsOn.includes(manifest.id)) {
            throw new AppError('BAD_REQUEST', '插件不能依赖自身')
        }
        if (new Set(manifest.dependsOn).size !== manifest.dependsOn.length) {
            throw new AppError('BAD_REQUEST', '插件依赖列表存在重复项')
        }
        const base = dir ? resolve(dir) : null
        for (const entry of [manifest.engine, manifest.renderer]) {
            if (!entry) {
                continue
            }
            if (entry.startsWith('/') || entry.includes('\\')) {
                throw new AppError('BAD_REQUEST', '插件入口必须是插件目录内的相对路径')
            }
            if (!base) {
                continue
            }
            const target = resolve(base, entry)
            const relativePath = relative(base, target)
            if (relativePath.startsWith('..') || relativePath.length === 0) {
                throw new AppError('BAD_REQUEST', '插件入口必须是插件目录内的相对路径')
            }
            if (!existsSync(target)) {
                throw new AppError('BAD_REQUEST', `插件入口不存在：${entry}`)
            }
        }
    }

    /**
     * 注册插件管理路由。
     *
     * @returns 无
     */
    private registerRoutes(): void {
        this.router.get(listPluginsRoute, () => ({ items: this.list() }))
        this.router.post(previewPluginRoute, (ctx) => this.preview(ctx.body))
        this.router.post(installPluginRoute, (ctx) => this.install(ctx.body))
        this.router.patch(setPluginEnabledRoute, (ctx) =>
            this.setEnabled(ctx.params.pluginId, ctx.body.enabled),
        )
        this.router.delete(uninstallPluginRoute, (ctx) =>
            this.uninstall(ctx.params.pluginId, ctx.body.removeData),
        )
        this.router.get(getPluginSettingsRoute, (ctx) => this.getSettings(ctx.params.pluginId))
        this.router.put(updatePluginSettingsRoute, (ctx) =>
            this.updateSettings(ctx.params.pluginId, ctx.body.values),
        )
    }

    /**
     * 判断插件是否声明了可读的设置表单。
     *
     * 清单项在列表接口里返回，这里只做一次存在性判断，不解析文件内容；
     * 真正的解析留给读取设置的路由，避免列插件时把所有表单读进内存。
     *
     * @param manifest 插件 manifest
     * @param dir 插件目录；内置插件为 null
     * @returns 是否声明且文件存在
     */
    private declaresSettings(manifest: PluginManifest, dir: string | null): boolean {
        const declared = manifest.contributes.settings
        if (!declared || !dir) {
            return false
        }
        const base = resolve(dir)
        const target = resolve(base, declared)
        const relativePath = relative(base, target)
        if (relativePath.startsWith('..') || relativePath.length === 0) {
            return false
        }
        return existsSync(target)
    }

    /**
     * 读取插件设置表单。
     *
     * @param pluginId 插件标识
     * @returns 表单定义；未声明时返回 null
     * @throws {AppError} 插件不存在时抛出
     */
    private async settingsFormOf(pluginId: string): Promise<PluginSettingsForm | null> {
        const installed = this.installed.get(pluginId)
        if (installed) {
            return readSettingsForm(installed.dir, installed.manifest)
        }
        const builtin = this.builtins.find((item) => item.manifest.id === pluginId)
        if (!builtin) {
            throw new AppError('NOT_FOUND', '插件不存在')
        }
        // 内置插件没有独立安装目录：声明了设置表单但读不到文件，按未声明处理。
        return readSettingsForm(null, builtin.manifest)
    }

    /**
     * 读取插件设置：表单定义与补全默认值后的当前值。
     *
     * @param pluginId 插件标识
     * @returns 设置读数
     * @throws {AppError} 插件不存在或未声明设置表单时抛出
     */
    async getSettings(pluginId: string): Promise<PluginSettingsState> {
        const form = await this.settingsFormOf(pluginId)
        if (!form) {
            throw new AppError('NOT_FOUND', '插件未声明设置表单')
        }
        return {
            pluginId,
            form,
            values: withSettingsDefaults(form, readSettingsValues(this.dataDir, pluginId)),
        }
    }

    /**
     * 保存插件设置：按表单校验后写入插件数据目录。
     *
     * @param pluginId 插件标识
     * @param values 提交的值
     * @returns 保存后的设置读数
     * @throws {AppError} 插件不存在、未声明设置或值不合法时抛出
     */
    async updateSettings(
        pluginId: string,
        values: Record<string, unknown>,
    ): Promise<PluginSettingsState> {
        const form = await this.settingsFormOf(pluginId)
        if (!form) {
            throw new AppError('NOT_FOUND', '插件未声明设置表单')
        }
        const resolution = resolvePluginSettings(form, values)
        if (resolution.problems.length > 0) {
            throw new AppError('BAD_REQUEST', resolution.problems.join('；'))
        }
        writeSettingsValues(this.dataDir, pluginId, resolution.values)
        return {
            pluginId,
            form,
            values: withSettingsDefaults(form, resolution.values),
        }
    }

    /**
     * 把内部形态转换成契约清单项。
     *
     * @param manifest 插件 manifest
     * @param state 运行状态
     * @returns 清单项
     */
    private toSummary(
        manifest: PluginManifest,
        state: {
            source: PluginSource
            enabled: boolean
            status: PluginStatus
            installedAt: number
            error: string | null
            dirName?: string | null
            toggleable?: boolean
            /** 插件目录；用于判定是否声明了设置表单 */
            dir?: string | null
        },
    ): PluginSummary {
        return {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            apiVersion: manifest.apiVersion,
            description: manifest.description ?? null,
            permissions: manifest.permissions,
            dependsOn: manifest.dependsOn,
            activation: manifest.activation,
            hooks: manifest.hooks,
            source: state.source,
            status: state.status,
            enabled: state.enabled,
            toggleable: state.toggleable ?? true,
            bundled: manifest.bundled,
            hasEngine: Boolean(manifest.engine),
            hasRenderer: Boolean(manifest.renderer),
            dirName: state.dirName ?? null,
            rendererEntry: manifest.renderer ?? null,
            engineEntry: manifest.engine ?? null,
            hasSettings: this.declaresSettings(manifest, state.dir ?? null),
            installedAt: state.installedAt,
            error: state.error,
        }
    }
}

/**
 * 创建插件管理器。
 *
 * @param options 宿主与目录
 * @returns 插件管理器
 */
export function createPluginManager(options: PluginManagerOptions): PluginManager {
    return new PluginManager(options)
}

/**
 * 原子改名；Windows Defender 或索引器短暂占用目标文件时重试。
 *
 * @param from 源路径
 * @param to 目标路径
 * @returns 无
 * @throws {NodeJS.ErrnoException} 非瞬时错误或重试耗尽时抛出
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
    const retryableCodes = new Set(['EBUSY', 'EPERM', 'EACCES'])
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            await rename(from, to)
            return
        } catch (error) {
            const code = readErrorCode(error)
            if (!code || !retryableCodes.has(code) || attempt === 4) {
                throw error
            }
            await new Promise((resolveDelay) => {
                setTimeout(resolveDelay, 40 * (attempt + 1))
            })
        }
    }
}
