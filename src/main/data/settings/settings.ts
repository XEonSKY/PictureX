import { join } from 'node:path'
import { defaultSettings, settingsSchema, type Settings } from '../../../renderer/contracts'
import { clearConfigStoreCache, getConfigStore, type ConfigStore } from '../../service'
import { normalizePixivProxySettings } from './pixiv-proxy'

// 默认值只在契约里生成一次，core 直接再导出，避免多处手写字段表。
export { defaultSettings }

/**
 * 解析配置文件路径。
 *
 * 主进程启动时把 `PX_CONFIG_DIR` 设为 Electron 数据目录（userData），内核与主进程
 * 共用其中的 `config.json` 这唯一一份配置；未设置时退回数据目录，便于引擎独立运行与单测。
 *
 * @param dataDir 数据目录
 * @returns `config.json` 绝对路径
 */
function settingsPath(dataDir: string): string {
    const configured = process.env['PX_CONFIG_DIR']?.trim()
    return join(configured && configured.length > 0 ? configured : dataDir, 'config.json')
}

/**
 * 获取引擎共享的配置存储。
 *
 * 引擎内部通过点路径读写，例如 `store.get('pixiv.connection')`。
 *
 * @param dataDir 数据目录
 * @returns 配置存储
 */
export function getSettingsStore(dataDir: string): ConfigStore {
    return getConfigStore(settingsPath(dataDir))
}

/**
 * 读取设置；缺失或损坏时返回默认值。
 *
 * @param dataDir 数据目录
 * @returns 设置快照
 */
export function loadSettings(dataDir: string): Settings {
    return getSettingsStore(dataDir).snapshot()
}

/**
 * 原子写入设置并刷新缓存。
 *
 * 保存前统一做 Pixiv 与代理的联动归一化，任何调用方都不会写出互相矛盾的组合。
 *
 * @param dataDir 数据目录
 * @param settings 新设置
 * @returns 写入后的设置（含联动改写结果）
 * @throws {AppError} 设置非法，或代理已关闭却要求 Pixiv 走代理时抛出
 */
export function saveSettings(dataDir: string, settings: Settings): Settings {
    const parsed = normalizePixivProxySettings(settingsSchema.parse(settings))
    return getSettingsStore(dataDir).replace(parsed)
}

/**
 * 使缓存失效，下次读取从磁盘加载。
 *
 * @param dataDir 数据目录
 * @returns 无
 */
export function invalidateSettingsCache(dataDir: string): void {
    clearConfigStoreCache(settingsPath(dataDir))
}
