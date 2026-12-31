import { existsSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { AppDatabase } from '../database'
import { openAlbumStore } from './album-store'
import { linkSingleFile, linkedStorageKey, unbindAsset } from './linked'
import {
    findAlbumRecordByPath,
    insertAlbumRecord,
    looseAlbumPath,
    listAlbumRecords,
} from './registry'
import { analyzeAssetFile } from '../media/analyze'
import { persistAssetAnalysis } from '../media/analyze-task'
import { looseAlbumRootPath } from '../../../renderer/contracts'
import { coreLogger } from '../util/logger'

/** 逻辑相册的显示名。 */
export const looseAlbumName = '全局相册'

/** 逻辑相册的根目录占位。 */
export const looseRootPath = looseAlbumRootPath

/**
 * 判断一条相册记录是不是散装媒体逻辑相册。
 *
 * @param type 相册类型
 * @param path 相册路径
 * @returns 是散装媒体逻辑相册时为 true
 */
export function isLooseAlbum(type: string, path: string): boolean {
    return type === 'link' && path === looseRootPath
}

/**
 * 取得散装媒体逻辑相册 ID，没有时创建。
 *
 * @param database 应用数据库
 * @returns 相册 ID
 */
export function ensureLooseAlbum(database: AppDatabase, _appDataDir?: string): number {
    const existing = findAlbumRecordByPath(database, looseAlbumPath)
    if (existing) {
        return existing.album_id
    }
    return insertAlbumRecord(database, { path: looseAlbumPath, type: 'link', name: looseAlbumName })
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
    /** 数据目录；省略时不生成散装缩略图 */
    readonly dataDir?: string
    /** 文件绝对路径 */
    readonly filePath: string
}): Promise<{ albumId: number; seq: number; created: boolean }> {
    const albumId = ensureLooseAlbum(options.database, options.dataDir)
    const linked = await linkSingleFile({
        database: options.database,
        albumId,
        root: '',
        filePath: options.filePath,
    })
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
 * 把路径规范成可比较形式。
 *
 * @param path 绝对路径
 * @returns 规范路径
 */
function normalizePath(path: string): string {
    const slashed = path.split('\\').join('/')
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed
}

/**
 * 收集已被其它关联相册收录的绝对路径。
 *
 * @param database 应用数据库
 * @param albumId 当前散装相册 ID
 * @returns 规范路径集合
 */
async function adoptedPathSet(database: AppDatabase, albumId: number): Promise<Set<string>> {
    const result = new Set<string>()
    for (const album of listAlbumRecords(database)) {
        if (
            album.album_id === albumId ||
            album.type !== 'link' ||
            album.path.startsWith('px-loose://')
        ) {
            continue
        }
        try {
            const store = openAlbumStore(database, album.album_id)
            for (const row of store.listFiles({ includeDeleted: false })) {
                result.add(normalizePath(resolve(album.path, row.storage_key)))
            }
        } catch {
            // 离线相册不参与去重。
        }
        // 每册之间让出事件循环：大库首次汇总时不再整段占住主进程。
        await new Promise<void>((resolvePromise) => {
            setImmediate(resolvePromise)
        })
    }
    return result
}

/**
 * 解除散装媒体逻辑相册里已失效或已被收录的记录。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 解除的记录数
 */
export async function unbindLooseAssets(
    database: AppDatabase,
    albumId: number,
): Promise<{ removed: number }> {
    const store = openAlbumStore(database, albumId)
    const rows = store.listFiles({ includeDeleted: false })
    const adopted = await adoptedPathSet(database, albumId)
    const readableDirs = new Map<string, boolean>()
    const orphaned: number[] = []
    for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]
        if (row === undefined) {
            continue
        }
        if (index > 0 && index % 512 === 0) {
            await new Promise<void>((resolvePromise) => {
                setImmediate(resolvePromise)
            })
        }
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
            orphaned.push(row.file_id)
        }
    }
    if (orphaned.length === 0) {
        return { removed: 0 }
    }
    store.transaction(() => {
        for (const fileId of orphaned) {
            unbindAsset(database, albumId, fileId)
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
 * @param database 应用数据库
 * @param sourcePath 已入库文件的源路径
 * @returns 解除的记录数
 */
export function unbindAdoptedLoose(database: AppDatabase, sourcePath: string): number {
    const album = findAlbumRecordByPath(database, looseAlbumPath)
    if (!album) {
        return 0
    }
    const store = openAlbumStore(database, album.album_id)
    const key = linkedStorageKey(resolve(sourcePath))
    const row = store.findFileByStorageKey(key)
    if (!row) {
        return 0
    }
    unbindAsset(database, album.album_id, row.file_id)
    return 1
}

/**
 * 给一条散装资产补齐缩略图与派生数据。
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
    readonly albumId: number
    /** 资产序号 */
    readonly seq: number
    /** 文件绝对路径 */
    readonly filePath: string
}): void {
    const path = resolve(options.filePath)
    void (async (): Promise<void> => {
        try {
            const analysis = await analyzeAssetFile({ path, kind: probeKind(path) })
            await persistAssetAnalysis({
                database: options.database,
                cacheRoot: `${options.dataDir}/cache`,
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
