import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { analyzeAssetFile } from '../media/analyze'
import { persistAssetAnalysis } from '../media/analyze-task'
import { looseAlbumRootPath } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import { generateAlbumId } from '../id'
import { createAlbumData } from './manifest'
import { linkSingleFile, linkedStorageKey, unbindAsset } from './linked'
import { coreLogger } from '../util/logger'
import { nowSeconds } from '../util/time'

/**
 * 散装媒体逻辑相册。
 *
 * 内置查看器打开一个不在图库里的文件时，登记进这个唯一的逻辑相册（`kind = 'linked'`、
 * 根目录为空），不复制、不改名、不在源目录写任何东西。它和「关联文件夹」共用一套记录，
 * 区别只有两点：根目录为空，因此存储键直接是绝对路径；移除即解绑，不进回收站。
 */

/** 逻辑相册的显示名。 */
export const looseAlbumName = '全局相册'

/** 逻辑相册的根目录占位，与契约共用同一个常量。 */
export const looseRootPath = looseAlbumRootPath

/**
 * 判断一条相册记录是不是散装媒体逻辑相册。
 *
 * @param kind 相册形态
 * @param rootPath 相册根目录
 * @returns 是散装媒体逻辑相册时为 true
 */
export function isLooseAlbum(kind: string, rootPath: string): boolean {
    return kind === 'linked' && rootPath === looseRootPath
}

/**
 * 取散装媒体逻辑相册的 ID，没有时创建一个。
 *
 * 数据目录固定在数据根 `link/<相册ID>`，与关联相册共用同一套相册数据格式。
 *
 * @param database 应用数据库
 * @param appDataDir 应用数据根
 * @returns 相册 ID
 */
export function ensureLooseAlbum(database: AppDatabase, appDataDir: string): string {
    const existing = database
        .prepare('SELECT id, data_dir FROM albums WHERE kind = ? AND root_path = ?')
        .get('linked', looseRootPath) as { id: string; data_dir: string } | undefined
    if (existing) {
        const dataDir =
            existing.data_dir.length > 0 ? existing.data_dir : join(appDataDir, 'link', existing.id)
        // 数据目录可能被用户整体删除：缺少 album.json 时按同一 ID 重建，避免相册变成空壳。
        if (!existsSync(join(dataDir, 'index.json')) && !existsSync(join(dataDir, 'album.json'))) {
            createAlbumData(dataDir, { name: looseAlbumName, id: existing.id }, '')
        }
        if (existing.data_dir !== dataDir) {
            database
                .prepare('UPDATE albums SET data_dir = ? WHERE id = ?')
                .run(dataDir, existing.id)
        }
        return existing.id
    }
    const id = generateAlbumId()
    const now = nowSeconds()
    const dataDir = join(appDataDir, 'link', id)
    createAlbumData(dataDir, { name: looseAlbumName, id }, '')
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision,
                capabilities_json, status, last_opened_at, last_synced_at, kind, data_dir)
             VALUES (?, ?, ?, 0, 0, '{}', 'online', ?, ?, 'linked', ?)`,
        )
        .run(id, looseRootPath, looseAlbumName, now, now, dataDir)
    return id
}

/**
 * 把一个外部文件登记进散装媒体逻辑相册。
 *
 * @param options 数据库、设备与文件绝对路径
 * @returns 相册 ID、序号与是否新建
 */
export async function linkLooseFile(options: {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录，缩略图缓存位于其下的 `cache` 目录；省略时不补缩略图 */
    readonly dataDir?: string
    /** 当前设备 ID */
    readonly deviceId: string
    /** 文件绝对路径 */
    readonly filePath: string
    /** 可注入时钟 */
    readonly now?: () => number
}): Promise<{ albumId: string; seq: number; created: boolean }> {
    const albumId = ensureLooseAlbum(
        options.database,
        options.dataDir ?? dirname(options.database.path),
    )
    const linked = await linkSingleFile({
        database: options.database,
        albumId,
        root: '',
        deviceId: options.deviceId,
        filePath: options.filePath,
        ...(options.now ? { now: options.now } : {}),
    })
    // 散装文件不经过导入流水线，缩略图要自己补：不补就只有一块空封面。
    if (options.dataDir !== undefined) {
        populateLooseThumb({
            database: options.database,
            dataDir: options.dataDir,
            albumId,
            seq: linked.seq,
            filePath: options.filePath,
        })
    }
    return { albumId, seq: linked.seq, created: linked.created }
}

/**
 * 判断某个散装文件是否已经被别的相册收录。
 *
 * 只比较绝对路径：另一个关联相册登记了同一路径时，散装记录就是重复的。
 * 相册包导入会重命名为序号文件名，路径不再可比，这种情况由导入流程在写库时解绑。
 *
 * @param database 应用数据库
 * @param albumId 当前相册 ID
 * @param absolutePath 文件绝对路径
 * @returns 已被别的相册收录时为 true
 */
function adoptedPathSet(database: AppDatabase, albumId: string): Set<string> {
    const rows = database
        .prepare(
            `SELECT a.storage_key, al.root_path
             FROM assets a JOIN albums al ON al.id = a.album_id
             WHERE a.album_id <> ? AND a.deleted_at IS NULL AND al.kind = 'linked'
               AND TRIM(al.root_path) <> ''`,
        )
        .all(albumId) as { storage_key: string; root_path: string }[]
    return new Set(rows.map((row) => normalizePath(resolve(row.root_path, row.storage_key))))
}

/**
 * 把路径规范成可比较的形式：统一正斜杠、Windows 下忽略大小写。
 *
 * @param path 绝对路径
 * @returns 规范路径
 */
function normalizePath(path: string): string {
    const slashed = path.split('\\').join('/')
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed
}

/**
 * 解除散装媒体逻辑相册里已失效或已被收录的记录。
 *
 * 文件所在目录本身不可达时保留记录：那多半是移动硬盘或网络盘暂时离线，
 * 不能当成用户删了文件，否则一次掉盘就会清空整册。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 解除的记录数
 */
export function unbindLooseAssets(database: AppDatabase, albumId: string): { removed: number } {
    const rows = database
        .prepare(
            `SELECT seq, storage_key FROM assets
             WHERE album_id = ? AND deleted_at IS NULL`,
        )
        .all(albumId) as { seq: number; storage_key: string }[]
    const orphaned: number[] = []
    // 被别的相册收录的路径只查一次：逐行查询会变成 N+1，散装资产上百条时首读明显卡顿。
    const adopted = adoptedPathSet(database, albumId)
    const readableDirs = new Map<string, boolean>()
    for (const row of rows) {
        const absolute = resolve(row.storage_key)
        const directory = dirname(absolute)
        let readable = readableDirs.get(directory)
        if (readable === undefined) {
            readable = isDirectoryReadable(directory)
            readableDirs.set(directory, readable)
        }
        if (!readable) {
            continue
        }
        if (!existsSync(absolute) || adopted.has(normalizePath(absolute))) {
            orphaned.push(row.seq)
        }
    }
    if (orphaned.length === 0) {
        return { removed: 0 }
    }
    database.transaction((): void => {
        for (const seq of orphaned) {
            unbindAsset(database, albumId, seq)
        }
    })
    return { removed: orphaned.length }
}

/**
 * 目录是否存在且可读。
 *
 * @param path 目录绝对路径
 * @returns 可读时为 true
 */
function isDirectoryReadable(path: string): boolean {
    try {
        return statSync(path).isDirectory()
    } catch {
        return false
    }
}

/**
 * 文件已经入库到别的相册时，解绑散装记录。
 *
 * 导入流程拿到的是源文件绝对路径，和散装记录的存储键直接可比；
 * 这里只在导入成功后调用一次，条目很少，代价可以忽略。
 *
 * @param database 应用数据库
 * @param sourcePath 已入库文件的源路径
 * @returns 解除的记录数
 */
export function unbindAdoptedLoose(database: AppDatabase, sourcePath: string): number {
    const album = database
        .prepare('SELECT id FROM albums WHERE kind = ? AND root_path = ?')
        .get('linked', looseRootPath) as { id: string } | undefined
    if (!album) {
        return 0
    }
    const key = linkedStorageKey(resolve(sourcePath))
    const row = database
        .prepare('SELECT seq FROM assets WHERE album_id = ? AND storage_key = ?')
        .get(album.id, key) as { seq: number } | undefined
    if (!row) {
        return 0
    }
    unbindAsset(database, album.id, row.seq)
    return 1
}

/**
 * 给一条散装资产补齐缩略图与派生数据。
 *
 * 散装文件不经过导入流水线，没有任务会去生成 256/64 档缩略图；
 * 这里复用单条分析链路，后台补一次即可，失败只记日志、不影响浏览。
 *
 * @param options 数据库、数据目录、相册与资产
 * @returns 无
 */
export function populateLooseThumb(options: {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 文件绝对路径 */
    readonly filePath: string
}): void {
    const path = resolve(options.filePath)
    void (async (): Promise<void> => {
        try {
            const analysis = await analyzeAssetFile({
                path,
                kind: probeKind(path),
            })
            await persistAssetAnalysis({
                database: options.database,
                cacheRoot: join(options.dataDir, 'cache'),
                albumId: options.albumId,
                seq: options.seq,
                path,
                result: analysis,
            })
        } catch (error) {
            coreLogger.warn('Loose asset thumbnail backfill failed', {
                message: error instanceof Error ? error.message : String(error),
            })
        }
    })()
}

/**
 * 按扩展名判断媒体类型。
 *
 * @param path 文件路径
 * @returns 图片或视频
 */
function probeKind(path: string): 'image' | 'video' {
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
    return ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi'].includes(ext) ? 'video' : 'image'
}
