import { readdir, stat } from 'node:fs/promises'
import { basename, extname, join, relative } from 'node:path'
import { detectMedia } from '../media/mime'
import type { MediaKind } from '../media/mime'
import { readErrorCode } from '../util/error-code'

export { detectMedia }

/**
 * 读取路径状态，失败时返回 null。
 *
 * @param path 文件或目录路径
 * @returns 状态对象，不存在或无权限时为 null
 */
async function statOrNull(path: string): Promise<Awaited<ReturnType<typeof stat>> | null> {
    try {
        return await stat(path)
    } catch {
        return null
    }
}

/** 扫描到的媒体文件。 */
export interface MediaFile {
    /** 绝对路径 */
    readonly path: string
    /** 相对源根目录的路径 */
    readonly relativePath: string
    /** 字节大小 */
    readonly size: number
    /** 最后修改时间（毫秒），与路径和大小一起作为内容哈希缓存的失效键 */
    readonly mtimeMs: number
    /** 小写扩展名，不含点 */
    readonly ext: string
    /** MIME 类型 */
    readonly mime: string
    /** 媒体类型 */
    readonly kind: MediaKind
}

/** 扫描参数。 */
export interface ScanOptions {
    /** 取消信号 */
    readonly signal?: AbortSignal
    /** 是否包含隐藏文件，默认 false */
    readonly includeHidden?: boolean
    /** 最大文件数，默认不限制 */
    readonly maxFiles?: number
}

/** 临时文件后缀。 */
const temporarySuffixes = ['.tmp', '.part', '.crdownload', '.download', '~']

/**
 * 判断文件名是否应跳过。
 *
 * @param name 文件名
 * @param includeHidden 是否包含隐藏文件
 * @returns 是否跳过
 */
function shouldSkip(name: string, includeHidden: boolean): boolean {
    if (name === '.px' || name.startsWith('.px-import-')) {
        return true
    }
    if (!includeHidden && name.startsWith('.')) {
        return true
    }
    const lower = name.toLowerCase()
    return temporarySuffixes.some((suffix) => lower.endsWith(suffix))
}

/**
 * 读取文件大小与修改时间。
 *
 * 一次 stat 同时拿到大小和 mtime：后者让预览与正式导入共享的已知哈希缓存
 * 能在源文件被改写后自动失效，而不是只凭大小误用旧摘要。
 *
 * @param path 文件路径
 * @returns 大小与修改时间；读取失败返回 null
 */
async function readFileInfo(path: string): Promise<{ size: number; mtimeMs: number } | null> {
    const info = await statOrNull(path)
    if (info === null || info === undefined || typeof info.size !== 'number') {
        return null
    }
    return { size: info.size, mtimeMs: Number(info.mtimeMs) }
}

/**
 * 递归扫描目录，产出受支持的媒体文件。
 *
 * 使用同步目录读取配合异步迭代，避免一次性收集超大目录。
 *
 * @param root 源根目录
 * @param options 扫描参数
 * @returns 媒体文件异步迭代器
 */
export async function* scanMediaFiles(
    root: string,
    options: ScanOptions = {},
): AsyncGenerator<MediaFile> {
    const includeHidden = options.includeHidden ?? false
    const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY
    let count = 0
    // 单个文件也可以作为源：拖拽导入时用户常常只丢一个文件进来。
    const rootStat = await statOrNull(root)
    if (rootStat?.isFile() === true) {
        const name = basename(root)
        const media = shouldSkip(name, includeHidden) ? null : detectMedia(extname(name))
        if (media) {
            yield {
                path: root,
                relativePath: name,
                size: Number(rootStat.size),
                mtimeMs: Number(rootStat.mtimeMs),
                ext: extname(name).slice(1).toLowerCase(),
                mime: media.mime,
                kind: media.kind,
            }
        }
        return
    }
    const stack: string[] = [root]
    /** 单批并发 stat 数量：避免逐文件串行系统调用，也不让大目录瞬间打满 IO。 */
    const statBatch = 32

    while (stack.length > 0) {
        if (options.signal?.aborted) {
            return
        }
        const directory = stack.pop() as string
        let entries
        try {
            entries = await readdir(directory, { withFileTypes: true })
        } catch (error) {
            // 子目录在扫描期间被删除可跳过；权限/IO 错误必须上抛，不能伪装成「0 个媒体」。
            const code = readErrorCode(error)
            if (code === 'ENOENT' || code === 'ENOTDIR') {
                continue
            }
            throw error
        }
        const mediaFiles: {
            fullPath: string
            name: string
            media: NonNullable<ReturnType<typeof detectMedia>>
        }[] = []
        for (let index = 0; index < entries.length; index += 1) {
            const entry = entries[index] as (typeof entries)[number]
            if (options.signal?.aborted) {
                return
            }
            if (index > 0 && index % 200 === 0) {
                // 大目录同步遍历会长时间霸占事件循环，定期让出给 IPC 与任务进度。
                await new Promise<void>((resolveYield) => setImmediate(resolveYield))
            }
            if (shouldSkip(entry.name, includeHidden)) {
                continue
            }
            const fullPath = join(directory, entry.name)
            if (entry.isDirectory()) {
                stack.push(fullPath)
                continue
            }
            if (!entry.isFile()) {
                continue
            }
            const media = detectMedia(extname(entry.name))
            if (!media) {
                continue
            }
            mediaFiles.push({ fullPath, name: entry.name, media })
        }
        for (let start = 0; start < mediaFiles.length; start += statBatch) {
            if (options.signal?.aborted) {
                return
            }
            const batch = mediaFiles.slice(start, start + statBatch)
            const infos = await Promise.all(batch.map((item) => readFileInfo(item.fullPath)))
            for (let offset = 0; offset < batch.length; offset += 1) {
                const info = infos[offset]
                if (info === null || info === undefined) {
                    continue
                }
                const item = batch[offset]!
                count += 1
                yield {
                    path: item.fullPath,
                    relativePath: relative(root, item.fullPath),
                    size: info.size,
                    mtimeMs: info.mtimeMs,
                    ext: extname(item.name).slice(1).toLowerCase(),
                    mime: item.media.mime,
                    kind: item.media.kind,
                }
                if (count >= maxFiles) {
                    return
                }
            }
        }
    }
}

/**
 * 收集目录下全部受支持媒体文件。
 *
 * @param root 源根目录
 * @param options 扫描参数
 * @returns 媒体文件列表
 */
export async function collectMediaFiles(
    root: string,
    options: ScanOptions = {},
): Promise<MediaFile[]> {
    const files: MediaFile[] = []
    for await (const file of scanMediaFiles(root, options)) {
        files.push(file)
    }
    return files
}
