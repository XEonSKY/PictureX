import { mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 目录项。 */
export interface DirectoryEntry {
    /** 名称 */
    readonly name: string
    /** 绝对路径 */
    readonly path: string
    /** 是否为目录 */
    readonly isDirectory: boolean
    /** 文件字节数，目录为 0 */
    readonly size: number
}

/** 路径状态。 */
export interface PathStat {
    /** 是否存在 */
    readonly exists: boolean
    /** 是否为目录 */
    readonly isDirectory: boolean
    /** 文件字节数，目录或不存在为 0 */
    readonly size: number
}

/** 单批并行 stat 数量：大目录不会瞬间打满系统调用。 */
const statBatch = 64

/**
 * 列出目录下的一层内容，目录在前，其余按名称升序。
 *
 * 隐藏文件同样返回；并发删除、悬空链接等不可读条目跳过，单条坏条目不让整次浏览失败。
 *
 * @param path 目录绝对路径
 * @returns 目录项列表
 * @throws {Error} 路径不存在或不是目录时抛出
 */
export async function listDirectory(path: string): Promise<DirectoryEntry[]> {
    const entries = await readdir(path, { withFileTypes: true })
    const result: DirectoryEntry[] = []
    for (let start = 0; start < entries.length; start += statBatch) {
        const batch = entries.slice(start, start + statBatch)
        const items = await Promise.all(
            batch.map(async (entry): Promise<DirectoryEntry | null> => {
                const fullPath = join(path, entry.name)
                try {
                    const info = await stat(fullPath)
                    const isDirectory = info.isDirectory()
                    return {
                        name: entry.name,
                        path: fullPath,
                        isDirectory,
                        size: isDirectory ? 0 : info.size,
                    }
                } catch {
                    // 条目在遍历期间被删除或链接目标缺失：跳过，避免一条坏条目拖垮整个目录。
                    return null
                }
            }),
        )
        for (const item of items) {
            if (item !== null) {
                result.push(item)
            }
        }
    }
    return result.sort((left, right) => {
        if (left.isDirectory !== right.isDirectory) {
            return left.isDirectory ? -1 : 1
        }
        if (left.name === right.name) {
            return 0
        }
        return left.name < right.name ? -1 : 1
    })
}

/**
 * 读取路径状态，不存在时返回空状态而不抛错。
 *
 * @param path 目标路径
 * @returns 路径状态
 */
export async function statPath(path: string): Promise<PathStat> {
    try {
        const info = await stat(path)
        const isDirectory = info.isDirectory()
        return {
            exists: true,
            isDirectory,
            size: isDirectory ? 0 : info.size,
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // 只有确实不存在时才返回空状态；权限/IO 错误必须上抛，否则会被误判为离线。
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { exists: false, isDirectory: false, size: 0 }
        }
        throw error
    }
}

/**
 * 递归创建目录，目录已存在时不做任何事。
 *
 * @param path 目录路径
 * @returns 无
 * @throws {Error} 创建失败时抛出
 */
export async function ensureDirectory(path: string): Promise<void> {
    await mkdir(path, { recursive: true })
}
