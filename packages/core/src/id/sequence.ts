import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { acquireFileLock, importLockPath } from '../locks'

/** 序号文件结构。 */
export interface SequenceState {
    /** 下一个可分配块起点 */
    next: number
    /** 块大小 */
    blockSize: number
    /** 更新时间 */
    updatedAt: number
}

/** 分配参数。 */
export interface AllocateOptions {
    /** 块大小，默认 256 */
    blockSize?: number
    /** 已知最大序号，用于恢复 */
    maxAssetSeq?: number
    /** 当前时间，便于测试 */
    now?: number
    /** 获取导入锁超时毫秒，默认 1000 */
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
 * 读取序号状态，缺失或非法时返回默认值。
 *
 * @param dataDir 相册数据目录（普通相册为 `<相册根>/.px`，关联相册为 link 目录）
 * @returns 序号状态
 */
export function readSequenceState(dataDir: string): SequenceState {
    const path = join(dataDir, 'metadata', 'sequence.json')
    if (!existsSync(path)) {
        return { next: 1, blockSize: 256, updatedAt: Date.now() }
    }
    let raw: Partial<SequenceState>
    try {
        raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SequenceState>
    } catch {
        // 序号文件损坏时按「从未分配」处理，由调用方传入的 maxAssetSeq 兜底。
        console.warn('[id] sequence.json 损坏，已按默认值继续')
        raw = {}
    }
    const next = Number.isInteger(raw.next) && (raw.next ?? 0) > 0 ? (raw.next as number) : 1
    const blockSize =
        Number.isInteger(raw.blockSize) && (raw.blockSize ?? 0) > 0
            ? (raw.blockSize as number)
            : 256
    return { next, blockSize, updatedAt: raw.updatedAt ?? Date.now() }
}

/**
 * 原子写入序号状态。
 *
 * @param dataDir 相册数据目录
 * @param state 序号状态
 * @returns 无
 */
function writeSequenceState(dataDir: string, state: SequenceState): void {
    const directory = join(dataDir, 'metadata')
    mkdirSync(directory, { recursive: true })
    const path = join(directory, 'sequence.json')
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(state, null, 4)}\n`)
    renameSync(temporary, path)
}

/**
 * 在导入锁保护下分配一段连续序号。
 *
 * 块内剩余空间不足时跳到下一块，产生允许的空洞。
 *
 * @param dataDir 相册数据目录；序号与锁都写在数据目录内，不落到媒体根
 * @param count 申请数量
 * @param options 分配参数
 * @returns 分配的序号区间
 * @throws {Error} 获取锁超时或数量非法时抛出
 */
export async function allocateSequence(
    dataDir: string,
    count: number,
    options: AllocateOptions = {},
): Promise<SequenceRange> {
    if (!Number.isInteger(count) || count < 1) {
        throw new RangeError('分配数量必须为正整数')
    }
    mkdirSync(join(dataDir, 'metadata'), { recursive: true })
    const lock = await acquireFileLock(importLockPath(dataDir), {
        now: options.now,
        timeoutMs: options.lockTimeoutMs,
    })

    try {
        const state = readSequenceState(dataDir)
        const blockSize = options.blockSize ?? state.blockSize
        const floor = (options.maxAssetSeq ?? 0) + 1
        let start = Math.max(state.next, floor)
        const offset = (start - 1) % blockSize
        if (offset + count > blockSize) {
            start += blockSize - offset
        }
        const end = start + count
        // 只在真正写满当前块时才跳到下一块；否则继续使用块内剩余序号，
        // 避免每导入一张图就浪费一个 256 大小的块。
        const next = end
        writeSequenceState(dataDir, {
            next,
            blockSize,
            updatedAt: options.now ?? Date.now(),
        })
        return { start, end }
    } finally {
        lock.release()
    }
}
