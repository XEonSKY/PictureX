import type {
    ClearCacheResult,
    ClearCacheScope,
    ClearLogsResult,
    ExportLogsResult,
    LogFileContent,
    LogFileList,
    StorageInfo,
    SystemDiagnostics,
    SystemInfo,
    WarmThumbnailsResult,
} from '../../contracts'
import {
    buildQueryObject,
    clearCacheRoute,
    clearLogsRoute,
    exportLogsRoute,
    getDiagnosticsRoute,
    listLogFilesRoute,
    purgeThumbnailsRoute,
    readLogFileRoute,
    storageInfoRoute,
    systemInfoRoute,
    warmThumbnailsRoute,
} from '../../contracts'
import { createRequest, requestData } from './core'

/**
 * 预热相册缩略图。
 *
 * @param albumId 相册 ID
 * @param size 缩略图尺寸
 * @param seqs 可选，仅预热这些资产序号
 * @param signal 可选取消信号；切相册后中止旧相册的预热
 * @returns 处理数量
 */
export function warmThumbnails(
    albumId: string,
    size: 64 | 256 | 1024 | 2048 | 4096 = 256,
    seqs?: number[],
    signal?: AbortSignal,
): Promise<WarmThumbnailsResult> {
    return requestData<WarmThumbnailsResult>(
        createRequest(
            warmThumbnailsRoute,
            { albumId },
            {
                body: seqs && seqs.length > 0 ? { size, seqs } : { size },
            },
        ),
        { signal },
    )
}

/**
 * 清理相册缩略图索引。
 *
 * @param albumId 相册 ID
 * @returns 清理数量
 */
export function purgeThumbnails(albumId: string): Promise<{ removed: number }> {
    return requestData<{ removed: number }>(createRequest(purgeThumbnailsRoute, { albumId }))
}

/**
 * 读取系统信息。
 *
 * @returns 系统信息
 */
export function getSystemInfo(): Promise<SystemInfo> {
    return requestData<SystemInfo>(createRequest(systemInfoRoute))
}

/**
 * 读取存储与缓存信息。
 *
 * @returns 存储信息
 */
export function getStorageInfo(): Promise<StorageInfo> {
    return requestData<StorageInfo>(createRequest(storageInfoRoute))
}

/**
 * 读取运行诊断快照。
 *
 * 数据来自引擎的只读诊断路由：数据库大小、缩略图条目、
 * 最新日志文件以及各类任务的数量分布。
 *
 * @returns 运行诊断快照
 */
export function getDiagnostics(): Promise<SystemDiagnostics> {
    return requestData<SystemDiagnostics>(createRequest(getDiagnosticsRoute))
}

/**
 * 读取引擎日志文件列表。
 *
 * 文件按修改时间从新到旧排序，轮转后的归档也在列表内。
 *
 * @returns 日志目录与文件条目
 */
export function listLogFiles(): Promise<LogFileList> {
    return requestData<LogFileList>(createRequest(listLogFilesRoute))
}

/**
 * 读取某个日志文件的尾部若干行。
 *
 * @param name 日志文件名
 * @param lines 读取的最大行数，默认由引擎决定
 * @returns 文件名、字节数与文本行
 * @throws {EngineRequestError} 文件名非法或文件不存在时抛出
 */
export function readLogFile(name: string, lines?: number): Promise<LogFileContent> {
    const query = buildQueryObject({ lines: lines === undefined ? undefined : String(lines) })
    return requestData<LogFileContent>(createRequest(readLogFileRoute, { name }, { query }))
}

/**
 * 清空引擎日志文件。
 *
 * @returns 删除数量与回收字节数
 */
export function clearEngineLogs(): Promise<ClearLogsResult> {
    return requestData<ClearLogsResult>(createRequest(clearLogsRoute))
}

/**
 * 把引擎日志打包成 zip。
 *
 * 导出文件写在数据目录的 exports 下，返回绝对路径供界面展示。
 *
 * @returns 导出路径、文件数与字节数
 */
export function exportEngineLogs(): Promise<ExportLogsResult> {
    return requestData<ExportLogsResult>(createRequest(exportLogsRoute))
}

/**
 * 按范围清理缩略图或远程缓存。
 *
 * @param scopes 需要清理的缓存范围
 * @returns 清理结果
 */
export function clearStorageCache(scopes: ClearCacheScope[]): Promise<ClearCacheResult> {
    return requestData<ClearCacheResult>(createRequest(clearCacheRoute, {}, { body: { scopes } }))
}
