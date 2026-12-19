import { access, copyFile, mkdir, rename, rm } from 'node:fs/promises'

/** 已确认存在的媒体根目录：同一进程内每个相册只 mkdir 一次，批次导入少掉上万次系统调用。 */
const readyMediaRoots = new Set<string>()

/** 已确认存在的媒体分片目录：每 256 个资产一个分片，缓存后避免每张图一次 mkdir。 */
const readyMediaDirs = new Set<string>()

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

/**
 * 确保媒体分片目录存在。
 *
 * @param directory 分片目录绝对路径
 * @returns 无
 */
async function ensureMediaDir(directory: string): Promise<void> {
    if (readyMediaDirs.has(directory)) {
        return
    }
    await mkdir(directory, { recursive: true })
    readyMediaDirs.add(directory)
}
import { dirname, extname, join } from 'node:path'
import type { AppDatabase } from '../database'
import { allocateSequence, createAssetId, formatSeq } from '../id'
import { syncAlbumAsset } from '../album/album-db'
import { MEDIA_SHARD_DIR, mediaShardOf } from '../media/sharding'
import { probeImageSize } from './probe'

/** 写入参数。 */
export interface WriteAssetOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
    /** 相册数据目录；序号文件写在这里，不落媒体根 */
    readonly dataDir: string
    /** 媒体根绝对路径 */
    readonly mediaRoot: string
    /** 源文件绝对路径 */
    readonly sourcePath: string
    /** 原始文件名（含扩展名），入库后用于展示与 Pixiv 识别；不含路径 */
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
    /** 创建来源设备 ID */
    readonly originDevice: string
    /** 拍摄时间 */
    readonly takenAt?: number | null
    /** 已知最大序号，用于恢复时续接 */
    readonly maxAssetSeq?: number
    /** 已预分配的序号；给值时不再单独申请序号 */
    readonly seq?: number
    /** 已完成复制的临时文件；给值时直接改名而不是再次复制 */
    readonly preparedPath?: string
    /** 已知宽高；给值时跳过解码探测 */
    readonly width?: number
    readonly height?: number
    /** 当前时间，便于测试 */
    readonly now?: number
    /**
     * 延后同步相册索引库。
     *
     * 批量导入时由调用方在整批写完后统一调用 `syncAlbumAssets`，
     * 把每张一次索引库事务降为每批一次。
     */
    readonly deferSync?: boolean
    /**
     * 延后写入应用数据库资产行。
     *
     * 批量导入时调用方收集 `pendingRow`，在一批文件复制完成后用一个事务统一登记，
     * 把每张一次自动提交降为每批一次。
     */
    readonly deferInsert?: boolean
}

/** 待批量登记的应用数据库资产行。 */
export interface PreparedAssetRow {
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 8 位序号十六进制 */
    readonly seqHex: string
    /** 来源设备 ID */
    readonly originDevice: string
    /** 全局资产 ID */
    readonly globalId: string
    /** 相对媒体根的存储键 */
    readonly storageKey: string
    /** 原始文件名 */
    readonly filename: string
    /** 扩展名 */
    readonly ext: string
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
    /** 拍摄时间 */
    readonly takenAt: number | null
    /** 入库时间 */
    readonly addedAt: number
    /** 目标绝对路径；批量登记失败时用于回滚文件 */
    readonly targetPath: string
}

/** 写入结果。 */
export interface WrittenAsset {
    /** 序号 */
    readonly seq: number
    /** 8 位序号十六进制 */
    readonly seqHex: string
    /** 全局资产 ID */
    readonly globalId: string
    /** 相对媒体根的存储键 */
    readonly storageKey: string
    /** 目标绝对路径 */
    readonly targetPath: string
    /** 延后登记时的资产行；立即登记时为空 */
    readonly pendingRow?: PreparedAssetRow
}

/**
 * 计算资产在相册文件夹里的存储键。
 *
 * 优先保留原始文件名；同名文件已存在时在扩展名前追加相册内序号（8 位十六进制），
 * 形成 `原名_序号.扩展名`，避免覆盖用户已有文件。
 *
 * @param options 相册根、数据库、相册 ID、原始文件名、序号与扩展名
 * @returns 未占用的相对存储键
 */
async function uniqueStorageKey(options: {
    readonly root: string
    readonly database: AppDatabase
    readonly albumId: string
    readonly filename: string
    readonly seqHex: string
    readonly ext: string
}): Promise<string> {
    // 媒体分片：\`media/<序号末两位十六进制>/<文件名>\`，单目录文件数从整册降到约 1/256。
    const shardPrefix = `${MEDIA_SHARD_DIR}/${mediaShardOf(options.seqHex)}/`
    const fallback = `${shardPrefix}${options.seqHex}.${options.ext}`
    const name =
        options.filename.trim() === '' ? fallback : `${shardPrefix}${options.filename.trim()}`
    const extension = extname(name) || `.${options.ext}`
    const stem = name.slice(0, name.length - extension.length)
    const taken = options.database.prepare(
        'SELECT 1 AS hit FROM assets WHERE album_id = ? AND storage_key = ?',
    )
    // 磁盘存在性用异步 access：导入在持锁循环内，同步 stat 会阻塞整个引擎事件循环。
    const used = async (candidate: string): Promise<boolean> => {
        if (taken.get(options.albumId, candidate) !== undefined) {
            return true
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
 * 把源文件写入相册媒体的新格式位置，并登记资产。
 *
 * 文件先复制到临时文件，再原子重命名。磁盘上保留原始文件名，同名时追加序号后缀，
 * 入库的 `filename` 与实际文件名一致，供列表展示与 Pixiv 识别。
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
    await ensureMediaDir(dirname(targetPath))

    const temporary = `${targetPath}.tmp`
    try {
        if (options.preparedPath) {
            // 并发阶段已经在相册数据目录写入临时副本；与媒体根同卷时直接原子改名。
            try {
                await rename(options.preparedPath, targetPath)
            } catch (error) {
                // 关联相册数据根与外部媒体根可能跨卷，rename 会抛 EXDEV：退回复制并清理临时副本。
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
        // 媒体根被外部删除（用户清理相册目录）时，下次写入重新 mkdir 而不是一直失败。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            readyMediaRoots.delete(options.mediaRoot)
        }
        throw error
    }

    const size = options.size
    let width = options.width ?? 0
    let height = options.height ?? 0
    if (options.kind === 'image' && (width <= 0 || height <= 0)) {
        const basic = await probeImageSize(targetPath)
        width = basic?.width ?? 0
        height = basic?.height ?? 0
    }
    const now = options.now ?? Date.now()
    const globalId = createAssetId(options.originDevice, options.albumId, seq)
    const pendingRow: PreparedAssetRow = {
        albumId: options.albumId,
        seq,
        seqHex,
        originDevice: options.originDevice,
        globalId,
        storageKey,
        filename: options.filename,
        ext: options.ext,
        mime: options.mime,
        kind: options.kind,
        size,
        width: Math.max(1, width),
        height: Math.max(1, height),
        sha256: options.sha256,
        takenAt: options.takenAt ?? null,
        addedAt: now,
        targetPath,
    }
    if (options.deferInsert !== true) {
        try {
            options.database
                .prepare(
                    `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                    filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    pendingRow.albumId,
                    pendingRow.seq,
                    pendingRow.seqHex,
                    pendingRow.originDevice,
                    pendingRow.globalId,
                    pendingRow.storageKey,
                    pendingRow.filename,
                    pendingRow.ext,
                    pendingRow.mime,
                    pendingRow.kind,
                    pendingRow.size,
                    pendingRow.width,
                    pendingRow.height,
                    pendingRow.sha256,
                    pendingRow.takenAt,
                    pendingRow.addedAt,
                )
        } catch (error) {
            // 登记失败时回滚已落盘的文件，避免数据目录里留下没有记录的死文件。
            await rm(targetPath, { force: true })
            throw error
        }
    }
    if (options.deferSync !== true) {
        syncAlbumAsset(options.database, options.albumId, seq)
    }

    return { seq, seqHex, globalId, storageKey, targetPath, pendingRow }
}
