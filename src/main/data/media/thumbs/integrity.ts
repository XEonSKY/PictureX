/**
 * 缩略图 pack 的存在性与完整性校验。
 *
 * 索引行标 `ready` 但 pack 缺失/损坏时删除这些失效行，预热与分析任务会按「无行即未缓存」重建。
 */
import { statSync, unlinkSync } from 'node:fs'
import { openThumbsCacheDatabase } from '../../database/thumbs'
import {
    inspectLocalFile,
    invalidateLocalFileInspectionCache,
    logLocalFileIssueOnce,
    type LocalFileState,
} from '../local-file'
import { repairThumbPackTail, thumbPackMagic } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'
import { invalidateThumbIndex } from './thumb-index'

/** 缩略图 pack 健康状态。 */
export interface ThumbPackHealth {
    /** 是否可以直接读取 */
    readonly usable: boolean
    /** 文件状态 */
    readonly state: LocalFileState
    /** pack 绝对路径 */
    readonly path: string
    /** 文件字节数；缺失时为 0 */
    readonly size: number
    /** 物理版本键；不可用时为 missing */
    readonly revision: string
}

const packEpoch = new Map<string, 'ready' | 'invalid'>()
const healthTtlMs = 1_500
const healthCache = new Map<
    string,
    { at: number; health: ThumbPackHealth; size: number; mtimeMs: number; ino: number }
>()
/** 正在进行的整包结构校验：同一档位并发读取只扫一次。 */
const validationInflight = new Map<string, Promise<ThumbPackHealth>>()

/**
 * 失效 pack 健康缓存。
 *
 * @param cacheRoot 缓存根；省略时清空全部
 * @param size 尺寸档位；省略时清理该缓存根全部档位
 * @returns 无
 */
export function invalidateThumbPackHealth(cacheRoot?: string, size?: ThumbSize): void {
    if (cacheRoot === undefined) {
        healthCache.clear()
        validationInflight.clear()
        return
    }
    if (size !== undefined) {
        const key = `${cacheRoot}|${String(size)}`
        healthCache.delete(key)
        validationInflight.delete(key)
        return
    }
    const prefix = `${cacheRoot}|`
    for (const key of healthCache.keys()) {
        if (key.startsWith(prefix)) {
            healthCache.delete(key)
        }
    }
    for (const key of validationInflight.keys()) {
        if (key.startsWith(prefix)) {
            validationInflight.delete(key)
        }
    }
}

/**
 * 探测缩略图 pack 的存在性与完整性。
 *
 * @param cacheRoot 缓存根
 * @param size 尺寸档位
 * @param part 分片序号
 * @returns pack 健康状态
 */
function inspectThumbPack(cacheRoot: string, size: ThumbSize, part = 0): ThumbPackHealth {
    const path = thumbPackPath(cacheRoot, size, part)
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
 * 校验缩略图 pack，首次发现缺失/损坏时删除该档位的失效索引行。
 *
 * @param cacheRoot 缓存根
 * @param size 尺寸档位
 * @returns pack 健康状态
 */
export async function ensureThumbPackIndex(
    cacheRoot: string,
    size: ThumbSize,
): Promise<ThumbPackHealth> {
    const key = `${cacheRoot}|${String(size)}`
    const cached = healthCache.get(key)
    if (cached && Date.now() - cached.at < healthTtlMs) {
        return cached.health
    }
    const pending = validationInflight.get(key)
    if (pending) {
        return pending
    }
    const task = validateThumbPack(cacheRoot, size, key, cached).finally(() => {
        if (validationInflight.get(key) === task) {
            validationInflight.delete(key)
        }
    })
    validationInflight.set(key, task)
    return task
}

/**
 * 真正执行一次健康探测；仅由 {@link ensureThumbPackIndex} 在无在途校验时调用。
 *
 * @param cacheRoot 缓存根
 * @param size 尺寸档位
 * @param key 健康缓存键
 * @param cached 上一份健康缓存
 * @returns 健康状态
 */
async function validateThumbPack(
    cacheRoot: string,
    size: ThumbSize,
    key: string,
    cached:
        | { at: number; health: ThumbPackHealth; size: number; mtimeMs: number; ino: number }
        | undefined,
): Promise<ThumbPackHealth> {
    const now = Date.now()
    if (cached) {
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
            // 文件被删，走完整探测。
        }
    }
    const inspected = inspectThumbPack(cacheRoot, size)
    let health: ThumbPackHealth = inspected
    if (inspected.usable) {
        const repair = await repairThumbPackTail(inspected.path)
        if (!repair.valid) {
            health = {
                ...inspected,
                usable: false,
                state: 'invalid',
                revision: 'missing',
            }
        } else if (repair.trimmed || repair.size !== inspected.size) {
            // 只删除指向被截掉尾部的索引行，保留同一 pack 中前缀条目的缩略图。
            const db = openThumbsCacheDatabase(cacheRoot)
            db.prepare(
                `DELETE FROM thumbs
                 WHERE size = ? AND state = 'ready'
                   AND (offset IS NULL OR length IS NULL OR offset < ? OR offset + length > ?)`,
            ).run(size, thumbPackMagic.length, repair.size)
            invalidateThumbIndex(cacheRoot, undefined, size)
            try {
                const info = statSync(inspected.path)
                health = {
                    usable: true,
                    state: 'ready',
                    path: inspected.path,
                    size: repair.size,
                    revision: `${String(repair.size)}-${String(info.mtimeMs)}`,
                }
            } catch {
                health = { ...inspected, usable: false, state: 'invalid', revision: 'missing' }
            }
        }
    } else {
        health = {
            ...inspected,
            usable: false,
            state: inspected.state,
            revision: 'missing',
        }
    }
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
        const db = openThumbsCacheDatabase(cacheRoot)
        const result = db.prepare("DELETE FROM thumbs WHERE size = ? AND state = 'ready'").run(size)
        invalidateThumbIndex(cacheRoot, undefined, size)
        logLocalFileIssueOnce(
            `thumbs:${key}`,
            '缩略图 pack 缺失或损坏，已标记待重建',
            `${health.state} ${health.path}（重置 ${String(result.changes)} 行）`,
        )
    }
    return health
}

/**
 * 追加写入前清理损坏的 pack：只删明显无效的整包，缺失文件交给追加逻辑创建。
 *
 * @param cacheRoot 缓存根
 * @param size 尺寸档位
 * @returns 无
 */
export function prepareThumbPackForAppend(cacheRoot: string, size: ThumbSize): void {
    const inspection = inspectThumbPack(cacheRoot, size)
    if (inspection.state === 'invalid' || inspection.state === 'empty') {
        removeCorruptThumbPack(cacheRoot, size)
    }
}

/**
 * 追加写入成功后直接刷新健康缓存，避免下一次读取为此重新扫描整个 pack。
 *
 * @param cacheRoot 缓存根
 * @param size 尺寸档位
 * @returns 无
 */
export function noteThumbPackHealthy(cacheRoot: string, size: ThumbSize): void {
    const key = `${cacheRoot}|${String(size)}`
    const path = thumbPackPath(cacheRoot, size, 0)
    try {
        const info = statSync(path)
        const health: ThumbPackHealth = {
            usable: true,
            state: 'ready',
            path,
            size: info.size,
            revision: `${String(info.size)}-${String(info.mtimeMs)}`,
        }
        healthCache.set(key, {
            at: Date.now(),
            health,
            size: info.size,
            mtimeMs: info.mtimeMs,
            ino: info.ino,
        })
        packEpoch.set(key, 'ready')
    } catch {
        invalidateThumbPackHealth(cacheRoot, size)
    }
}

/**
 * 删除损坏的 pack 文件。
 *
 * @param cacheRoot 缓存根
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
        invalidateLocalFileInspectionCache(health.path)
        invalidateThumbPackHealth(cacheRoot, size)
        return true
    } catch {
        return false
    }
}
