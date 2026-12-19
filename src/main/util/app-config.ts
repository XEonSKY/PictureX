import { join } from 'node:path'
import type { Settings } from '../../renderer/contracts'
import { readConfigFile, writeConfigDataDir } from '../engine/service'

/**
 * `config.json` 结构。
 *
 * 位于 Electron 数据目录，用户不可修改；`dataDir` 为数据目录指针，
 * 为 null 时使用默认数据目录；`settings` 为扁平设置快照，磁盘上按功能分组。
 */
export interface AppConfig {
    /** 结构版本 */
    readonly version: number
    /** 数据目录绝对路径；null 表示使用默认目录 */
    readonly dataDir: string | null
    /** 引擎设置快照 */
    readonly settings: Settings
}

/**
 * 配置文件路径。
 *
 * @param configDir Electron 数据目录
 * @returns `config.json` 绝对路径
 */
export function appConfigPath(configDir: string): string {
    return join(configDir, 'config.json')
}

/**
 * 读取配置；文件缺失或损坏时返回默认结构。
 *
 * 磁盘上的分组结构由运行时统一解析，调用方拿到的是扁平设置快照。
 *
 * @param configDir Electron 数据目录
 * @returns 配置内容
 */
export function readAppConfig(configDir: string): AppConfig {
    return readConfigFile(appConfigPath(configDir))
}

/**
 * 只切换数据目录指针。
 *
 * 设置由引擎进程维护，主进程手里那份快照可能已经过期；整份写回会把引擎刚保存的
 * 设置回退掉，所以这里只改 `dataDir`，其余字段沿用磁盘值。
 *
 * @param configDir Electron 数据目录
 * @param dataDir 数据目录绝对路径；null 表示回到默认目录
 * @returns 无
 */
export function writeAppConfigDataDir(configDir: string, dataDir: string | null): void {
    writeConfigDataDir(appConfigPath(configDir), dataDir)
}
