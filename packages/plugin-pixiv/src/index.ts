import type { PluginManifest } from '@picturex/contracts'
import type { ExternalEnginePlugin } from '@picturex/plugin-api'
import packageInfo from '../package.json'
import { createPixivPlugin } from './plugin'

/** 插件版本：直接取包版本，保证与工作区其它包一致。 */
const pluginVersion: string = packageInfo.version

/** Pixiv 插件 manifest：内置插件与外部插件共用同一份元数据。 */
const pixivManifest: PluginManifest = {
    id: 'pixiv',
    name: 'Pixiv 集成',
    version: pluginVersion,
    apiVersion: 1,
    description: 'Pixiv 登录、收藏同步、下载与图片代理',
    engine: 'builtin',
    renderer: 'builtin',
    activation: { onStartup: true, settingsKey: 'pixivEnabled' },
    permissions: {
        engine: ['net:fetch:i.pximg.net', 'net:fetch:*.pximg.net', 'routes', 'tasks'],
        renderer: ['engine.invoke', 'notify', 'navigate'],
    },
    contributes: {},
    bundled: true,
    dependsOn: [],
    hooks: {},
}

/**
 * 创建 Pixiv 外部插件定义。
 *
 * 组合根在创建引擎时传入；关闭 `pixiv.enabled` 后引擎热卸载本插件，
 * 数据表与用户凭据保留，重新开启后继续可用。
 *
 * @returns 外部插件定义
 */
export function createPixivEnginePlugin(): ExternalEnginePlugin {
    return {
        id: 'pixiv',
        name: 'Pixiv 集成',
        description: 'Pixiv 登录、收藏同步、下载与图片代理',
        version: pluginVersion,
        apiVersion: 1,
        manifest: pixivManifest,
        enabled: (settings) => settings.pixivEnabled,
        load: (ctx) => createPixivPlugin(ctx),
    }
}

export { createPixivPlugin } from './plugin'
export { pixivSchema } from './schema'
