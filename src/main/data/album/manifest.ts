import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { AppError, type AlbumManifest } from '../../../renderer/contracts'
import {
    albumIndexJsonPath,
    createAlbumIndexJson,
    readAlbumIndexJson,
    updateAlbumIndexJson,
    writeAlbumIndexJson,
} from './index-json'
import { nowSeconds } from '../util/time'
import { albumSchemaVersion } from '../database/album-schema'
import { openSqliteDatabase } from '../database/sqlite'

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
    /** 相册数据目录：普通相册为 `.px` */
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
    /** 已登记的本地相册 ID（`app.db.albums.album_id`） */
    albumId: number
    /** 当前时间，便于测试 */
    now?: number
}

/**
 * 打开相册数据目录，校验清单并返回相册包信息。
 *
 * @param dataDir 相册数据目录（`.px`）
 * @param root 相册媒体根；缺省时按数据目录推断
 * @returns 相册数据
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function openAlbumData(dataDir: string, root: string = dataDir): AlbumPackage {
    const manifest = readAlbumIndexJson(dataDir)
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
 * 在指定数据目录创建相册数据（只写 index.json，数据库按需创建）。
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
    const manifestPath = albumIndexJsonPath(dataDir)
    if (existsSync(manifestPath)) {
        throw new AppError('CONFLICT', '相册已存在')
    }
    mkdirSync(dataDir, { recursive: true })
    const now = options.now ?? nowSeconds()
    const manifest = createAlbumIndexJson({
        albumId: options.albumId,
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
 * 为普通相册原地重建腾出 `.px` 目录：已有目录先改名备份。
 *
 * 无论目录内是旧结构、损坏数据还是未登记的当前版本包，都原样改名到同级的
 * `.px.backup-*`，不覆盖任何旧文件，媒体文件保持原位；随后由调用方创建当前结构。
 *
 * @param root 相册媒体根
 * @param tag 备份路径后缀，默认当前毫秒时间戳
 * @returns 备份目录绝对路径；原本没有 `.px` 时为 null
 */
export function backupAlbumPackageData(
    root: string,
    tag: string = String(Date.now()),
): string | null {
    const dataDir = albumDataDirOf(root)
    if (!existsSync(dataDir)) {
        return null
    }
    let backupPath = `${dataDir}.backup-${tag}`
    let suffix = 2
    while (existsSync(backupPath)) {
        backupPath = `${dataDir}.backup-${tag}-${String(suffix)}`
        suffix += 1
    }
    renameSync(dataDir, backupPath)
    return backupPath
}

/**
 * 判断目录内已有 `.px` 相册数据是否与当前结构兼容。
 *
 * 兼容条件：`index.json` 满足当前格式版本，且（若存在）`index.db` 的 user_version
 * 等于当前相册库结构版本并包含核心资产/标签表。兼容时可直接沿用，不能备份重建。
 *
 * @param root 相册根目录
 * @returns 可沿用已有数据时返回 true
 */
export function isCompatibleAlbumPackage(root: string): boolean {
    const dataDir = albumDataDirOf(root)
    try {
        readAlbumIndexJson(dataDir)
    } catch {
        return false
    }
    const indexDbPath = join(dataDir, 'index.db')
    if (!existsSync(indexDbPath)) {
        return true
    }
    let db: ReturnType<typeof openSqliteDatabase> | null = null
    try {
        db = openSqliteDatabase(indexDbPath, { readOnly: true })
        const versionRow = db.prepare('PRAGMA user_version').get() as
            { user_version?: number } | undefined
        if (Number(versionRow?.user_version ?? 0) !== albumSchemaVersion) {
            return false
        }
        const rows = db
            .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .all() as { name: string }[]
        const tables = new Set(rows.map((row) => row.name))
        return ['files', 'file_exts', 'tags', 'file_tags'].every((name) => tables.has(name))
    } catch {
        return false
    } finally {
        db?.close()
    }
}

/**
 * 重命名相册并回写指定数据目录的清单。
 *
 * @param dataDir 相册数据目录
 * @param name 新名称
 * @returns 更新后的清单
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
 */
/**
 * 公开接口。
 * @public
 */
export function renameAlbumPackage(root: string, name: string): AlbumManifest {
    return renameAlbumData(albumDataDirOf(root), name)
}

/**
 * 在候选目录中按相册 ID 重新定位相册，用于搬移后重连。
 *
 * @param albumId 目标相册 ID
 * @param candidates 候选目录
 * @returns 命中的数据目录，未找到返回 null
 */
/**
 * 公开接口。
 * @public
 */
export function reconnectAlbum(albumId: number, candidates: readonly string[]): string | null {
    for (const candidate of candidates) {
        for (const dataDir of [candidate, albumDataDirOf(candidate)]) {
            const manifestPath = albumIndexJsonPath(dataDir)
            if (!existsSync(manifestPath)) {
                continue
            }
            try {
                const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
                    album_id?: unknown
                }
                if (manifest.album_id === albumId) {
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
/**
 * 公开接口。
 * @public
 */
export function listAlbumDirectories(root: string): string[] {
    if (!existsSync(root)) {
        return []
    }
    return readdirSync(root)
        .map((name) => join(root, name))
        .filter((path) => statSync(path).isDirectory())
}
