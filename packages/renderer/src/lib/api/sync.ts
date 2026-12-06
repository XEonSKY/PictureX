import type { SyncCompact, SyncConflict, SyncRun, SyncStatus } from '@picturex/contracts'
import {
    buildPath,
    clearSyncConflictsRoute,
    compactSyncRoute,
    getSyncStatusRoute,
    listSyncConflictsRoute,
    runSyncRoute,
} from '@picturex/contracts'
import { createRequest, requestData } from './core'

/**
 * 读取相册同步状态。
 *
 * @param albumId 相册 ID
 * @returns 设备、冲突与日志段统计
 */
export function getSyncStatus(albumId: string): Promise<SyncStatus> {
    return requestData<SyncStatus>(createRequest('GET', buildPath(getSyncStatusRoute, { albumId })))
}

/**
 * 执行一次相册同步。
 *
 * @param albumId 相册 ID
 * @returns 合并结果
 */
export function runSync(albumId: string): Promise<SyncRun> {
    return requestData<SyncRun>(createRequest('POST', buildPath(runSyncRoute, { albumId })))
}

/**
 * 压缩相册：生成新快照并清理已合并的日志段。
 *
 * @param albumId 相册 ID
 * @returns 新修订号与清理段数
 */
export function compactSync(albumId: string): Promise<SyncCompact> {
    return requestData<SyncCompact>(createRequest('POST', buildPath(compactSyncRoute, { albumId })))
}

/**
 * 读取合并冲突。
 *
 * @param albumId 相册 ID
 * @returns 最近冲突
 */
export function listSyncConflicts(albumId: string): Promise<{ items: SyncConflict[] }> {
    return requestData<{ items: SyncConflict[] }>(
        createRequest('GET', buildPath(listSyncConflictsRoute, { albumId })),
    )
}

/**
 * 清除合并冲突。
 *
 * @param albumId 相册 ID
 * @returns 删除条数
 */
export function clearSyncConflicts(albumId: string): Promise<{ removed: number }> {
    return requestData<{ removed: number }>(
        createRequest('DELETE', buildPath(clearSyncConflictsRoute, { albumId })),
    )
}
