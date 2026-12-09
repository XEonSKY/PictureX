import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import ffmpegStatic from 'ffmpeg-static'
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

/** ffmpeg 可执行文件路径。 */
const ffmpegPath = ffmpegStatic ?? 'ffmpeg'

/** Pixiv 图片防盗链所需的 Referer。 */
const pixivReferer = 'https://www.pixiv.net/'

/** 动图转换结果。 */
export interface ConvertedUgoira {
    /** 缓存文件名，可直接用于 `signCacheUrl` */
    readonly key: string
    /** 帧数量 */
    readonly frameCount: number
    /** 动画总时长毫秒 */
    readonly durationMs: number
}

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
 * 执行 ffmpeg 并等待退出。
 *
 * @param args 参数列表
 * @returns 退出码为 0 时完成
 * @throws {Error} 进程启动失败或退出码非 0 时抛出
 */
function runFfmpeg(args: readonly string[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const child = spawn(ffmpegPath, args, {
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = `${stderr}${chunk.toString()}`.slice(-2000)
        })
        child.on('error', (error: Error) => {
            reject(error)
        })
        child.on('close', (code) => {
            if (code === 0) {
                resolve()
                return
            }
            reject(new Error(stderr.trim() || `ffmpeg 退出码 ${String(code)}`))
        })
    })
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
 * 先尝试 animated WebP，失败后回退 GIF；输出写入 `cache/remote/<sha256(illustId) 前 32 位>`。
 *
 * @param options 转换选项
 * @returns 缓存键、帧数与总时长
 * @throws {Error} 下载失败、ZIP 解析失败或 ffmpeg 转换失败时抛出
 */
export async function convertUgoira(options: ConvertUgoiraOptions): Promise<ConvertedUgoira> {
    const meta = await getUgoiraMeta(options.client, options.illustId)
    if (meta.frames.length === 0) {
        throw new Error('Ugoira 元数据缺少帧')
    }

    const response = await (options.fetchImpl ?? pixivFetch())(meta.zipUrl, {
        headers: { Referer: pixivReferer },
    })
    if (!response.ok) {
        throw new Error(`Ugoira 下载失败：HTTP ${String(response.status)}`)
    }
    const declaredLength = Number(response.headers.get('content-length') ?? '0')
    if (declaredLength > maxZipTotalBytes) {
        throw new Error('Ugoira ZIP 体积超过上限')
    }
    const archive = Buffer.from(await response.arrayBuffer())
    if (archive.length > maxZipTotalBytes) {
        throw new Error('Ugoira ZIP 体积超过上限')
    }
    const entries = extractZipEntries(archive)
    const contents = new Map(entries.map((entry) => [entry.name, entry.data]))

    const tempDir = mkdtempSync(join(tmpdir(), 'picturex-ugoira-'))
    const outputDir = join(options.dataDir, 'cache', 'remote')
    const keyHash = createHash('sha256').update(options.illustId).digest('hex').slice(0, 32)
    const durationMs = meta.frames.reduce((total, frame) => total + frame.delay, 0)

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

        const listPath = join(tempDir, 'frames.ffconcat')
        writeFileSync(listPath, buildConcatList(files, meta.frames))
        mkdirSync(outputDir, { recursive: true })

        const webpPath = join(outputDir, `${keyHash}.webp`)
        const format = options.format ?? 'auto'
        /**
         * 编码 animated WebP。
         *
         * @returns 转换结果
         */
        const encodeWebp = async (): Promise<ConvertedUgoira> => {
            await runFfmpeg([
                '-y',
                '-f',
                'concat',
                '-safe',
                '0',
                '-i',
                listPath,
                '-vf',
                'scale=trunc(iw/2)*2:trunc(ih/2)*2',
                '-c:v',
                'libwebp',
                '-lossless',
                '0',
                '-loop',
                '0',
                '-an',
                '-vsync',
                '0',
                webpPath,
            ])
            return { key: `${keyHash}.webp`, frameCount: meta.frames.length, durationMs }
        }
        if (format === 'webp') {
            return await encodeWebp()
        }
        if (format === 'auto') {
            try {
                return await encodeWebp()
            } catch {
                rmSync(webpPath, { force: true })
            }
        }

        const gifPath = join(outputDir, `${keyHash}.gif`)
        await runFfmpeg([
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            listPath,
            '-vf',
            'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-loop',
            '0',
            '-an',
            gifPath,
        ])
        return { key: `${keyHash}.gif`, frameCount: meta.frames.length, durationMs }
    } finally {
        rmSync(tempDir, { recursive: true, force: true })
    }
}
