import {
    closeSync,
    createWriteStream,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    renameSync,
    rmSync,
    statSync,
    writeSync,
} from 'node:fs'
import { once } from 'node:events'
import { basename, dirname, join } from 'node:path'
import { finished } from 'node:stream/promises'
import { moduleFetch } from '../../data/net/proxy'
import { hashModelFile } from './manifest'

/** 下载参数。 */
export interface DownloadModelOptions {
    /** 下载地址 */
    readonly url: string
    /** 目标文件路径 */
    readonly targetPath: string
    /** 期望 SHA-256 */
    readonly expectedSha256?: string
    /** 期望大小 */
    readonly expectedSize?: number
    /** 取消信号 */
    readonly signal?: AbortSignal
    /** 进度回调，单位为字节 */
    readonly onProgress?: (received: number, total: number) => void
    /** 注入 fetch，便于测试 */
    readonly fetchImpl?: typeof fetch
    /** 分段并发数，默认 4 */
    readonly concurrency?: number
}

/** 下载结果。 */
export interface DownloadModelResult {
    /** 文件路径 */
    readonly path: string
    /** 字节数 */
    readonly bytes: number
    /** 实际 SHA-256 */
    readonly sha256: string
    /** 是否从断点续传 */
    readonly resumed: boolean
}

/** 分段下载最小文件大小。 */
const MIN_SEGMENT_BYTES = 4 * 1024 * 1024

/**
 * 读取文件大小。
 *
 * @param path 文件路径
 * @returns 字节数，文件不存在时为 0
 */
function fileSize(path: string): number {
    return existsSync(path) ? statSync(path).size : 0
}

/**
 * 把分段文件拼接为目标文件。
 *
 * @param target 目标路径
 * @param parts 分段路径
 * @returns 无
 */
function concatParts(target: string, parts: readonly string[]): void {
    const output = openSync(target, 'w')
    try {
        for (const part of parts) {
            const size = fileSize(part)
            if (size === 0) {
                continue
            }
            const input = openSync(part, 'r')
            const buffer = Buffer.allocUnsafe(1024 * 1024)
            let position = 0
            try {
                while (position < size) {
                    const read = readSync(input, buffer, 0, buffer.length, position)
                    if (read <= 0) {
                        break
                    }
                    writeSync(output, buffer, 0, read)
                    position += read
                }
            } finally {
                closeSync(input)
            }
        }
    } finally {
        closeSync(output)
    }
}

/**
 * 计算分段区间。
 *
 * @param total 总字节数
 * @param segments 分段数
 * @returns 每段的起止字节（含端点）
 */
function segmentRanges(total: number, segments: number): { start: number; end: number }[] {
    const ranges: { start: number; end: number }[] = []
    const size = Math.ceil(total / segments)
    for (let index = 0; index < segments; index += 1) {
        const start = index * size
        const end = Math.min(total - 1, start + size - 1)
        if (start > end) {
            break
        }
        ranges.push({ start, end })
    }
    return ranges
}

/**
 * 探测文件总大小与是否支持 Range。
 *
 * @param url 下载地址
 * @param fetcher fetch 实现
 * @param signal 取消信号
 * @returns 总大小与 Range 支持；探测失败时 total 为 0
 */
async function probeRemote(
    url: string,
    fetcher: typeof fetch,
    signal: AbortSignal | undefined,
): Promise<{ total: number; ranges: boolean }> {
    try {
        const response = await fetcher(url, { method: 'HEAD', signal })
        if (!response.ok) {
            return { total: 0, ranges: false }
        }
        const total = Number(response.headers.get('content-length') ?? 0)
        const ranges = (response.headers.get('accept-ranges') ?? '').includes('bytes')
        return { total, ranges }
    } catch {
        return { total: 0, ranges: false }
    }
}

/**
 * 单流下载，支持 `.part` 断点续传。
 *
 * @param options 下载参数
 * @param fetcher fetch 实现
 * @returns 已接收字节数与是否续传
 */
async function downloadSingle(
    options: DownloadModelOptions,
    fetcher: typeof fetch,
): Promise<{ received: number; resumed: boolean }> {
    const partialPath = `${options.targetPath}.part`
    const existing = fileSize(partialPath)

    const headers: Record<string, string> = {}
    if (existing > 0) {
        headers.Range = `bytes=${String(existing)}-`
    }
    const response = await fetcher(options.url, { headers, signal: options.signal })
    if (!response.ok) {
        throw new Error(`模型下载失败：HTTP ${String(response.status)}`)
    }
    // 只有 206 才算真正续传；服务器忽略 Range 返回 200 时删旧分片、从零起算（ENG-20）。
    const base = existing > 0 && response.status === 206 ? existing : 0
    if (existing > 0 && response.status !== 206) {
        rmSync(partialPath, { force: true })
    }
    const resumed = base > 0
    const total = Number(response.headers.get('content-length') ?? 0) + base

    let received = base
    if (response.body) {
        const sink = createWriteStream(partialPath, { flags: 'a' })
        try {
            const reader = response.body.getReader()
            while (true) {
                if (options.signal?.aborted) {
                    throw new Error('模型下载已取消')
                }
                const { done, value } = await reader.read()
                if (done) {
                    break
                }
                if (value) {
                    if (!sink.write(value)) {
                        await once(sink, 'drain')
                    }
                    received += value.length
                    options.onProgress?.(received, total)
                }
            }
        } finally {
            sink.end()
            await finished(sink)
        }
    }
    renameSync(partialPath, options.targetPath)
    return { received, resumed }
}

/**
 * 多线程分段下载，每个分段独立断点续传。
 *
 * @param options 下载参数
 * @param fetcher fetch 实现
 * @param total 总字节数
 * @param concurrency 并发数
 * @returns 已接收字节数与是否有续传
 */
async function downloadSegmented(
    options: DownloadModelOptions,
    fetcher: typeof fetch,
    total: number,
    concurrency: number,
): Promise<{ received: number; resumed: boolean }> {
    const count = Math.max(1, Math.min(concurrency, Math.ceil(total / MIN_SEGMENT_BYTES)))
    const ranges = segmentRanges(total, count)
    const parts = ranges.map((_, index) => `${options.targetPath}.part${String(index)}`)
    const received = parts.map((part) => Math.min(fileSize(part), total))
    let resumed = false

    /**
     * 汇总当前进度并上报。
     *
     * @returns 无
     */
    const report = (): void => {
        options.onProgress?.(
            received.reduce((sum, value) => sum + value, 0),
            total,
        )
    }

    await Promise.all(
        ranges.map(async (range, index) => {
            const part = parts[index] as string
            const expected = range.end - range.start + 1
            let offset = Math.min(fileSize(part), expected)
            if (offset > 0) {
                resumed = true
            }
            received[index] = offset
            if (offset >= expected) {
                return
            }
            const response = await fetcher(options.url, {
                headers: { Range: `bytes=${String(range.start + offset)}-${String(range.end)}` },
                signal: options.signal,
            })
            if (response.status !== 206) {
                throw new Error(`分段下载失败：HTTP ${String(response.status)}`)
            }
            const reader = response.body?.getReader()
            if (!reader) {
                throw new Error('分段下载失败：响应为空')
            }
            const sink = createWriteStream(part, { flags: 'a' })
            try {
                while (true) {
                    if (options.signal?.aborted) {
                        throw new Error('模型下载已取消')
                    }
                    const { done, value } = await reader.read()
                    if (done) {
                        break
                    }
                    if (value) {
                        if (!sink.write(value)) {
                            await once(sink, 'drain')
                        }
                        offset += value.length
                        received[index] = offset
                        report()
                    }
                }
            } finally {
                sink.end()
                await finished(sink)
            }
            received[index] = expected
            report()
        }),
    )

    concatParts(options.targetPath, parts)
    for (const part of parts) {
        rmSync(part, { force: true })
    }
    return { received: received.reduce((sum, value) => sum + value, 0), resumed }
}

/**
 * 下载模型文件，支持多线程分段、断点续传与 SHA-256 校验。
 *
 * 校验失败会删除文件，避免污染缓存目录。
 *
 * @param options 下载参数
 * @returns 下载结果
 * @throws {Error} 网络、校验或取消失败时抛出
 */
export async function downloadModel(options: DownloadModelOptions): Promise<DownloadModelResult> {
    const fetcher = options.fetchImpl ?? moduleFetch('models')
    mkdirSync(dirname(options.targetPath), { recursive: true })

    const remote = await probeRemote(options.url, fetcher, options.signal)
    const concurrency = options.concurrency ?? 4
    let result: { received: number; resumed: boolean }
    if (remote.total >= MIN_SEGMENT_BYTES && remote.ranges && concurrency > 1) {
        result = await downloadSegmented(options, fetcher, remote.total, concurrency)
    } else {
        result = await downloadSingle(options, fetcher)
    }

    const sha256 = await hashModelFile(options.targetPath)
    if (options.expectedSha256 && sha256 !== options.expectedSha256) {
        rmSync(options.targetPath, { force: true })
        throw new Error('模型文件 SHA-256 校验失败')
    }
    if (
        options.expectedSize !== undefined &&
        statSync(options.targetPath).size !== options.expectedSize
    ) {
        rmSync(options.targetPath, { force: true })
        throw new Error('模型文件大小校验失败')
    }
    return {
        path: options.targetPath,
        bytes: result.received,
        sha256,
        resumed: result.resumed,
    }
}

/**
 * 删除目标文件的半成品分片。
 *
 * 换源重试前调用：不同镜像的分片大小与范围未必一致，混用会拼出损坏文件。
 *
 * @param targetPath 目标文件路径
 * @returns 无
 */
export function removePartialDownloads(targetPath: string): void {
    const directory = dirname(targetPath)
    const prefix = `${basename(targetPath)}.part`
    let names: string[]
    try {
        names = readdirSync(directory)
    } catch {
        return
    }
    for (const name of names) {
        if (name.startsWith(prefix)) {
            rmSync(join(directory, name), { force: true })
        }
    }
}

/**
 * 清理模型文件。
 *
 * @param paths 文件路径
 * @returns 删除数量
 */
export function removeModelFiles(paths: readonly string[]): number {
    let removed = 0
    for (const path of paths) {
        if (existsSync(path)) {
            rmSync(path, { force: true })
            removed += 1
        }
    }
    return removed
}
