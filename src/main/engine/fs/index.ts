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

/**
 * 列出目录下的一层内容，目录在前，其余按名称升序。
 *
 * 隐藏文件同样返回。
 *
 * @param path 目录绝对路径
 * @returns 目录项列表
 * @throws {Error} 路径不存在或不是目录时抛出
 */
export async function listDirectory(path: string): Promise<DirectoryEntry[]> {
    const entries = await readdir(path, { withFileTypes: true })
    const result = await Promise.all(
        entries.map(async (entry): Promise<DirectoryEntry> => {
            const fullPath = join(path, entry.name)
            const info = await stat(fullPath)
            const isDirectory = info.isDirectory()
            return {
                name: entry.name,
                path: fullPath,
                isDirectory,
                size: isDirectory ? 0 : info.size,
            }
        }),
    )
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
    } catch {
        return { exists: false, isDirectory: false, size: 0 }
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
