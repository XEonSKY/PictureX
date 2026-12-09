import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { albumManifestSchema, AppError, type AlbumManifest } from '@picturex/contracts'
import { generateAlbumId } from '@picturex/core/id'
import { readJsonWithBackup, writeJsonAtomic } from '@picturex/core/utils/atomic-json'

/** 相册在用户文件夹里存放自身数据的目录名。 */
export const ALBUM_DATA_DIR_NAME = '.px'

/**
 * 计算相册在本机的位置。
 *
 * @param root 相册媒体根（用户文件夹）
 * @returns `<相册根>/.px` 绝对路径
 */
export function albumDataDirOf(root: string): string {
    return join(root, ALBUM_DATA_DIR_NAME)
}

/**
 * 已打开的相册数据。
 *
 * `album.json` 只承载人类可读设置；索引、同步状态与向量分别在 `.px` 下的
 * `index.db`、`vectors.db` 里。
 */
export interface AlbumPackage {
    /** 相册媒体根（用户文件夹） */
    readonly root: string
    /** 相册数据目录：普通相册为 `.px`，关联相册为数据根 `link/<相册ID>` */
    readonly dataDir: string
    /** 清单（设置） */
    readonly manifest: AlbumManifest
    /** 媒体根绝对路径；与相册根相同 */
    readonly mediaRootPath: string
}

/** 创建相册参数。 */
export interface CreateAlbumOptions {
    /** 显示名称 */
    name: string
    /** 指定相册 ID，缺省随机生成 */
    id?: string
    /** 当前时间，便于测试 */
    now?: number
}

/**
 * 清单文件路径。
 *
 * @param dataDir 相册数据目录
 * @returns `album.json` 绝对路径
 */
function manifestPathOf(dataDir: string): string {
    return join(dataDir, 'album.json')
}

/**
 * 打开相册数据目录，校验清单并补齐缺失目录。
 *
 * @param dataDir 相册数据目录（`.px` 或数据根 `link/<相册ID>`）
 * @param root 相册媒体根；缺省时按数据目录推断
 * @returns 相册数据
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function openAlbumData(dataDir: string, root: string = dataDir): AlbumPackage {
    const manifestPath = manifestPathOf(dataDir)
    if (!existsSync(manifestPath)) {
        throw new AppError('NOT_FOUND', '未找到 album.json')
    }
    const raw = readJsonWithBackup<Record<string, unknown> | null>(manifestPath, null)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AppError('BAD_REQUEST', 'album.json 不是合法 JSON')
    }
    // 版本闸：只接受当前格式，旧格式由迁移步骤先行处理。
    const declaredVersion = raw['formatVersion']
    if (declaredVersion !== 0) {
        throw new AppError(
            'BAD_REQUEST',
            `相册格式版本 ${String(declaredVersion)} 不受支持（需要 0）`,
        )
    }
    let manifest: AlbumManifest
    try {
        manifest = albumManifestSchema.parse(raw)
    } catch {
        throw new AppError('BAD_REQUEST', 'album.json 字段非法')
    }
    // 缺时间戳时补写一次；不动任何索引数据。
    if (raw['createdAt'] === undefined || raw['updatedAt'] === undefined) {
        try {
            writeJsonAtomic(manifestPath, manifest)
        } catch {
            // 只读介质或网络盘：保持可读即可，修复写盘失败不阻断打开相册。
        }
    }
    return { root, dataDir, manifest, mediaRootPath: root }
}

/**
 * 打开普通相册：数据目录固定为相册根下的 `.px`。
 *
 * @param root 相册媒体根
 * @returns 相册数据
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function openAlbumPackage(root: string): AlbumPackage {
    return openAlbumData(albumDataDirOf(root), root)
}

/**
 * 在指定数据目录创建相册数据。
 *
 * @param dataDir 相册数据目录
 * @param options 创建参数
 * @param root 相册媒体根；缺省时按数据目录推断
 * @returns 相册数据
 * @throws {AppError} 目录已有清单时抛出
 */
export function createAlbumData(
    dataDir: string,
    options: CreateAlbumOptions,
    root: string = dataDir,
): AlbumPackage {
    const manifestPath = manifestPathOf(dataDir)
    if (existsSync(manifestPath)) {
        throw new AppError('CONFLICT', '相册已存在')
    }
    mkdirSync(dataDir, { recursive: true })
    const now = options.now ?? Date.now()
    const manifest = albumManifestSchema.parse({
        id: options.id ?? generateAlbumId(),
        name: options.name,
        formatVersion: 0,
        createdAt: now,
        updatedAt: now,
    })

    writeJsonAtomic(manifestPath, manifest)

    return { root, dataDir, manifest, mediaRootPath: root }
}

/**
 * 创建普通相册：数据写入相册根下的 `.px`。
 *
 * @param root 相册媒体根
 * @param options 创建参数
 * @returns 相册数据
 * @throws {AppError} `.px` 中已有清单时抛出
 */
export function createAlbumPackage(root: string, options: CreateAlbumOptions): AlbumPackage {
    mkdirSync(root, { recursive: true })
    return createAlbumData(albumDataDirOf(root), options, root)
}

/**
 * 重命名相册并回写指定数据目录的清单。
 *
 * @param dataDir 相册数据目录
 * @param name 新名称
 * @returns 更新后的清单
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function renameAlbumData(dataDir: string, name: string): AlbumManifest {
    const album = openAlbumData(dataDir)
    const manifest: AlbumManifest = { ...album.manifest, name, updatedAt: Date.now() }
    writeJsonAtomic(manifestPathOf(dataDir), manifest)
    return manifest
}

/**
 * 重命名普通相册（数据目录为 `.px`）。
 *
 * @param root 相册媒体根
 * @param name 新名称
 * @returns 更新后的清单
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function renameAlbumPackage(root: string, name: string): AlbumManifest {
    return renameAlbumData(albumDataDirOf(root), name)
}

/**
 * 在候选目录中按相册 ID 重新定位相册，用于搬移后重连。
 *
 * 候选可以是相册根（检查其中的 `.px`），也可以直接是数据目录。
 *
 * @param albumId 目标相册 ID
 * @param candidates 候选目录
 * @returns 命中的数据目录，未找到返回 null
 */
export function reconnectAlbum(albumId: string, candidates: readonly string[]): string | null {
    for (const candidate of candidates) {
        for (const dataDir of [candidate, albumDataDirOf(candidate)]) {
            const manifestPath = manifestPathOf(dataDir)
            if (!existsSync(manifestPath)) {
                continue
            }
            try {
                const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id?: unknown }
                if (manifest.id === albumId) {
                    return dataDir
                }
            } catch {
                continue
            }
        }
    }
    return null
}

/**
 * 列出目录下的子目录。
 *
 * @param root 父目录
 * @returns 子目录绝对路径
 */
export function listAlbumDirectories(root: string): string[] {
    if (!existsSync(root)) {
        return []
    }
    return readdirSync(root)
        .map((name) => join(root, name))
        .filter((path) => statSync(path).isDirectory())
}

/**
 * 判断路径是否是相册数据目录。
 *
 * @param path 目录路径
 * @returns 目录名为 `.px` 时为 true
 */
export function isAlbumDataDir(path: string): boolean {
    return basename(path) === ALBUM_DATA_DIR_NAME
}
