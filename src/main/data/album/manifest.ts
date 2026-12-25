import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { AppError, type AlbumManifest } from '../../../renderer/contracts'
import { generateAlbumId } from '../id'
import {
    albumIndexJsonPath,
    createAlbumIndexJson,
    readAlbumIndexJson,
    updateAlbumIndexJson,
    writeAlbumIndexJson,
} from './index-json'
import { nowSeconds } from '../util/time'
import { openAlbumDatabase } from './album-db'

/** 相册在用户文件夹里存放自身数据的目录名。 */
const ALBUM_DATA_DIR_NAME = '.px'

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
 * `index.json` 承载相册设置、同步状态与计数；文件索引在 `.px/index.db`。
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
    return albumIndexJsonPath(dataDir)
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
    const manifest = readAlbumIndexJson(dataDir)
    // 打开相册时顺手把旧版 index.db 结构迁移到新版，保证用户检查数据目录时已升级。
    if (existsSync(join(dataDir, 'index.db'))) {
        openAlbumDatabase(dataDir)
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
    const now = options.now ?? nowSeconds()
    const manifest = createAlbumIndexJson({
        id: options.id ?? generateAlbumId(),
        name: options.name,
        now,
    })

    writeAlbumIndexJson(dataDir, manifest)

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
    return updateAlbumIndexJson(dataDir, (current) => ({ ...current, name }))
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
