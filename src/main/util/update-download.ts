/**
 * 可断点续传的多线程更新包下载器。
 *
 * electron-updater 默认只为差量下载使用分片请求，完整下载中断后会从头开始。
 * 这里在保持相同调用约定的前提下：
 * - 将安装包按固定大小切片，多路并发 Range 请求写入同一个预分配文件；
 * - 在更新缓存目录的 `resume/` 中持久化分片完成状态，重启或失败后只补齐缺失分片；
 * - 完成后按更新元数据校验 SHA-512/SHA-256 与体积，再移动到目标路径。
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { digestUpdatePackage } from './update-package'

/** 默认分片大小（2 MiB）。 */
const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024

/** 默认并发分片数。 */
const DEFAULT_CONCURRENCY = 4

/** 单个分片的最大重试次数。 */
const MAX_CHUNK_ATTEMPTS = 5

/** 下载进度回调载荷，与 builder-util-runtime 对齐。 */
interface UpdateDownloadProgress {
    /** 总字节数 */
    readonly total: number
    /** 本次回调新增字节数 */
    readonly delta: number
    /** 已传输字节数 */
    readonly transferred: number
    /** 百分比 0..100 */
    readonly percent: number
    /** 平均速率（字节/秒） */
    readonly bytesPerSecond: number
}

/** 与 electron-updater 取消令牌兼容的最小接口。 */
interface UpdateDownloadCancellationToken {
    /** 是否已取消 */
    readonly cancelled: boolean
    /** 取消时触发回调 */
    onCancel(handler: () => void): void
    /** 与取消令牌绑定的 Promise；取消时以 CancellationError reject */
    createPromise<T>(
        callback: (
            resolve: (value: T | PromiseLike<T>) => void,
            reject: (error: Error) => void,
            onCancel: (handler: () => void) => void,
        ) => void,
    ): Promise<T>
}

/** electron-updater 传给 httpExecutor.download 的选项。 */
export interface ResumableUpdateDownloadOptions {
    /** 请求头 */
    readonly headers?: Record<string, string>
    /** 取消令牌 */
    readonly cancellationToken: UpdateDownloadCancellationToken
    /** 期望的 SHA-512（Base64 或十六进制） */
    readonly sha512?: string
    /** 期望的 SHA-256（十六进制） */
    readonly sha2?: string
    /** 进度回调 */
    readonly onProgress?: (progress: UpdateDownloadProgress) => void
}

/** 下载器可注入依赖，便于测试。 */
interface ResumableUpdateDownloadDeps {
    /** fetch 实现（Electron session.fetch 或测试替身） */
    readonly fetch: (input: string, init?: RequestInit) => Promise<Response>
    /** 并发分片数 */
    readonly concurrency?: number
    /** 分片大小 */
    readonly chunkSize?: number
    /** 重试退避基数（毫秒） */
    readonly retryDelayMs?: number
}

/** 远端文件探测结果。 */
interface RemoteInfo {
    /** 总字节数 */
    readonly total: number
    /** ETag 或 Last-Modified 标识，用于判断续传文件是否仍匹配 */
    readonly etag: string
    readonly lastModified: string
    /** 服务端是否支持 Range 请求 */
    readonly rangeSupported: boolean
}

/** 续传状态文件内容。 */
interface ResumeMeta {
    /** 版本号 */
    readonly version: 1
    /** 下载地址 */
    readonly url: string
    /** 总字节数 */
    readonly total: number
    /** 分片大小 */
    readonly chunkSize: number
    /** 远端 ETag */
    readonly etag: string
    /** 远端 Last-Modified */
    readonly lastModified: string
    /** 已完成分片下标 */
    readonly completed: number[]
}

/**
 * 生成带状态码的错误。
 *
 * @param message 错误信息
 * @param code 错误码
 * @returns Error 实例
 */
function codedError(message: string, code: string): Error {
    const error = new Error(message) as Error & { code?: string }
    error.code = code
    return error
}

/**
 * 可中断的等待。
 *
 * @param ms 毫秒
 * @param token 取消令牌
 * @returns 等待完成
 */
function delay(ms: number, token: UpdateDownloadCancellationToken): Promise<void> {
    if (token.cancelled) {
        return Promise.reject(new Error('已取消'))
    }
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            resolve()
        }, ms)
        const onCancel = (): void => {
            cleanup()
            reject(new Error('已取消'))
        }
        const cleanup = (): void => {
            clearTimeout(timer)
        }
        token.onCancel(onCancel)
    })
}

/**
 * 解析 Range 响应里的总长度。
 *
 * @param header content-range 头
 * @returns 总字节数；无法解析时为 0
 */
function parseContentRangeTotal(header: string | null): number {
    const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(header ?? '')
    return match ? Number(match[1]) : 0
}

/**
 * 探测远端文件大小与是否支持 Range。
 *
 * @param url 下载地址
 * @param headers 请求头
 * @param deps 注入依赖
 * @param signal 取消信号
 * @returns 远端信息
 */
async function probeRemote(
    url: string,
    headers: Record<string, string>,
    deps: ResumableUpdateDownloadDeps,
    signal: AbortSignal,
): Promise<RemoteInfo> {
    let etag = ''
    let lastModified = ''
    let total = 0
    let rangeSupported = true
    try {
        const head = await deps.fetch(url, {
            method: 'HEAD',
            headers: { ...headers },
            redirect: 'follow',
            signal,
        })
        if (head.ok) {
            const length = Number(head.headers.get('content-length') ?? 0)
            if (Number.isFinite(length) && length > 0) {
                total = length
            }
            etag = head.headers.get('etag') ?? ''
            lastModified = head.headers.get('last-modified') ?? ''
            const acceptRanges = head.headers.get('accept-ranges')
            rangeSupported = acceptRanges === null || acceptRanges.toLowerCase() !== 'none'
        }
    } catch {
        // 某些镜像不支持 HEAD：继续用 Range GET 探测。
    }
    if (total <= 0) {
        const probe = await deps.fetch(url, {
            method: 'GET',
            headers: {
                ...headers,
                Range: 'bytes=0-0',
            },
            redirect: 'follow',
            signal,
        })
        if (probe.status === 206) {
            total = parseContentRangeTotal(probe.headers.get('content-range'))
            etag = probe.headers.get('etag') ?? etag
            lastModified = probe.headers.get('last-modified') ?? lastModified
            rangeSupported = true
        } else if (probe.ok) {
            const length = Number(probe.headers.get('content-length') ?? 0)
            total = Number.isFinite(length) && length > 0 ? length : 0
            etag = probe.headers.get('etag') ?? etag
            lastModified = probe.headers.get('last-modified') ?? lastModified
            rangeSupported = false
        } else {
            await probe.body?.cancel().catch(() => undefined)
            throw codedError(
                `探测更新包失败：HTTP ${String(probe.status)} ${probe.statusText}`,
                'ERR_UPDATE_PROBE_FAILED',
            )
        }
        await probe.body?.cancel().catch(() => undefined)
    }
    if (!Number.isFinite(total) || total <= 0) {
        throw codedError('更新包缺少有效的 Content-Length', 'ERR_UPDATE_SIZE_UNKNOWN')
    }
    return { total, etag, lastModified, rangeSupported }
}

/**
 * 读取续传元数据；无效或与远端不匹配时返回 null。
 *
 * @param metaPath 元数据路径
 * @param url 下载地址
 * @param remote 远端信息
 * @param chunkSize 分片大小
 * @returns 可用的续传元数据
 */
async function loadResumeMeta(
    metaPath: string,
    url: string,
    remote: RemoteInfo,
    chunkSize: number,
): Promise<ResumeMeta | null> {
    try {
        const raw = JSON.parse(await readFile(metaPath, 'utf8')) as Partial<ResumeMeta>
        if (
            raw.version !== 1 ||
            raw.url !== url ||
            raw.total !== remote.total ||
            raw.chunkSize !== chunkSize ||
            !Array.isArray(raw.completed)
        ) {
            return null
        }
        if (
            (remote.etag !== '' && raw.etag !== undefined && raw.etag !== remote.etag) ||
            (remote.lastModified !== '' &&
                raw.lastModified !== undefined &&
                raw.lastModified !== remote.lastModified)
        ) {
            return null
        }
        const totalChunks = Math.ceil(remote.total / chunkSize)
        const completed = [
            ...new Set(
                raw.completed.filter(
                    (index): index is number =>
                        typeof index === 'number' &&
                        Number.isInteger(index) &&
                        index >= 0 &&
                        index < totalChunks,
                ),
            ),
        ]
        return {
            version: 1,
            url,
            total: remote.total,
            chunkSize,
            etag: remote.etag,
            lastModified: remote.lastModified,
            completed,
        }
    } catch {
        return null
    }
}

/**
 * 写入续传元数据；先写临时文件再替换，避免中断留下半截 JSON。
 *
 * @param metaPath 元数据路径
 * @param meta 元数据
 * @returns 无
 */
async function writeResumeMeta(metaPath: string, meta: ResumeMeta): Promise<void> {
    const temporary = `${metaPath}.tmp`
    await writeFile(temporary, JSON.stringify(meta), 'utf8')
    try {
        await rename(temporary, metaPath)
    } catch {
        await unlink(metaPath).catch(() => undefined)
        await rename(temporary, metaPath)
    }
}

/**
 * 计算文件的 SHA-256 十六进制摘要。
 *
 * @param path 文件路径
 * @returns 十六进制摘要与字节数
 */
async function digestSha256(path: string): Promise<{ sha256: string; size: number }> {
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(path)) {
        const buffer = chunk as Buffer
        size += buffer.byteLength
        hash.update(buffer)
    }
    return { sha256: hash.digest('hex'), size }
}

/**
 * 校验已下载分量是否与更新元数据一致。
 *
 * @param partPath 分片文件路径
 * @param total 期望字节数
 * @param options 下载选项
 * @returns 无
 * @throws {Error} 摘要或体积不匹配时抛出 `ERR_CHECKSUM_MISMATCH`
 */
async function verifyDownloadedFile(
    partPath: string,
    total: number,
    options: ResumableUpdateDownloadOptions,
): Promise<void> {
    if (typeof options.sha512 === 'string' && options.sha512.length > 0) {
        const actual = await digestUpdatePackage(partPath)
        const expected = options.sha512.trim().toLowerCase()
        if (
            actual.size !== total ||
            (actual.sha512.toLowerCase() !== expected &&
                actual.sha512Hex.toLowerCase() !== expected)
        ) {
            throw codedError('更新包 SHA-512 校验失败', 'ERR_CHECKSUM_MISMATCH')
        }
        return
    }
    if (typeof options.sha2 === 'string' && options.sha2.length > 0) {
        const actual = await digestSha256(partPath)
        if (
            actual.size !== total ||
            actual.sha256.toLowerCase() !== options.sha2.trim().toLowerCase()
        ) {
            throw codedError('更新包 SHA-256 校验失败', 'ERR_CHECKSUM_MISMATCH')
        }
        return
    }
    const info = await stat(partPath)
    if (info.size !== total) {
        throw codedError('更新包体积校验失败', 'ERR_CHECKSUM_MISMATCH')
    }
}

/**
 * 执行下载主流程。
 *
 * @param url 下载地址
 * @param destination 目标文件路径
 * @param options 下载选项
 * @param deps 注入依赖
 * @param isCancelled 是否已取消
 * @param registerAbort 注册子请求 AbortController
 * @returns 下载完成后的目标路径
 */
async function runDownload(
    url: string,
    destination: string,
    options: ResumableUpdateDownloadOptions,
    deps: ResumableUpdateDownloadDeps,
    isCancelled: () => boolean,
    registerAbort: (controller: AbortController) => () => void,
): Promise<string> {
    const token = options.cancellationToken
    const headers = { ...(options.headers ?? {}) }
    const chunkSize = deps.chunkSize ?? DEFAULT_CHUNK_SIZE
    const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY)
    const retryBase = deps.retryDelayMs ?? 500
    const pendingDir = dirname(destination)
    // 目标位于 <cache>/pending 下；续传文件放到上一级，避免失败时被 pending 清理一并删除。
    const cacheRoot = dirname(pendingDir)
    const resumeDir = join(cacheRoot, 'resume')
    const key = createHash('sha256')
        .update(url)
        .update('\0')
        .update(options.sha512 ?? options.sha2 ?? '')
        .digest('hex')
        .slice(0, 20)
    const partPath = join(resumeDir, `${key}.part`)
    const metaPath = join(resumeDir, `${key}.json`)
    await mkdir(resumeDir, { recursive: true })
    const probeController = new AbortController()
    const releaseProbe = registerAbort(probeController)
    let remote: RemoteInfo
    try {
        remote = await probeRemote(url, headers, deps, probeController.signal)
    } finally {
        releaseProbe()
    }
    if (isCancelled()) {
        throw new Error('已取消')
    }
    // 不支持 Range 的镜像只能单线程整包下载，此时用一个分片覆盖全文。
    const effectiveChunkSize = remote.rangeSupported ? chunkSize : remote.total
    const totalChunks = Math.ceil(remote.total / effectiveChunkSize)
    let meta = remote.rangeSupported
        ? await loadResumeMeta(metaPath, url, remote, effectiveChunkSize)
        : null
    let completed = new Set(meta?.completed ?? [])
    let existingPart = true
    try {
        const info = await stat(partPath)
        if (info.size !== remote.total || meta === null) {
            existingPart = false
        }
    } catch {
        existingPart = false
    }
    if (!existingPart) {
        completed = new Set()
        meta = {
            version: 1,
            url,
            total: remote.total,
            chunkSize: effectiveChunkSize,
            etag: remote.etag,
            lastModified: remote.lastModified,
            completed: [],
        }
        await unlink(metaPath).catch(() => undefined)
    }
    const initialMeta = meta as ResumeMeta
    const handle = await open(partPath, existingPart ? 'r+' : 'w+')
    try {
        if (!existingPart || (await handle.stat()).size !== remote.total) {
            await handle.truncate(remote.total)
        }
        let metaChain: Promise<void> = Promise.resolve()
        const rememberCompleted = (): Promise<void> => {
            const snapshot: ResumeMeta = {
                ...initialMeta,
                completed: [...completed].sort((left, right) => left - right),
            }
            metaChain = metaChain.then(
                () => writeResumeMeta(metaPath, snapshot),
                () => writeResumeMeta(metaPath, snapshot),
            )
            return metaChain
        }
        await rememberCompleted()
        let completedBytes = 0
        for (const index of completed) {
            const start = index * effectiveChunkSize
            completedBytes += Math.min(effectiveChunkSize, remote.total - start)
        }
        const inFlight = new Map<number, number>()
        const startedAt = Date.now()
        let lastEmit = 0
        let lastTransferred = completedBytes
        const emitProgress = (force = false): void => {
            if (options.onProgress === undefined) {
                return
            }
            const now = Date.now()
            if (!force && now - lastEmit < 250) {
                return
            }
            lastEmit = now
            let transferred = completedBytes
            for (const bytes of inFlight.values()) {
                transferred += bytes
            }
            const delta = Math.max(0, transferred - lastTransferred)
            lastTransferred = transferred
            const elapsed = Math.max(1, now - startedAt)
            try {
                options.onProgress({
                    total: remote.total,
                    delta,
                    transferred,
                    percent: Math.min(100, (transferred / remote.total) * 100),
                    bytesPerSecond: Math.round(transferred / (elapsed / 1000)),
                })
            } catch {
                // 进度回调异常不影响下载。
            }
        }
        emitProgress(true)
        const missing: number[] = []
        for (let index = 0; index < totalChunks; index += 1) {
            if (!completed.has(index)) {
                missing.push(index)
            }
        }
        let nextMissing = 0
        const downloadChunk = async (index: number): Promise<void> => {
            const start = index * effectiveChunkSize
            const end = Math.min(remote.total, start + effectiveChunkSize) - 1
            const expected = end - start + 1
            let lastError: unknown = null
            for (let attempt = 1; attempt <= MAX_CHUNK_ATTEMPTS; attempt += 1) {
                if (isCancelled() || token.cancelled) {
                    throw new Error('已取消')
                }
                const controller = new AbortController()
                const release = registerAbort(controller)
                try {
                    const response = await deps.fetch(url, {
                        headers: {
                            ...headers,
                            Range: `bytes=${start}-${end}`,
                        },
                        redirect: 'follow',
                        signal: controller.signal,
                    })
                    if (response.status === 429 || response.status >= 500) {
                        await response.body?.cancel().catch(() => undefined)
                        throw new Error(`HTTP ${String(response.status)}`)
                    }
                    const acceptPartial =
                        response.status === 206 ||
                        (response.status === 200 && expected === remote.total)
                    if (!acceptPartial) {
                        await response.body?.cancel().catch(() => undefined)
                        throw codedError(
                            `服务器不支持分片下载（HTTP ${String(response.status)}）`,
                            'ERR_UPDATE_RANGE_UNSUPPORTED',
                        )
                    }
                    const reader = response.body?.getReader()
                    if (reader === undefined) {
                        throw new Error('更新包响应没有响应体')
                    }
                    let written = 0
                    try {
                        for (;;) {
                            if (isCancelled() || token.cancelled) {
                                await reader.cancel().catch(() => undefined)
                                throw new Error('已取消')
                            }
                            const { done, value } = await reader.read()
                            if (done) {
                                break
                            }
                            if (value === undefined || value.byteLength === 0) {
                                continue
                            }
                            if (written + value.byteLength > expected) {
                                await reader.cancel().catch(() => undefined)
                                throw new Error('更新包分片长度超出预期')
                            }
                            const buffer = Buffer.from(
                                value.buffer,
                                value.byteOffset,
                                value.byteLength,
                            )
                            let offset = 0
                            while (offset < buffer.length) {
                                const result = await handle.write(
                                    buffer,
                                    offset,
                                    buffer.length - offset,
                                    start + written + offset,
                                )
                                if (result.bytesWritten <= 0) {
                                    throw new Error('写入更新包分片失败')
                                }
                                offset += result.bytesWritten
                            }
                            written += buffer.length
                            inFlight.set(index, written)
                            emitProgress()
                        }
                    } finally {
                        reader.releaseLock()
                    }
                    if (written !== expected) {
                        throw new Error(
                            `更新包分片不完整：期望 ${String(expected)} 字节，实际 ${String(written)} 字节`,
                        )
                    }
                    completed.add(index)
                    completedBytes += expected
                    inFlight.delete(index)
                    await rememberCompleted()
                    emitProgress()
                    return
                } catch (error) {
                    inFlight.delete(index)
                    lastError = error
                    if (
                        isCancelled() ||
                        token.cancelled ||
                        (error instanceof Error && error.message === '已取消')
                    ) {
                        throw error
                    }
                    if (attempt >= MAX_CHUNK_ATTEMPTS) {
                        throw error
                    }
                    await delay(retryBase * attempt, token)
                } finally {
                    release()
                }
            }
            throw lastError instanceof Error ? lastError : new Error('更新包下载失败')
        }
        const worker = async (): Promise<void> => {
            for (;;) {
                if (isCancelled() || token.cancelled) {
                    return
                }
                const index = missing[nextMissing]
                nextMissing += 1
                if (index === undefined) {
                    return
                }
                await downloadChunk(index)
            }
        }
        await Promise.all(
            Array.from({ length: Math.min(concurrency, Math.max(1, missing.length)) }, worker),
        )
        if (isCancelled() || token.cancelled) {
            throw new Error('已取消')
        }
        await metaChain
        emitProgress(true)
    } finally {
        await handle.close().catch(() => undefined)
    }
    try {
        await verifyDownloadedFile(partPath, remote.total, options)
        await mkdir(dirname(destination), { recursive: true })
        try {
            await rename(partPath, destination)
        } catch {
            await copyFile(partPath, destination)
            await unlink(partPath).catch(() => undefined)
        }
        await unlink(metaPath).catch(() => undefined)
        if (options.onProgress !== undefined) {
            const now = Date.now()
            try {
                options.onProgress({
                    total: remote.total,
                    delta: 0,
                    transferred: remote.total,
                    percent: 100,
                    bytesPerSecond: Math.round(remote.total / (Math.max(1, now) / 1000)),
                })
            } catch {
                // 进度回调异常不影响下载。
            }
        }
        return destination
    } catch (error) {
        if (
            error instanceof Error &&
            (error as Error & { code?: string }).code === 'ERR_CHECKSUM_MISMATCH'
        ) {
            await unlink(partPath).catch(() => undefined)
            await unlink(metaPath).catch(() => undefined)
        }
        throw error
    }
}

/**
 * 下载更新包：多线程分片、断点续传并校验摘要。
 *
 * @param url 下载地址
 * @param destination 目标路径（electron-updater 传入的临时安装包路径）
 * @param options 下载选项
 * @param deps 注入依赖（fetch 等）
 * @returns 下载完成后的目标路径
 */
export function downloadUpdateResumable(
    url: string,
    destination: string,
    options: ResumableUpdateDownloadOptions,
    deps: ResumableUpdateDownloadDeps,
): Promise<string> {
    const token = options.cancellationToken
    return token.createPromise<string>((resolve, reject, onCancel) => {
        const controllers = new Set<AbortController>()
        let active = true
        onCancel(() => {
            active = false
            for (const controller of controllers) {
                controller.abort()
            }
        })
        const registerAbort = (controller: AbortController): (() => void) => {
            controllers.add(controller)
            return () => {
                controllers.delete(controller)
            }
        }
        void runDownload(
            url,
            destination,
            options,
            deps,
            () => !active || token.cancelled,
            registerAbort,
        )
            .then((path) => {
                if (active && !token.cancelled) {
                    resolve(path)
                }
            })
            .catch((error: unknown) => {
                if (active && !token.cancelled) {
                    reject(error instanceof Error ? error : new Error(String(error)))
                }
            })
    })
}
