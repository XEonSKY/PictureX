import { access, copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { AppDatabase } from '../database'
import { openAlbumStore } from '../album/album-store'
import { allocateSequence, formatSeq } from '../id'
import { probeImageSize } from './probe'
import { toUnixSeconds } from '../util/time'

/** 已确认存在的媒体根目录。 */
const readyMediaRoots = new Set<string>()

/**
 * 确保媒体根存在。
 *
 * @param root 媒体根绝对路径
 * @returns 无
 */
async function ensureMediaRoot(root: string): Promise<void> {
    if (readyMediaRoots.has(root)) {
        return
    }
    await mkdir(root, { recursive: true })
    readyMediaRoots.add(root)
}

/** 写入参数。 */
export interface WriteAssetOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: number
    /** 相册数据目录（`.px`）；序号状态写在这里 */
    readonly dataDir: string
    /** 媒体根绝对路径 */
    readonly mediaRoot: string
    /** 源文件绝对路径 */
    readonly sourcePath: string
    /** 原始文件名（含扩展名） */
    readonly filename: string
    /** 扩展名，不含点 */
    readonly ext: string
    /** MIME 类型 */
    readonly mime: string
    /** 媒体类型 */
    readonly kind: 'image' | 'video'
    /** 文件字节数 */
    readonly size: number
    /** 文件 SHA-256 */
    readonly sha256: string
    /** 拍摄时间 */
    readonly takenAt?: number | null
    /** 文件元数据 JSON（EXIF 等） */
    readonly metaJson?: string
    /** 已知最大序号，用于恢复时续接 */
    readonly maxAssetSeq?: number
    /** 已预分配的序号 */
    readonly seq?: number
    /** 已完成复制的临时文件 */
    readonly preparedPath?: string
    /** 已知宽高 */
    readonly width?: number
    readonly height?: number
    /** 当前时间（毫秒） */
    readonly now?: number
    /** 延后写入资产行（由调用方批量插入 pendingRow） */
    readonly deferInsert?: boolean
}

/** 待批量登记的资产行。 */
export interface PreparedAssetRow {
    /** 相册 ID */
    readonly albumId: number
    /** 资产序号 */
    readonly seq: number
    /** 8 位序号十六进制 */
    readonly seqHex: string
    /** 相对媒体根的存储键 */
    readonly storageKey: string
    /** 原始文件名 */
    readonly filename: string
    /** MIME 类型 */
    readonly mime: string
    /** 媒体类型 */
    readonly kind: 'image' | 'video'
    /** 文件字节数 */
    readonly size: number
    /** 宽度 */
    readonly width: number
    /** 高度 */
    readonly height: number
    /** SHA-256 */
    readonly sha256: string
    /** 拍摄时间（Unix 秒） */
    readonly takenAt: number | null
    /** 文件元数据 JSON（EXIF 等） */
    readonly metaJson: string
    /** 入库时间（Unix 秒） */
    readonly addedAt: number
    /** 目标绝对路径 */
    readonly targetPath: string
}

/** 写入结果。 */
export interface WrittenAsset {
    /** 序号 */
    readonly seq: number
    /** 8 位序号十六进制 */
    readonly seqHex: string
    /** 相对媒体根的存储键 */
    readonly storageKey: string
    /** 目标绝对路径 */
    readonly targetPath: string
    /** 延后登记时的资产行；立即登记时为空 */
    readonly pendingRow?: PreparedAssetRow
}

/**
 * 计算未占用的相对存储键（保留原始文件名，重名追加序号后缀）。
 *
 * @param options 相册根、数据库、相册 ID、原始文件名、序号与扩展名
 * @returns 未占用的相对存储键
 */
export async function uniqueStorageKey(options: {
    readonly root: string
    readonly database: AppDatabase
    readonly albumId: number
    readonly filename: string
    readonly seqHex: string
    readonly ext: string
}): Promise<string> {
    const fallback = `${options.seqHex}.${options.ext}`
    const name = options.filename.trim() === '' ? fallback : options.filename.trim()
    const extension = extname(name) || `.${options.ext}`
    const stem = name.slice(0, name.length - extension.length)
    const store = openAlbumStore(options.database, options.albumId)
    const used = async (candidate: string): Promise<boolean> => {
        if (store.type === 'link') {
            if (store.findFileByStorageKey(candidate) !== undefined) {
                return true
            }
        } else {
            const active = store
                .prepare(
                    `SELECT 1 AS ok FROM album_files
                     WHERE album_id = ? AND storage_key = ? AND deleted_at IS NULL LIMIT 1`,
                )
                .get(store.albumId, candidate)
            if (active !== undefined) {
                return true
            }
        }
        try {
            await access(join(options.root, candidate))
            return true
        } catch {
            return false
        }
    }
    if (!(await used(name))) {
        return name
    }
    let candidate = `${stem}_${options.seqHex}${extension}`
    let counter = 1
    while (await used(candidate)) {
        candidate = `${stem}_${options.seqHex}-${String(counter)}${extension}`
        counter += 1
    }
    return candidate
}

/**
 * 把待登记资产行写入相册库（批量导入事务内调用）。
 *
 * @param database 应用数据库
 * @param row 待登记资产行
 * @returns 无
 */
export function insertPreparedAsset(database: AppDatabase, row: PreparedAssetRow): void {
    openAlbumStore(database, row.albumId).insertFile({
        file_id: row.seq,
        storage_key: row.storageKey,
        mime: row.mime,
        kind: row.kind,
        size: row.size,
        added_at: row.addedAt,
        width: row.width,
        height: row.height,
        sha256: row.sha256,
        taken_at: row.takenAt,
        meta_json: row.metaJson,
    })
}

/**
 * 把源文件写入相册媒体位置并登记资产。
 *
 * @param options 写入参数
 * @returns 写入结果
 * @throws {Error} 复制或登记失败时抛出
 */
export async function writeAsset(options: WriteAssetOptions): Promise<WrittenAsset> {
    const seq =
        options.seq ??
        (
            await allocateSequence(options.dataDir, 1, {
                maxAssetSeq: options.maxAssetSeq,
                now: options.now,
            })
        ).start
    const seqHex = formatSeq(seq)
    const storageKey = await uniqueStorageKey({
        root: options.mediaRoot,
        database: options.database,
        albumId: options.albumId,
        filename: options.filename,
        seqHex,
        ext: options.ext,
    })
    const targetPath = join(options.mediaRoot, storageKey)
    await ensureMediaRoot(options.mediaRoot)

    const temporary = `${targetPath}.tmp`
    try {
        if (options.preparedPath) {
            try {
                await rename(options.preparedPath, targetPath)
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
                    throw error
                }
                await copyFile(options.preparedPath, temporary)
                await rename(temporary, targetPath)
                await rm(options.preparedPath, { force: true })
            }
        } else {
            await copyFile(options.sourcePath, temporary)
            await rename(temporary, targetPath)
        }
    } catch (error) {
        await rm(temporary, { force: true })
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            readyMediaRoots.delete(options.mediaRoot)
        }
        throw error
    }

    const size = options.size
    let width = options.width ?? 0
    let height = options.height ?? 0
    try {
        if (options.kind === 'image' && (width <= 0 || height <= 0)) {
            const basic = await probeImageSize(targetPath)
            width = basic?.width ?? 0
            height = basic?.height ?? 0
        }
    } catch (error) {
        await rm(targetPath, { force: true }).catch(() => undefined)
        throw error
    }
    const now = options.now ?? Date.now()
    const pendingRow: PreparedAssetRow = {
        albumId: options.albumId,
        seq,
        seqHex,
        storageKey,
        filename: options.filename,
        mime: options.mime,
        kind: options.kind,
        size,
        width: Math.max(1, width),
        height: Math.max(1, height),
        sha256: options.sha256,
        takenAt: options.takenAt == null ? null : toUnixSeconds(options.takenAt),
        metaJson: options.metaJson ?? '{}',
        addedAt: toUnixSeconds(now),
        targetPath,
    }
    if (options.deferInsert !== true) {
        try {
            insertPreparedAsset(options.database, pendingRow)
        } catch (error) {
            await rm(targetPath, { force: true })
            throw error
        }
    }
    return { seq, seqHex, storageKey, targetPath, pendingRow }
}
