import {
    hasPluginPermission,
    type PluginSummary,
    type RequestMethod,
    type Settings,
} from '@picturex/contracts'
import type { RendererPluginContribution, RendererPluginHost } from '@picturex/plugin-sdk'
import {
    isRendererPluginRegistered,
    registerRendererPlugin,
    unregisterRendererPlugin,
} from '@picturex/renderer/lib/plugin-registry'
import { createRequest, requestData } from '@picturex/renderer/lib/api/core'
import { listPlugins } from '@picturex/renderer/lib/engine'
import { notifyError, notifyInfo, notifySuccess } from '@picturex/renderer/lib/notify'
import { requestView } from '@picturex/renderer/lib/navigation'
import { t } from '@picturex/renderer/lib/i18n'

/** Pixiv 渲染层插件标识。 */
const PIXIV_PLUGIN_ID = 'pixiv'

/** 正在同步的 Promise，避免连续设置变更重复 import。 */
let syncing: Promise<void> | null = null

/** 最近一次同步使用的设置，插件变更事件据此重新拉取列表。 */
let lastSettings: Settings | null = null

/** 已加载的外部插件：标识到版本与目录的快照。 */
const loadedExternal = new Map<string, string>()

/** 是否已经绑定引擎插件变更事件。 */
let changeListenerInstalled = false

/**
 * 加载内置矩阵插件。
 *
 * @param enabled 是否启用
 * @returns 无
 */
async function syncBuiltinPlugins(enabled: boolean): Promise<void> {
    if (enabled) {
        if (isRendererPluginRegistered(PIXIV_PLUGIN_ID)) {
            return
        }
        try {
            const module = await import('@picturex/plugin-pixiv/renderer')
            registerRendererPlugin(module.pixivRendererPlugin)
        } catch (caught) {
            console.error('[plugin] Pixiv 渲染层加载失败', caught)
        }
        return
    }
    if (isRendererPluginRegistered(PIXIV_PLUGIN_ID)) {
        unregisterRendererPlugin(PIXIV_PLUGIN_ID)
    }
}

/**
 * 计算外部插件渲染层入口地址。
 *
 * @param plugin 插件清单项
 * @returns 入口 URL；无法拼出时返回 null
 */
function rendererEntryUrl(plugin: PluginSummary): string | null {
    if (!plugin.dirName || !plugin.rendererEntry) {
        return null
    }
    const base =
        location.protocol === 'app:'
            ? `app://shell/plugins/${plugin.dirName}`
            : `/__plugins/${plugin.dirName}`
    const entry = plugin.rendererEntry.replace(/^\.?[\\/]/, '')
    return `${base}/${entry}`
}

/**
 * 为外部插件构造受限宿主。
 *
 * manifest 原样透传（此前渲染层宿主把权限清成空数组，插件看到的能力声明
 * 与安装时展示的不一致）。每项能力都按 manifest 声明的权限校验，未声明即报错。
 *
 * @param plugin 插件清单项
 * @returns 渲染层插件宿主
 */
function createRendererHost(plugin: PluginSummary): RendererPluginHost {
    /**
     * 校验一项渲染层能力是否已声明。
     *
     * @param permission 权限字符串
     * @returns 无
     * @throws {Error} 未声明时抛出
     */
    function requirePermission(permission: string): void {
        if (!hasPluginPermission(plugin.permissions, 'renderer', permission)) {
            throw new Error(`插件 ${plugin.id} 未声明 ${permission} 权限，宿主拒绝该调用`)
        }
    }

    return {
        id: plugin.id,
        manifest: {
            id: plugin.id,
            name: plugin.name,
            version: plugin.version,
            apiVersion: plugin.apiVersion,
            description: plugin.description ?? undefined,
            activation: plugin.activation,
            permissions: plugin.permissions,
            contributes: {},
            bundled: plugin.bundled,
            dependsOn: plugin.dependsOn,
            hooks: plugin.hooks,
        },
        t,
        notify: {
            info: (message) => {
                requirePermission('notify')
                notifyInfo(message)
            },
            success: (message) => {
                requirePermission('notify')
                notifySuccess(message)
            },
            error: (message) => {
                requirePermission('notify')
                notifyError(message)
            },
        },
        navigate: (view) => {
            requirePermission('navigate')
            requestView(view as never)
        },
        invoke: <T>(
            path: string,
            options?: {
                method?: RequestMethod
                query?: Record<string, string>
                body?: unknown
            },
        ) => {
            requirePermission('engine.invoke')
            return requestData<T>(
                createRequest(options?.method ?? 'GET', path, {
                    query: options?.query,
                    body: options?.body,
                }),
            )
        },
    }
}

/**
 * 加载一个外部渲染层插件。
 *
 * @param plugin 插件清单项
 * @returns 无
 */
async function loadExternalPlugin(plugin: PluginSummary): Promise<void> {
    const url = rendererEntryUrl(plugin)
    if (!url) {
        return
    }
    const versionKey = `${plugin.version}@${plugin.dirName ?? ''}`
    if (loadedExternal.get(plugin.id) === versionKey) {
        return
    }
    if (isRendererPluginRegistered(plugin.id)) {
        unregisterRendererPlugin(plugin.id)
        loadedExternal.delete(plugin.id)
    }
    try {
        const module = (await import(/* @vite-ignore */ url)) as {
            default?: unknown
            activate?: unknown
        }
        const activate = module.default ?? module.activate
        if (typeof activate !== 'function') {
            throw new Error('渲染层入口没有导出默认激活函数')
        }
        const contribution = (await activate(createRendererHost(plugin))) as
            RendererPluginContribution | undefined
        if (!contribution) {
            return
        }
        registerRendererPlugin({ ...contribution, id: plugin.id })
        loadedExternal.set(plugin.id, versionKey)
    } catch (caught) {
        console.error(`[plugin] ${plugin.id} 渲染层加载失败`, caught)
    }
}

/**
 * 同步外部插件：按清单启用状态加载，移除已禁用或已卸载的插件。
 *
 * @returns 无
 */
async function syncExternalPlugins(): Promise<void> {
    let items: PluginSummary[]
    try {
        items = (await listPlugins()).items
    } catch {
        // 引擎尚未就绪时跳过，下一次设置变更或插件事件会再试。
        return
    }
    const desired = new Map<string, PluginSummary>()
    for (const plugin of items) {
        if (
            plugin.enabled &&
            plugin.source !== 'builtin' &&
            plugin.hasRenderer &&
            plugin.rendererEntry &&
            plugin.dirName
        ) {
            desired.set(plugin.id, plugin)
        }
    }
    for (const id of [...loadedExternal.keys()]) {
        if (!desired.has(id)) {
            unregisterRendererPlugin(id)
            loadedExternal.delete(id)
        }
    }
    for (const plugin of desired.values()) {
        await loadExternalPlugin(plugin)
    }
}

/**
 * 绑定引擎插件变更事件；只绑定一次。
 *
 * @returns 无
 */
function installChangeListener(): void {
    if (changeListenerInstalled) {
        return
    }
    const bridge = typeof window === 'undefined' ? undefined : window.picturex
    if (!bridge) {
        return
    }
    changeListenerInstalled = true
    bridge.engine.onEvent((event) => {
        if (event.type !== 'plugins.changed' || !lastSettings) {
            return
        }
        void syncRendererPlugins(lastSettings)
    })
}

/**
 * 按设置同步渲染层插件。
 *
 * 内置插件仍由设置开关驱动；外部插件按引擎插件清单的启用状态加载。
 * 加载失败只记录错误，不影响宿主其余功能。
 *
 * @param settings 当前设置快照
 * @returns 无
 */
export async function syncRendererPlugins(settings: Settings): Promise<void> {
    lastSettings = settings
    installChangeListener()
    if (syncing) {
        await syncing
        return
    }
    syncing = (async () => {
        await syncBuiltinPlugins(settings.pixivEnabled)
        await syncExternalPlugins()
    })().finally(() => {
        syncing = null
    })
    await syncing
}
