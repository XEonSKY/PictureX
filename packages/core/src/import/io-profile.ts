import { open } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { isNetworkPath } from '../utils/network-path'
import type { MediaFile } from './scanner'

/** 磁盘 IO 画像。 */
export interface IoProfile {
    /** 介质类型 */
    readonly kind: 'ssd' | 'hdd' | 'network' | 'unknown'
    /** 采样到的平均随机读取延迟，毫秒 */
    readonly latencyMs: number
    /** 建议的文件并发数 */
    readonly concurrency: number
}

/** 单次读取块大小。 */
const probeChunkSize = 32 * 1024
/** 每个文件的采样次数。 */
const probeReads = 6
/** 最多采样的文件数。 */
const probeSampleFiles = 3
/** 参与采样文件的最小字节数。 */
const probeMinFileSize = 128 * 1024

/**
 * 限制并发数在合理区间。
 *
 * @param value 目标并发数
 * @param files 文件数量
 * @returns 并发数
 */
function clampConcurrency(value: number, files: number): number {
    return Math.max(1, Math.min(value, Math.max(1, files)))
}

/**
 * 对单个文件做随机读取采样，返回平均延迟。
 *
 * @param path 文件路径
 * @returns 平均毫秒；采样失败返回 null
 */
async function sampleLatency(path: string): Promise<number | null> {
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
        handle = await open(path, 'r')
        const { size } = await handle.stat()
        if (size < probeChunkSize * 2) {
            return null
        }
        const buffer = Buffer.allocUnsafe(probeChunkSize)
        const maxOffset = size - probeChunkSize
        let total = 0
        let samples = 0
        for (let index = 0; index < probeReads; index += 1) {
            const offset = Math.floor((maxOffset * (index + 1)) / (probeReads + 1))
            const started = performance.now()
            await handle.read(buffer, 0, probeChunkSize, offset)
            if (index > 0) {
                total += performance.now() - started
                samples += 1
            }
        }
        return samples > 0 ? total / samples : null
    } catch {
        return null
    } finally {
        await handle?.close().catch(() => undefined)
    }
}

/**
 * 根据源目录与待导入文件探测磁盘类型并给出并发度。
 *
 * 网络路径直接按低并发处理；本地磁盘通过随机读取延迟区分固态与机械盘。
 *
 * @param sourceRoot 源目录
 * @param files 待导入文件
 * @returns IO 画像
 */
export async function probeIoProfile(
    sourceRoot: string,
    files: readonly MediaFile[],
): Promise<IoProfile> {
    if (isNetworkPath(sourceRoot)) {
        return { kind: 'network', latencyMs: 0, concurrency: clampConcurrency(3, files.length) }
    }
    const candidates = files
        .filter((file) => file.size >= probeMinFileSize)
        .slice(0, probeSampleFiles)
    const latencies: number[] = []
    for (const candidate of candidates) {
        const latency = await sampleLatency(candidate.path)
        if (latency !== null) {
            latencies.push(latency)
        }
    }
    if (latencies.length === 0) {
        return { kind: 'unknown', latencyMs: 0, concurrency: clampConcurrency(4, files.length) }
    }
    latencies.sort((left, right) => left - right)
    const median = latencies[Math.floor(latencies.length / 2)] ?? latencies[0] ?? 0
    const cores = Math.max(2, availableParallelism())
    if (median <= 1) {
        return {
            kind: 'ssd',
            latencyMs: median,
            concurrency: clampConcurrency(Math.min(8, cores), files.length),
        }
    }
    if (median <= 4) {
        return {
            kind: 'ssd',
            latencyMs: median,
            concurrency: clampConcurrency(Math.min(4, cores), files.length),
        }
    }
    return { kind: 'hdd', latencyMs: median, concurrency: clampConcurrency(2, files.length) }
}
