/**
 * 缩略图 pack 的存在性与完整性校验。
 *
 * 缩略图索引（全局 thumbs.db.thumb_index）与 pack 字节是两套存储：数据根被清理、磁盘写满
 * 或进程被强杀时，索引行仍标着 ready，pack 却可能缺失、为空或只剩半截。此时若只
 * 依赖索引状态，分析/预热会认为「已生成」而永远不再重建，表现为封面和缩略图长期
 * 空白。本模块把「pack 是否真的可读」判断与「把失效索引打回待生成」收敛到一处，
 * 供缩略图读取、预热、分析与回收复用。
 */
import { unlinkSync, statSync } from 'node:fs'
import type { AppDatabase } from '../../database'
import { thumbsPrepare } from '../../database/thumbs'
import { inspectLocalFile, logLocalFileIssueOnce, type LocalFileState } from '../local-file'
import { thumbPackMagic } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'

/** 缩略图 pack 健康状态。 */
export interface ThumbPackHealth {
    /** 是否可以直接读取 */
    readonly usable: boolean
    /** 文件状态：ready / missing / empty / invalid */
    readonly state: LocalFileState
    /** pack 绝对路径 */
    readonly path: string
    /** 文件字节数；缺失时为 0 */
    readonly size: number
    /** 物理版本键，供读取方缓存失效；不可用时为 missing */
    readonly revision: string
}

/** 每个缓存根与档位最近一次观察到的 pack 可用性，用于避免重复重置索引。 */
const packEpoch = new Map<string, 'ready' | 'invalid'>()

/** pack 健康结果的缓存时长：首屏同一档位会被数百个请求查询，1.5s 内复用一次探测。 */
const healthTtlMs = 1_500

/** 最近的 pack 健康探测结果。 */
const healthCache = new Map<
    string,
    { at: number; health: ThumbPackHealth; size: number; mtimeMs: number; ino: number }
>()

/**
 * 失效 pack 健康缓存。
 *
 * 写入、压缩与删除 pack 后必须调用，否则 1.5s 内可能仍返回旧 revision。
 *
 * @param cacheRoot 缓存根目录；省略时清空全部
 * @param size 尺寸档位；省略时清理该缓存根的全部档位
 * @returns 无
 */
export function invalidateThumbPackHealth(cacheRoot?: string, size?: ThumbSize): void {
    if (cacheRoot === undefined) {
        healthCache.clear()
        return
    }
    if (size !== undefined) {
        healthCache.delete(`${cacheRoot}|${String(size)}`)
        return
    }
    const prefix = `${cacheRoot}|`
    for (const key of healthCache.keys()) {
        if (key.startsWith(prefix)) {
            healthCache.delete(key)
        }
    }
}

/**
 * 探测缩略图 pack 的存在性与完整性，不修改任何状态。
 *
 * pack 至少要有魔数头加一条长度头，因此最小字节数为魔数长度 + 1；
 * 魔数不匹配视为损坏，避免把半截文件当成可用 pack 去读取。
 *
 * @param cacheRoot 缓存根目录
 * @param size 尺寸档位
 * @returns pack 健康状态
 */
function inspectThumbPack(cacheRoot: string, size: ThumbSize): ThumbPackHealth {
    const path = thumbPackPath(cacheRoot, size)
    const inspection = inspectLocalFile(path, {
        minBytes: thumbPackMagic.length + 1,
        magic: thumbPackMagic,
    })
    if (inspection.state !== 'ready') {
        return {
            usable: false,
            state: inspection.state,
            path,
            size: inspection.size,
            revision: 'missing',
        }
    }
    return {
        usable: true,
        state: 'ready',
        path,
        size: inspection.size,
        revision: `${String(inspection.size)}-${String(inspection.mtimeMs)}`,
    }
}

/**
 * 把某个档位下标记为 ready 的索引行打回 pending，触发重新生成。
 *
 * 只动状态不动文件；正在读取的行不受影响。重置后预热与分析任务会重新捡起这些资产。
 *
 * @param database 应用数据库
 * @param size 尺寸档位
 * @returns 被重置的行数
 */
function markThumbRowsPending(database: AppDatabase, size: ThumbSize): number {
    const result = thumbsPrepare(
        database,
        "UPDATE thumb_index SET state = 'pending' WHERE size = ? AND state = 'ready'",
    ).run(size)
    return Number(result.changes)
}

/**
 * 校验缩略图 pack，并在首次发现缺失或损坏时把失效索引打回待生成。
 *
 * 同一缓存根同一档位连续多次遇到不可用 pack 时只做一次全表重置与一次日志，
 * 避免整页缩略图请求反复写库或刷日志；pack 恢复可用后再次丢失会重新触发。
 *
 * @param database 应用数据库
 * @param cacheRoot 缓存根目录
 * @param size 尺寸档位
 * @returns pack 健康状态
 */
export function ensureThumbPackIndex(
    database: AppDatabase,
    cacheRoot: string,
    size: ThumbSize,
): ThumbPackHealth {
    const key = `${cacheRoot}|${String(size)}`
    const now = Date.now()
    const cached = healthCache.get(key)
    if (cached) {
        // 增量校验：TTL 过期后先只 stat；文件大小/mtime/ino 都没变就沿用旧结论，
        // 不再重复读魔数。pack 被重写时三者至少之一会变化，才会走完整探测。
        if (now - cached.at >= healthTtlMs) {
            try {
                const stat = statSync(cached.health.path)
                if (
                    stat.size === cached.size &&
                    stat.mtimeMs === cached.mtimeMs &&
                    stat.ino === cached.ino
                ) {
                    cached.at = now
                    return cached.health
                }
            } catch {
                // stat 失败说明文件被删：走完整探测给出准确状态。
            }
        } else {
            return cached.health
        }
    }
    const health = inspectThumbPack(cacheRoot, size)
    const stat = (() => {
        try {
            return statSync(health.path)
        } catch {
            return null
        }
    })()
    healthCache.set(key, {
        at: now,
        health,
        size: stat?.size ?? -1,
        mtimeMs: stat?.mtimeMs ?? -1,
        ino: stat?.ino ?? -1,
    })
    if (health.usable) {
        packEpoch.set(key, 'ready')
        return health
    }
    if (packEpoch.get(key) !== 'invalid') {
        packEpoch.set(key, 'invalid')
        const reset = markThumbRowsPending(database, size)
        logLocalFileIssueOnce(
            `thumbs:${key}`,
            '缩略图 pack 缺失或损坏，已标记待重建',
            `${health.state} ${health.path}（重置 ${String(reset)} 行）`,
        )
    }
    return health
}

/**
 * 删除损坏的 pack 文件，让下次写入重新建一份干净的。
 *
 * 只处理「存在但不合法」的文件；真正缺失时无需动作。删除失败按已处理对待，
 * 写入方的追加逻辑会自动重建文件。
 *
 * @param cacheRoot 缓存根目录
 * @param size 尺寸档位
 * @returns 是否真的删除了文件
 */
export function removeCorruptThumbPack(cacheRoot: string, size: ThumbSize): boolean {
    const health = inspectThumbPack(cacheRoot, size)
    if (health.state === 'ready' || health.state === 'missing') {
        return false
    }
    try {
        unlinkSync(health.path)
        invalidateThumbPackHealth(cacheRoot, size)
        return true
    } catch {
        return false
    }
}
