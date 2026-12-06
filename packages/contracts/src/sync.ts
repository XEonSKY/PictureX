import { z } from 'zod'
import { albumIdSchema } from './schemas'

/** 参与同步的设备摘要。 */
export const syncDeviceSchema = z.object({
    /** 设备 ID，8 位十六进制 */
    id: z.string(),
    /** 该设备在本相册的日志段数量 */
    segments: z.number().int().nonnegative(),
})

/** 相册同步状态。 */
export const syncStatusSchema = z.object({
    /** 相册 ID */
    albumId: albumIdSchema,
    /** 当前设备 ID */
    deviceId: z.string(),
    /** 写出过日志段的设备 */
    devices: z.array(syncDeviceSchema),
    /** 未处理的冲突数 */
    conflicts: z.number().int().nonnegative(),
    /** 日志段总数 */
    journalSegments: z.number().int().nonnegative(),
    /** 被隔离的损坏日志段数 */
    corruptedSegments: z.number().int().nonnegative(),
    /** 最近一次同步时间；从未同步为 null */
    lastSyncedAt: z.number().nullable(),
})

/** 一次同步合并的结果。 */
export const syncRunSchema = z.object({
    /** 相册 ID */
    albumId: albumIdSchema,
    /** 当前设备 ID */
    deviceId: z.string(),
    /** 实际应用的记录数 */
    applied: z.number().int().nonnegative(),
    /** 因旧于本地时钟而跳过的记录数 */
    skipped: z.number().int().nonnegative(),
    /** 新写入的冲突数 */
    conflicts: z.number().int().nonnegative(),
    /** 无法识别而忽略的记录数 */
    ignored: z.number().int().nonnegative(),
    /** 本次读到的设备数 */
    devices: z.number().int().nonnegative(),
    /** 相册当前修订号 */
    revision: z.number().int().nonnegative(),
})

/** 压缩结果。 */
export const syncCompactSchema = z.object({
    /** 相册 ID */
    albumId: albumIdSchema,
    /** 新修订号 */
    revision: z.number().int().nonnegative(),
    /** 已清理的日志段数 */
    removedSegments: z.number().int().nonnegative(),
})

/** 单条冲突记录。 */
export const syncConflictSchema = z.object({
    /** 冲突 ID */
    id: z.string(),
    /** 实体名 */
    entity: z.string(),
    /** 实体键（JSON 字符串） */
    key: z.string(),
    /** 本地值（JSON 字符串） */
    local: z.string().nullable(),
    /** 远端值（JSON 字符串） */
    remote: z.string().nullable(),
    /** 写入时间 */
    createdAt: z.number(),
})

/** 冲突列表。 */
export const syncConflictListSchema = z.object({
    items: z.array(syncConflictSchema),
})

/** 清除冲突的结果。 */
export const syncConflictClearSchema = z.object({
    /** 删除的冲突条数 */
    removed: z.number().int().nonnegative(),
})

/** 同步状态类型。 */
export type SyncStatus = z.output<typeof syncStatusSchema>

/** 同步结果类型。 */
export type SyncRun = z.output<typeof syncRunSchema>

/** 压缩结果类型。 */
export type SyncCompact = z.output<typeof syncCompactSchema>

/** 冲突记录类型。 */
export type SyncConflict = z.output<typeof syncConflictSchema>
