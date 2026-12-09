import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

/**
 * 插件数据目录。
 *
 * 插件自己的持久化数据、设置与存储都落在这里，卸载时可以整目录删除。
 *
 * @param dataDir 引擎数据目录
 * @param pluginId 插件标识
 * @returns 插件数据目录绝对路径
 */
export function pluginDataDir(dataDir: string, pluginId: string): string {
    return join(dataDir, 'plugin-data', pluginId)
}

/**
 * 读取 JSON 文件；不存在或内容损坏时返回兜底值。
 *
 * @param file 文件路径
 * @param fallback 兜底值
 * @returns 解析后的值
 */
export function readJsonFile<T>(file: string, fallback: T): T {
    try {
        return JSON.parse(readFileSync(file, 'utf8')) as T
    } catch {
        return fallback
    }
}

/**
 * 原子写入 JSON 文件。
 *
 * 先写同目录唯一临时名再改名：进程被杀或磁盘写满时不会留下半个文件，
 * 也不会把同目录其它写入的临时文件覆盖掉。
 *
 * @param file 文件路径
 * @param value 值
 * @returns 无
 */
export function writeJsonFile(file: string, value: unknown): void {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8')
    renameSync(temp, file)
}
