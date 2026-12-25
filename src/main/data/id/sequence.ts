import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { acquireFileLock, albumWriteLockPath } from '../locks'
import { albumStateDir } from '../album/layout'
import { readSequenceState, writeSequenceState, type SequenceState } from '../album/sync-state'
import { nowSeconds } from '../util/time'

/** 序号状态（对外类型别名）。 */

/** 分配参数。 */
export interface AllocateOptions {
    /** 块大小，默认沿用上次 |
     * 256 */
    blockSize?: number
    /** 已知最大序号，用于恢复 */
    maxAssetSeq?: number
    /** 当前时间，便于测试 */
    now?: number
    /** 获取写入锁超时毫秒，默认 1000 */
    lockTimeoutMs?: number
}

/** 分配结果。 */
export interface SequenceRange {
    /** 起始序号（含） */
    start: number
    /** 结束序号（不含） */
    end: number
}

/**
 * 读取序号状态；`index.db` 尚未写入时回退旧的 `sequence.json` 一次。
 *
 * @param dataDir 相册数据目录
 * @returns 序号状态
 */
function readStateWithLegacy(dataDir: string): SequenceState {
    const current = readSequenceState(dataDir)
    if (current.next > 1) {
        return current
    }
    const legacyPath = join(albumStateDir(dataDir), 'sequence.json')
    if (!existsSync(legacyPath)) {
        return current
    }
    try {
        const raw = JSON.parse(readFileSync(legacyPath, 'utf8')) as Partial<SequenceState>
        return {
            next: Number.isInteger(raw.next) && (raw.next ?? 0) > 0 ? (raw.next as number) : 1,
            blockSize:
                Number.isInteger(raw.blockSize) && (raw.blockSize ?? 0) > 0
                    ? (raw.blockSize as number)
                    : 256,
            updatedAt: raw.updatedAt ?? nowSeconds(),
        }
    } catch {
        return current
    }
}

/**
 * 读取序号状态并分配一段连续序号，调用方必须已持有相册写入锁。
 *
 * @param dataDir 相册数据目录
 * @param count 申请数量
 * @param options 分配参数
 * @returns 分配的序号区间
 * @throws {RangeError} 数量非法时抛出
 */
export function allocateSequenceLocked(
    dataDir: string,
    count: number,
    options: AllocateOptions = {},
): SequenceRange {
    if (!Number.isInteger(count) || count < 1) {
        throw new RangeError('分配数量必须为正整数')
    }
    const state = readStateWithLegacy(dataDir)
    const blockSize = options.blockSize ?? state.blockSize
    const floor = (options.maxAssetSeq ?? 0) + 1
    let start = Math.max(state.next, floor)
    const offset = (start - 1) % blockSize
    if (offset + count > blockSize) {
        start += blockSize - offset
    }
    const end = start + count
    writeSequenceState(dataDir, {
        next: end,
        blockSize,
        updatedAt: options.now ?? Date.now(),
    })
    return { start, end }
}

/**
 * 在相册写入锁保护下分配一段连续序号。
 *
 * @param dataDir 相册数据目录
 * @param count 申请数量
 * @param options 分配参数
 * @returns 分配的序号区间
 * @throws {Error} 获取相册写入锁超时或数量非法时抛出
 */
export async function allocateSequence(
    dataDir: string,
    count: number,
    options: AllocateOptions = {},
): Promise<SequenceRange> {
    if (!Number.isInteger(count) || count < 1) {
        throw new RangeError('分配数量必须为正整数')
    }
    const lock = await acquireFileLock(albumWriteLockPath(dataDir), {
        now: options.now,
        timeoutMs: options.lockTimeoutMs,
    })
    try {
        return allocateSequenceLocked(dataDir, count, options)
    } finally {
        lock.release()
    }
}
