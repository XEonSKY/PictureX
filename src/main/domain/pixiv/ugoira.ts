import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { resolveFfmpegPath } from '../../data/media/ffmpeg'
import { pixivFetch } from './pixiv-connection'
import type { PixivUgoiraMeta } from './client'

/** ZIP 中央目录结束签名。 */
const END_OF_CENTRAL_DIRECTORY = 0x06054b50

/** ZIP 中央目录条目签名。 */
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50

/** ZIP 本地文件头签名。 */
const LOCAL_FILE_HEADER = 0x04034b50

/** 中央目录结束记录最小长度。 */
const END_OF_CENTRAL_DIRECTORY_SIZE = 22

/** ZIP 注释最大长度。 */
const MAX_ZIP_COMMENT_SIZE = 65_535

/** 单个动图 ZIP 允许的最大条目数。 */
const maxZipEntries = 200

/** 单个条目压缩前/解压后的最大字节数。 */
const maxZipEntryBytes = 32 * 1024 * 1024

/** 全部条目解压后的总字节上限。 */
const maxZipTotalBytes = 256 * 1024 * 1024

/** ffmpeg 可执行文件路径：首次转换时解析并校验，避免模块加载就起进程。 */
let ffmpegPath: string | null = null

/**
 * 读取可用的 ffmpeg 路径。
 *
 * @returns 已验证的可执行文件路径
 */
function ffmpegBinary(): string {
    if (ffmpegPath === null) {
        ffmpegPath = resolveFfmpegPath()
    }
    return ffmpegPath
}

/** Pixiv 图片防盗链所需的 Referer。 */
const pixivReferer = 'https://www.pixiv.net/'

/** 动图产物格式。 */
type UgoiraFormat = 'webp' | 'gif'

/** 动图转换结果。 */
export interface ConvertedUgoira {
    /** 缓存文件名，可直接用于 `signCacheUrl` */
    readonly key: string
    /** 帧数量 */
    readonly frameCount: number
    /** 动画总时长毫秒 */
    readonly durationMs: number
    /** 实际产物格式：WebP 失败回退时为 gif */
    readonly format: UgoiraFormat
}

/** 动图缓存产物路径。 */
export interface UgoiraCachePaths {
    /** 缓存目录：`<dataDir>/cache/remote` */
    readonly outputDir: string
    /** 缓存键前缀：sha256(illustId) 前 32 位 */
    readonly keyHash: string
    /** animated WebP 产物路径 */
    readonly webpPath: string
    /** GIF 产物路径 */
    readonly gifPath: string
}

/** 缓存侧车元信息：命中缓存时不联网也能回填帧数与时长。 */
interface UgoiraCacheInfo {
    /** 帧数量 */
    readonly frameCount: number
    /** 动画总时长毫秒 */
    readonly durationMs: number
}

/**
 * 执行 ffmpeg 的注入点；测试可替换为不启动真实进程的实现。
 *
 * @param args 参数列表
 * @param signal 取消信号；命中时应终止进程
 * @returns 退出码为 0 时完成
 */
type UgoiraFfmpegRunner = (args: readonly string[], signal?: AbortSignal) => Promise<void>

/** 动图元数据来源。 */
export interface UgoiraMetaSource {
    /**
     * 获取动图元数据。
     *
     * @param illustId 插画 ID
     * @returns 动图元数据
     */
    ugoiraMeta(illustId: string): Promise<PixivUgoiraMeta>
}

/** 动图转换选项。 */
export interface ConvertUgoiraOptions {
    /** 数据目录，输出写入 `cache/remote` */
    readonly dataDir: string
    /** 插画 ID */
    readonly illustId: string
    /** 动图元数据来源 */
    readonly client: UgoiraMetaSource
    /** 注入 fetch，默认按当前 Pixiv 连接方式获取 */
    readonly fetchImpl?: typeof fetch
    /**
     * 输出格式：`auto` 先试 animated WebP、失败回退 GIF；`gif` 直接出 GIF；`webp` 只出 WebP。
     *
     * 批量下载明确要求 GIF 落盘，因此需要跳过 WebP 分支而不是转换后改扩展名。
     */
    readonly format?: 'auto' | 'gif' | 'webp'
    /** 取消信号：终止下载、ffmpeg 进程并清理临时文件 */
    readonly signal?: AbortSignal
    /** 注入 ffmpeg 执行器，默认启动真实进程；测试用于模拟失败与取消 */
    readonly runFfmpeg?: UgoiraFfmpegRunner
}

/** ZIP 条目。 */
export interface ZipEntry {
    /** 条目路径 */
    readonly name: string
    /** 解压后的内容 */
    readonly data: Buffer
}

/**
 * 从 ZIP 末尾查找中央目录结束记录。
 *
 * @param buffer ZIP 字节
 * @returns 结束记录偏移，未找到时返回 -1
 */
function findEndOfCentralDirectory(buffer: Buffer): number {
    const start = Math.max(0, buffer.length - END_OF_CENTRAL_DIRECTORY_SIZE - MAX_ZIP_COMMENT_SIZE)
    for (let offset = buffer.length - END_OF_CENTRAL_DIRECTORY_SIZE; offset >= start; offset -= 1) {
        if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
            return offset
        }
    }
    return -1
}

/**
 * 解析 ZIP，支持 stored 与 deflate 两种压缩方式。
 *
 * 按中央目录逐条读取，再依据本地文件头定位数据区；目录条目会被跳过。
 *
 * @param buffer ZIP 字节
 * @returns 已解压的条目列表
 * @throws {Error} ZIP 结构损坏或使用了不支持的压缩方式时抛出
 */
export function extractZipEntries(buffer: Buffer): ZipEntry[] {
    const end = findEndOfCentralDirectory(buffer)
    if (end < 0) {
        throw new Error('ZIP 文件缺少中央目录')
    }
    const entryCount = buffer.readUInt16LE(end + 10)
    if (entryCount > maxZipEntries) {
        throw new Error('ZIP 条目数量超过上限')
    }
    let offset = buffer.readUInt32LE(end + 16)
    const entries: ZipEntry[] = []
    let totalBytes = 0
    for (let index = 0; index < entryCount; index += 1) {
        if (offset + 46 > buffer.length) {
            throw new Error('ZIP 中央目录越界')
        }
        if (buffer.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
            throw new Error('ZIP 中央目录损坏')
        }
        const method = buffer.readUInt16LE(offset + 10)
        const compressedSize = buffer.readUInt32LE(offset + 20)
        const nameLength = buffer.readUInt16LE(offset + 28)
        const extraLength = buffer.readUInt16LE(offset + 30)
        const commentLength = buffer.readUInt16LE(offset + 32)
        const localOffset = buffer.readUInt32LE(offset + 42)
        const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
        offset += 46 + nameLength + extraLength + commentLength

        if (name.endsWith('/')) {
            continue
        }
        if (buffer.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
            throw new Error(`ZIP 本地文件头损坏：${name}`)
        }
        const localNameLength = buffer.readUInt16LE(localOffset + 26)
        const localExtraLength = buffer.readUInt16LE(localOffset + 28)
        const dataStart = localOffset + 30 + localNameLength + localExtraLength
        if (compressedSize > maxZipEntryBytes) {
            throw new Error('ZIP 单条内容超过上限')
        }
        if (dataStart + compressedSize > buffer.length) {
            throw new Error('ZIP 条目数据越界')
        }
        const raw = buffer.subarray(dataStart, dataStart + compressedSize)
        let data: Buffer
        if (method === 0) {
            data = Buffer.from(raw)
        } else if (method === 8) {
            data = inflateRawSync(raw, { maxOutputLength: maxZipEntryBytes })
        } else {
            throw new Error(`ZIP 不支持的压缩方式：${String(method)}`)
        }
        totalBytes += data.length
        if (totalBytes > maxZipTotalBytes) {
            throw new Error('ZIP 解压后体积超过上限')
        }
        entries.push({ name, data })
    }
    return entries
}

/**
 * 获取动图元数据。
 *
 * @param client 动图元数据来源
 * @param illustId 插画 ID
 * @returns 动图元数据
 */
export function getUgoiraMeta(
    client: UgoiraMetaSource,
    illustId: string,
): Promise<PixivUgoiraMeta> {
    return client.ugoiraMeta(illustId)
}

/**
 * 构造取消异常。
 *
 * @returns name 为 AbortError 的异常
 */
function ugoiraAbortError(): Error {
    const error = new Error('Ugoira 转换已取消')
    error.name = 'AbortError'
    return error
}

/**
 * 判断是否为取消异常。
 *
 * @param error 捕获到的异常
 * @returns 取消导致时为 true
 */
function isUgoiraAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError'
}

/**
 * 执行 ffmpeg 并等待退出；取消时终止进程。
 *
 * @param args 参数列表
 * @param signal 取消信号
 * @returns 退出码为 0 时完成
 * @throws {Error} 进程启动失败、被取消或退出码非 0 时抛出
 */
function runFfmpeg(args: readonly string[], signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted === true) {
            reject(ugoiraAbortError())
            return
        }
        const child = spawn(ffmpegBinary(), args, {
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        let cancelled = false
        let settled = false
        /** 取消后等待 close 的兜底定时器：close 不到也不能让等待者永久挂起。 */
        let abortTimer: ReturnType<typeof setTimeout> | null = null
        /**
         * 只结算一次，并摘掉取消监听。
         *
         * @param settle 结算动作
         * @returns 无
         */
        const finish = (settle: () => void): void => {
            if (settled) {
                return
            }
            settled = true
            if (abortTimer !== null) {
                clearTimeout(abortTimer)
                abortTimer = null
            }
            signal?.removeEventListener('abort', onAbort)
            settle()
        }
        /** 取消时立即杀掉子进程，等 close 事件再结算，避免留下孤儿进程。 */
        const onAbort = (): void => {
            cancelled = true
            try {
                child.kill('SIGKILL')
            } catch {
                // 子进程可能已退出。
            }
            if (abortTimer === null) {
                abortTimer = setTimeout(() => {
                    abortTimer = null
                    finish(() => reject(ugoiraAbortError()))
                }, 3_000)
            }
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = `${stderr}${chunk.toString()}`.slice(-2000)
        })
        child.on('error', (error: Error) => {
            finish(() => reject(error))
        })
        child.on('close', (code) => {
            if (cancelled) {
                finish(() => reject(ugoiraAbortError()))
                return
            }
            if (code === 0) {
                finish(() => resolve())
                return
            }
            finish(() => reject(new Error(stderr.trim() || `ffmpeg 退出码 ${String(code)}`)))
        })
    })
}

/**
 * 流式读取响应体并强制体积上限，避免超大 ZIP 整包进入内存。
 *
 * @param response fetch 响应
 * @param maxBytes 最大字节数
 * @param signal 取消信号
 * @returns 响应字节
 * @throws {Error} 超过体积上限时抛出
 */
async function readResponseLimited(
    response: Response,
    maxBytes: number,
    signal?: AbortSignal,
): Promise<Buffer> {
    if (!response.body) {
        const bytes = Buffer.from(await response.arrayBuffer())
        if (bytes.length > maxBytes) {
            throw new Error('Ugoira ZIP 超过体积上限')
        }
        return bytes
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
        for (;;) {
            signal?.throwIfAborted()
            const { done, value } = await reader.read()
            if (done) {
                break
            }
            total += value.byteLength
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined)
                throw new Error('Ugoira ZIP 超过体积上限')
            }
            chunks.push(value)
        }
    } finally {
        reader.releaseLock()
    }
    return Buffer.concat(chunks, total)
}

/**
 * 解析动图缓存产物路径。
 *
 * 产物沿用既有图片缓存目录与哈希键，才能被 `signCacheUrl` 的协议层解析；
 * 因此不能另开 `cache/ugoira` 子目录。
 *
 * @param dataDir 数据目录
 * @param illustId 插画 ID
 * @returns 缓存目录、键前缀与两种格式的产物路径
 */
export function resolveUgoiraCachePaths(dataDir: string, illustId: string): UgoiraCachePaths {
    const outputDir = join(dataDir, 'cache', 'remote')
    const keyHash = createHash('sha256').update(illustId).digest('hex').slice(0, 32)
    return {
        outputDir,
        keyHash,
        webpPath: join(outputDir, `${keyHash}.webp`),
        gifPath: join(outputDir, `${keyHash}.gif`),
    }
}

/**
 * 判断路径是否为非空文件。
 *
 * @param path 文件路径
 * @returns 存在且字节数大于 0 时为 true
 */
function isNonEmptyFile(path: string): boolean {
    try {
        const stats = statSync(path)
        return stats.isFile() && stats.size > 0
    } catch {
        return false
    }
}

/**
 * 读取缓存侧车元信息。
 *
 * @param path 侧车 JSON 路径
 * @returns 合法元信息；缺失或损坏时返回 null
 */
function readCacheInfo(path: string): UgoiraCacheInfo | null {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
        if (typeof parsed !== 'object' || parsed === null) {
            return null
        }
        const record = parsed as Record<string, unknown>
        const frameCount = record.frameCount
        const durationMs = record.durationMs
        if (
            typeof frameCount !== 'number' ||
            typeof durationMs !== 'number' ||
            !Number.isFinite(frameCount) ||
            !Number.isFinite(durationMs)
        ) {
            return null
        }
        return { frameCount, durationMs }
    } catch {
        return null
    }
}

/**
 * 原子发布临时文件。
 *
 * 同一目录改名是原子的；Windows 上目标已存在时改名会失败，此时若目标已有非空产物
 * 直接复用它，否则删掉目标后重试。
 *
 * @param tempPath 临时文件路径
 * @param finalPath 最终路径
 * @returns 无
 * @throws {Error} 改名失败且目标没有可用产物时抛出
 */
function publishFile(tempPath: string, finalPath: string): void {
    try {
        renameSync(tempPath, finalPath)
        return
    } catch (error) {
        if (isNonEmptyFile(finalPath)) {
            rmSync(tempPath, { force: true })
            return
        }
        rmSync(finalPath, { force: true })
        try {
            renameSync(tempPath, finalPath)
        } catch {
            throw error
        }
    }
}

/**
 * 尽力写入缓存侧车元信息；失败不影响主产物。
 *
 * @param path 侧车 JSON 路径
 * @param info 帧数与时长
 * @returns 无
 */
function writeCacheInfo(path: string, info: UgoiraCacheInfo): void {
    const tempPath = `${path}.${randomBytes(4).toString('hex')}.tmp`
    try {
        writeFileSync(tempPath, JSON.stringify(info), 'utf8')
        publishFile(tempPath, path)
    } catch {
        // 侧车只用于缓存命中时显示帧数，写失败不应让已经成功的转码失败。
    } finally {
        rmSync(tempPath, { force: true })
    }
}

/**
 * 按请求格式读取已有缓存产物。
 *
 * @param paths 缓存路径
 * @param format 请求格式
 * @returns 命中结果；未命中时返回 null
 */
function readCachedUgoira(
    paths: UgoiraCachePaths,
    format: 'auto' | 'gif' | 'webp',
): ConvertedUgoira | null {
    const candidates: UgoiraFormat[] =
        format === 'webp' ? ['webp'] : format === 'gif' ? ['gif'] : ['webp', 'gif']
    for (const candidate of candidates) {
        const path = candidate === 'webp' ? paths.webpPath : paths.gifPath
        if (!isNonEmptyFile(path)) {
            continue
        }
        const info = readCacheInfo(`${path}.json`)
        return {
            key: `${paths.keyHash}.${candidate}`,
            frameCount: info?.frameCount ?? 0,
            durationMs: info?.durationMs ?? 0,
            format: candidate,
        }
    }
    return null
}

/**
 * 构造 ffmpeg 编码参数。
 *
 * @param listPath concat 清单路径
 * @param outputPath 输出文件路径
 * @param format 产物格式
 * @returns 参数列表
 */
function buildEncodeArgs(
    listPath: string,
    outputPath: string,
    format: UgoiraFormat,
): readonly string[] {
    const base = [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    ]
    if (format === 'webp') {
        return [
            ...base,
            '-c:v',
            'libwebp',
            '-lossless',
            '0',
            '-loop',
            '0',
            '-an',
            '-vsync',
            '0',
            outputPath,
        ]
    }
    return [...base, '-loop', '0', '-an', outputPath]
}

/**
 * 生成 ffmpeg concat 清单。
 *
 * 每帧写入时长 `delay / 1000` 秒，末尾重复最后一帧以满足 concat 解复用器。
 *
 * @param files 临时目录中的帧文件名
 * @param frames 帧信息
 * @returns 清单文本
 */
function buildConcatList(files: readonly string[], frames: PixivUgoiraMeta['frames']): string {
    const lines = ['ffconcat version 1.0']
    frames.forEach((frame, index) => {
        const file = files[index]
        if (!file) {
            return
        }
        lines.push(`file '${file}'`)
        lines.push(`duration ${(frame.delay / 1000).toFixed(3)}`)
    })
    const last = files[files.length - 1]
    if (last) {
        lines.push(`file '${last}'`)
    }
    return `${lines.join('\n')}\n`
}

/**
 * 下载并转换 Pixiv 动图为缓存文件。
 *
 * 先按 illustId 检查已有产物，命中时不发网络、不启动 ffmpeg；未命中才下载 ZIP 并转码。
 * 编码先写同目录临时文件，成功后原子改名；WebP 失败自动回退 GIF，取消时终止 ffmpeg。
 *
 * @param options 转换选项
 * @returns 缓存键、帧数、总时长与实际格式
 * @throws {Error} 下载失败、ZIP 解析失败、转换失败或取消时抛出
 */
export async function convertUgoira(options: ConvertUgoiraOptions): Promise<ConvertedUgoira> {
    const signal = options.signal
    signal?.throwIfAborted()
    const format = options.format ?? 'auto'
    const paths = resolveUgoiraCachePaths(options.dataDir, options.illustId)
    const cached = readCachedUgoira(paths, format)
    if (cached) {
        return cached
    }

    const meta = await getUgoiraMeta(options.client, options.illustId)
    if (meta.frames.length === 0) {
        throw new Error('Ugoira 元数据缺少帧')
    }
    signal?.throwIfAborted()

    const response = await (options.fetchImpl ?? pixivFetch())(meta.zipUrl, {
        headers: { Referer: pixivReferer },
        ...(signal ? { signal } : {}),
    })
    if (!response.ok) {
        throw new Error(`Ugoira 下载失败：HTTP ${String(response.status)}`)
    }
    const declaredLength = Number(response.headers.get('content-length') ?? '0')
    if (declaredLength > maxZipTotalBytes) {
        throw new Error('Ugoira ZIP 体积超过上限')
    }
    const archive = await readResponseLimited(response, maxZipTotalBytes, signal)
    signal?.throwIfAborted()
    if (archive.length > maxZipTotalBytes) {
        throw new Error('Ugoira ZIP 体积超过上限')
    }
    const entries = extractZipEntries(archive)
    const contents = new Map(entries.map((entry) => [entry.name, entry.data]))

    const tempDir = mkdtempSync(join(tmpdir(), 'picturex-ugoira-'))
    const durationMs = meta.frames.reduce((total, frame) => total + frame.delay, 0)
    const run = options.runFfmpeg ?? runFfmpeg

    try {
        const files: string[] = []
        meta.frames.forEach((frame, index) => {
            const data = contents.get(frame.file)
            if (!data) {
                throw new Error(`Ugoira 缺少帧文件：${frame.file}`)
            }
            const extension = extname(frame.file) || '.jpg'
            const name = `frame_${String(index).padStart(5, '0')}${extension}`
            writeFileSync(join(tempDir, name), data)
            files.push(name)
        })

        signal?.throwIfAborted()
        const listPath = join(tempDir, 'frames.ffconcat')
        writeFileSync(listPath, buildConcatList(files, meta.frames))
        mkdirSync(paths.outputDir, { recursive: true })

        /**
         * 编码一种格式并原子落盘。
         *
         * @param targetFormat 目标格式
         * @returns 转换结果
         * @throws {Error} ffmpeg 失败或取消时抛出
         */
        const encode = async (targetFormat: UgoiraFormat): Promise<ConvertedUgoira> => {
            const finalPath = targetFormat === 'webp' ? paths.webpPath : paths.gifPath
            const tempPath = join(
                paths.outputDir,
                `${paths.keyHash}.${randomBytes(6).toString('hex')}.${targetFormat}`,
            )
            try {
                await run(buildEncodeArgs(listPath, tempPath, targetFormat), signal)
                signal?.throwIfAborted()
                publishFile(tempPath, finalPath)
            } finally {
                rmSync(tempPath, { force: true })
            }
            const result: ConvertedUgoira = {
                key: `${paths.keyHash}.${targetFormat}`,
                frameCount: meta.frames.length,
                durationMs,
                format: targetFormat,
            }
            writeCacheInfo(`${finalPath}.json`, {
                frameCount: result.frameCount,
                durationMs: result.durationMs,
            })
            return result
        }

        if (format === 'webp') {
            return await encode('webp')
        }
        if (format === 'auto') {
            try {
                return await encode('webp')
            } catch (error) {
                // 取消不是编码失败，不能借机再跑一次 GIF。
                if (isUgoiraAbortError(error) || signal?.aborted === true) {
                    throw error
                }
            }
        }
        return await encode('gif')
    } finally {
        rmSync(tempDir, { recursive: true, force: true })
    }
}
