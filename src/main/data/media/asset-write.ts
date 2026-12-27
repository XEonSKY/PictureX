import { createHash, randomBytes } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { removeVideoTranscode } from './video/cache'
import { AppError } from '../../../renderer/contracts'
import { coreLogger } from '../util/logger'
import type { AppDatabase } from '../database'
import { openAlbumStore, type AlbumFileRow } from '../album/album-store'
import { getAlbumRecord } from '../album/registry'
import { resolveAlbumAssetPath } from '../util'
import { clearThumbsForAsset } from './thumbs/cache'
import { withAlbumWriteLock } from '../locks'
import { allocateSequenceLocked, formatSeq } from '../id'
import { hashFile } from '../import/hash'
import { loadSharp, type SharpMetadata } from './image'
import { uniqueStorageKey, writeAsset } from '../import/writer'
import { attachTag } from '../tags'
import { analyzeAssetFile } from './analyze'
import { persistAssetAnalysis } from './analyze-task'
import {
    hardwareVideoArgSets,
    transcodeAudioArgs,
    transcodeCachePath,
    transcodeContainerArgs,
    transcodeFingerprint,
    transcodeVideoArgs,
} from './video'

/**
 * 图片回写与跨相册复制的引擎实现。
 *
 * 两条写盘路径共用同一套约定：文件先写临时文件再原子改名、数据库更新走事务、
 * 缩略图与扩展信息交给分析后处理链路重建，保证与导入写入的行为一致。
 */

/** 覆盖保存时解码后的图片上限：128MB，容纳 8K 级别 PNG 的无损输出。 */
const rewriteLimitBytes = 128 * 1024 * 1024

/** 允许的 data URL 前缀与 base64 正文；正文必须是标准 base64 字符。 */
const dataUrlPattern = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/

/** 输出格式定义。 */
interface OutputFormat {
    /** 落盘扩展名，不含点 */
    readonly ext: string
    /** MIME 类型 */
    readonly mime: string
}

/** 扩展名到输出格式的映射；未列出的扩展名一律按 PNG 处理。 */
const outputFormats: Readonly<Record<string, OutputFormat>> = {
    png: { ext: 'png', mime: 'image/png' },
    jpg: { ext: 'jpg', mime: 'image/jpeg' },
    jpeg: { ext: 'jpeg', mime: 'image/jpeg' },
    webp: { ext: 'webp', mime: 'image/webp' },
    gif: { ext: 'gif', mime: 'image/gif' },
}

/** 可写入的相册包目录。 */
interface WritableAlbum {
    /** 相册 ID */
    readonly id: number
    /** 相册数据目录 */
    readonly dataDir: string
    /** 媒体根绝对路径 */
    readonly mediaRoot: string
}

/** 资产在磁盘上的关键列。 */
interface AssetFileRow {
    readonly seq: number
    readonly storage_key: string
    readonly filename: string
    readonly ext: string
    readonly mime: string
    readonly kind: string
    readonly size: number
    readonly sha256: string | null
    readonly width: number
    readonly height: number
    readonly duration_ms: number | null
    readonly taken_at: number | null
    readonly meta_json: string
}

/** 覆盖保存结果。 */
export interface RewrittenAsset {
    /** 8 位序号十六进制 */
    readonly seqHex: string
    /** 新的存储键 */
    readonly storageKey: string
    /** 新的显示文件名 */
    readonly filename: string
    /** 新的扩展名 */
    readonly ext: string
    /** 新的 MIME */
    readonly mime: string
    /** 新的宽 */
    readonly width: number
    /** 新的高 */
    readonly height: number
    /** 新文件字节数 */
    readonly size: number
    /** 新文件 SHA-256 */
    readonly sha256: string
}

/** 覆盖保存参数。 */
export interface RewriteAssetOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录，缓存位于其下的 `cache` */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: number
    /** 资产序号 */
    readonly seq: number
    /** 编辑后的图片 data URL */
    readonly dataUrl: string
    /** 可选的解码后体积上限，默认 rewriteLimitBytes；测试用它收紧上限 */
    readonly limitBytes?: number
}

/** 另存到其它相册参数。 */
export interface CopyAssetToAlbumOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录，缓存位于其下的 `cache` */
    readonly dataDir: string
    /** 源相册 ID */
    readonly albumId: number
    /** 源资产序号 */
    readonly seq: number
    /** 目标相册 ID */
    readonly targetAlbumId: number
    /** 当前设备 ID，写入新资产的来源设备 */
    readonly deviceId: string
    /** 可选的编辑结果 data URL；给值时登记编辑后的图片而不是原文件 */
    readonly dataUrl?: string
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 另存到其它相册结果。 */
export interface CopiedAsset {
    /** 目标相册中的新序号 */
    readonly seq: number
    /** 新资产的存储键 */
    readonly storageKey: string
    /** 是否已同步生成缩略图；视频留待分析任务补齐 */
    readonly analyzed: boolean
}

/**
 * 把字节数换算成报错文案里的 MB 数。
 *
 * @param bytes 字节数
 * @returns 至少为 1 的整数 MB
 */
function megabytesOf(bytes: number): string {
    return String(Math.max(1, Math.round(bytes / (1024 * 1024))))
}

/**
 * 解码并校验图片 data URL。
 *
 * 只接受 `data:image/(png|jpeg|webp|gif);base64,` 前缀；先用 base64 长度估算解码后
 * 大小，避免为超大图片分配内存，解码后再按真实字节数复核上限。
 * 同时回传声明格式：落盘格式跟随实际字节，GIF 才能原样保留动图。
 *
 * @param dataUrl 图片 data URL
 * @param limitBytes 解码后字节上限，默认 rewriteLimitBytes
 * @returns 图片字节与声明格式
 * @throws {AppError} 前缀或 base64 非法、解码后为空或超过上限时抛出 BAD_REQUEST
 */
function decodeImageDataUrl(
    dataUrl: string,
    limitBytes: number = rewriteLimitBytes,
): { data: Buffer; ext: string } {
    const match = dataUrlPattern.exec(dataUrl)
    if (!match) {
        throw new AppError('BAD_REQUEST', '图片必须是 data:image/(png|jpeg|webp|gif);base64 形式')
    }
    const payload = match[2] as string
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
    const estimated = Math.floor((payload.length * 3) / 4) - padding
    if (estimated > limitBytes) {
        throw new AppError('BAD_REQUEST', `编辑后的图片不能超过 ${megabytesOf(limitBytes)}MB`)
    }
    const data = Buffer.from(payload, 'base64')
    if (data.length === 0) {
        throw new AppError('BAD_REQUEST', '编辑后的图片内容为空')
    }
    if (data.length > limitBytes) {
        throw new AppError('BAD_REQUEST', `编辑后的图片不能超过 ${megabytesOf(limitBytes)}MB`)
    }
    return { data, ext: match[1] as string }
}

/**
 * 按原资产扩展名选择落盘格式，未识别的扩展名统一用 PNG。
 *
 * @param ext 原资产扩展名，不含点
 * @returns 输出格式
 */
function resolveOutputFormat(ext: string): OutputFormat {
    return outputFormats[ext.toLowerCase()] ?? (outputFormats['png'] as OutputFormat)
}

/**
 * 按目标格式重编码图片字节。
 *
 * 不重采样像素，只换容器；JPEG 无 alpha 通道，先把透明区域压到白底，
 * 避免透明图转 JPEG 后出现黑边。
 *
 * @param data 原始图片字节
 * @param ext 目标扩展名
 * @returns 编码后的字节
 * @throws {AppError} 重编码失败时抛出 INTERNAL
 */
async function encodeImage(data: Buffer, ext: string): Promise<Buffer> {
    // GIF 可能带多帧，sharp 只会保留首帧，因此原样透传字节。
    if (ext === 'gif') {
        return data
    }
    try {
        const sharp = await loadSharp()
        const pipeline = sharp(data, { failOn: 'error' })
        if (ext === 'jpg' || ext === 'jpeg') {
            return await pipeline
                .flatten({ background: '#ffffff' })
                .jpeg({ quality: 92 })
                .toBuffer()
        }
        if (ext === 'webp') {
            return await pipeline.webp({ quality: 92 }).toBuffer()
        }
        return await pipeline.png().toBuffer()
    } catch {
        throw new AppError('INTERNAL', '编辑后的图片重编码失败')
    }
}

/**
 * 读取可写入的相册包目录。
 *
 * 关联相册（linked）是只读引用：其源目录只允许存在用户自己的媒体文件，
 * 引擎不得写入或改名，因此这里直接按冲突拒绝。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 相册根与媒体根
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND；关联相册抛出 CONFLICT
 */
function resolveWritableAlbum(database: AppDatabase, albumId: number): WritableAlbum {
    const row = getAlbumRecord(database, albumId)
    if (!row) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    if (row.type === 'link') {
        throw new AppError('CONFLICT', '关联相册是只读引用，不支持向源目录写入文件')
    }
    return {
        id: row.album_id,
        dataDir: join(row.path, '.px'),
        mediaRoot: resolve(row.path),
    }
}

/**
 * 解析相册的媒体根目录，关联相册的媒体根就是源目录本身。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 相册根与媒体根
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
function resolveReadableAlbum(database: AppDatabase, albumId: number): WritableAlbum {
    const row = getAlbumRecord(database, albumId)
    if (!row) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    return {
        id: row.album_id,
        dataDir: row.type === 'normal' ? join(row.path, '.px') : '',
        mediaRoot: row.path.startsWith('px-loose://') ? '' : resolve(row.path),
    }
}

/**
 * 把媒体根与存储键拼成绝对路径，并确保没有越出媒体根。
 *
 * @param mediaRoot 媒体根绝对路径
 * @param storageKey 相对存储键
 * @returns 绝对路径
 * @throws {AppError} 存储键越界时抛出 INTERNAL
 */
function resolveMediaPath(mediaRoot: string, storageKey: string): string {
    const root = resolve(mediaRoot)
    const target = resolve(root, storageKey)
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
        throw new AppError('INTERNAL', '资产存储键越界')
    }
    return target
}

/**
 * 读取资产的磁盘相关列。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 资产行；不存在或已删除时为 undefined
 */
function readAssetFileRow(
    database: AppDatabase,
    albumId: number,
    seq: number,
): AssetFileRow | undefined {
    const row: AlbumFileRow | undefined = openAlbumStore(database, albumId).getFile(seq, false)
    if (!row) {
        return undefined
    }
    const dot = row.filename.lastIndexOf('.')
    return {
        seq: row.file_id,
        storage_key: row.storage_key,
        filename: row.filename,
        ext: dot >= 0 ? row.filename.slice(dot + 1) : '',
        mime: row.mime,
        kind: row.kind,
        size: row.size,
        sha256: row.sha256,
        width: row.width,
        height: row.height,
        duration_ms: row.duration_ms,
        taken_at: row.taken_at,
        meta_json: row.meta_json,
    }
}

/**
 * 删除某个资产已落地的视频转码缓存。
 *
 * 缓存键是「源内容哈希 + 转码参数指纹」，覆盖原图后旧哈希不再命中，
 * 这里顺手清掉两种音轨分支的旧文件，避免缓存目录里留下永远用不到的大文件。
 *
 * @param cacheRoot 引擎缓存根目录
 * @param sha256 覆盖前的源内容哈希
 * @returns 无
 */
async function purgeTranscodeCache(cacheRoot: string, sha256: string | null): Promise<void> {
    if (!sha256) {
        return
    }
    // 覆盖后旧内容哈希不再命中任何缓存：软件与硬件编码器的指纹都要清，
    // 否则换过显卡的机器上会残留再也用不到的转码文件。
    const videoArgSets = [transcodeVideoArgs, ...hardwareVideoArgSets]
    const fingerprints = videoArgSets.flatMap((videoArgs) => [
        transcodeFingerprint([...videoArgs, ...transcodeAudioArgs, ...transcodeContainerArgs]),
        transcodeFingerprint([...videoArgs, '-an', ...transcodeContainerArgs]),
    ])
    for (const fingerprint of fingerprints) {
        await unlink(transcodeCachePath(cacheRoot, sha256, fingerprint)).catch(() => undefined)
        removeVideoTranscode(dirname(cacheRoot), sha256, fingerprint)
    }
}

/**
 * 用编辑后的图片覆盖资产原图。
 *
 * 流程：校验并解码 data URL → sharp 校验图片并取尺寸 → 按原扩展名重编码 →
 * 临时文件 + 原子改名 → 事务内更新 `storage_key`/`size`/`sha256`/尺寸/文件名 →
 * 失效缩略图 → 走分析后处理重建缩略图。`takenAt` 与 EXIF 不重算。
 *
 * @param options 覆盖保存参数
 * @returns 覆盖后的文件信息
 * @throws {AppError} 资产不存在抛出 NOT_FOUND；关联相册、非图片、data URL 非法或超出上限抛出 BAD_REQUEST / CONFLICT
 */
export async function rewriteAsset(options: RewriteAssetOptions): Promise<RewrittenAsset> {
    // 覆盖保存会同时改写媒体文件与索引库，必须与导入、回收站等写入者在相册写锁内串行。
    const album = resolveWritableAlbum(options.database, options.albumId)
    return withAlbumWriteLock(album.dataDir, () => rewriteAssetUnlocked(options))
}

/**
 * 在已持有相册写锁的前提下执行覆盖保存。
 *
 * @param options 覆盖保存参数
 * @returns 覆盖后的文件信息
 */
async function rewriteAssetUnlocked(options: RewriteAssetOptions): Promise<RewrittenAsset> {
    const database = options.database
    const row = readAssetFileRow(database, options.albumId, options.seq)
    if (!row) {
        throw new AppError('NOT_FOUND', '资产不存在或已移入回收站')
    }
    if (row.kind !== 'image') {
        throw new AppError('BAD_REQUEST', '只有图片资产可以覆盖保存')
    }
    const album = resolveWritableAlbum(database, options.albumId)
    const decoded = decodeImageDataUrl(options.dataUrl, options.limitBytes ?? rewriteLimitBytes)
    const data = decoded.data

    let width: number
    let height: number
    try {
        const sharp = await loadSharp()
        const metadata = await sharp(data, { failOn: 'error' }).metadata()
        width = metadata.width ?? 0
        height = metadata.height ?? 0
    } catch {
        throw new AppError('BAD_REQUEST', '编辑后的图片无法解码')
    }
    if (width <= 0 || height <= 0) {
        throw new AppError('BAD_REQUEST', '编辑后的图片缺少有效尺寸')
    }

    const format = resolveOutputFormat(decoded.ext)
    const encoded = await encodeImage(data, format.ext)
    const sha256 = createHash('sha256').update(encoded).digest('hex')

    const seqHex = formatSeq(row.seq)
    const nextFilename =
        format.ext === row.ext.toLowerCase()
            ? row.filename
            : replaceExtension(row.filename, format.ext)
    const storageKey =
        format.ext === row.ext.toLowerCase()
            ? row.storage_key
            : await uniqueStorageKey({
                  root: album.mediaRoot,
                  database,
                  albumId: options.albumId,
                  filename: nextFilename,
                  seqHex,
                  ext: format.ext,
              })
    const targetPath = resolveMediaPath(album.mediaRoot, storageKey)
    const oldPath = resolveMediaPath(album.mediaRoot, row.storage_key)
    const filename = basename(storageKey)

    await mkdir(dirname(targetPath), { recursive: true })
    const temporary = `${targetPath}.tmp-${randomBytes(4).toString('hex')}`
    // 覆盖保存直接替换同名文件；扩展名变化时旧文件在下面统一清理。
    // 先对临时文件完成分析，失败时原图与数据库都保持原样。
    let analysis: Awaited<ReturnType<typeof analyzeAssetFile>>
    try {
        await writeFile(temporary, encoded)
        analysis = await analyzeAssetFile({ path: temporary, kind: 'image', width, height })
    } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        if (error instanceof AppError) {
            throw error
        }
        throw new AppError('INTERNAL', '写入编辑后的图片失败')
    }
    try {
        await rename(temporary, targetPath)
    } catch {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw new AppError('INTERNAL', '写入编辑后的图片失败')
    }

    const store = openAlbumStore(database, options.albumId)
    try {
        store.transaction(() => {
            store.updateFile(row.seq, {
                storage_key: storageKey,
                mime: format.mime,
                size: encoded.length,
            })
            store.updateFileExt(row.seq, { sha256, width, height })
        })
    } catch (error) {
        if (storageKey !== row.storage_key) {
            await rm(targetPath, { force: true }).catch(() => undefined)
        }
        throw error
    }
    clearThumbsForAsset(join(options.dataDir, 'cache'), options.albumId, row.seq)

    const cacheRoot = join(options.dataDir, 'cache')
    await purgeTranscodeCache(cacheRoot, row.sha256)
    if (oldPath !== targetPath && existsSync(oldPath)) {
        // 扩展名变了才会走到这里：新文件已经落盘，旧文件只是孤儿；清理失败告警但不覆盖新结果。
        try {
            await unlink(oldPath)
        } catch (error) {
            coreLogger.warn('Failed to remove replaced asset file', {
                albumId: options.albumId,
                seq: row.seq,
                path: oldPath,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }
    await persistAssetAnalysis({
        database,
        cacheRoot,
        albumId: options.albumId,
        seq: row.seq,
        path: targetPath,
        result: analysis,
    })
    return {
        seqHex,
        storageKey,
        filename,
        ext: format.ext,
        mime: format.mime,
        width,
        height,
        size: encoded.length,
        sha256,
    }
}

/**
 * 替换文件名的扩展名。
 *
 * @param filename 原文件名
 * @param ext 新扩展名，不含点
 * @returns 新文件名
 */
function replaceExtension(filename: string, ext: string): string {
    const current = extname(filename)
    const base = current.length > 0 ? filename.slice(0, -current.length) : filename
    return `${base}.${ext}`
}

/**
 * 把资产复制到另一个相册并登记为新资产。
 *
 * 原文件按字节复制（不重新编码），沿用导入的序号分配与登记流程；标签关联与
 * Pixiv 作品关联一并复制。目标为关联相册时按只读引用策略拒绝写入。
 *
 * @param options 另存参数
 * @returns 新资产在目标相册中的序号与是否已生成缩略图
 * @throws {AppError} 源资产或目标相册不存在抛出 NOT_FOUND；同相册、源文件缺失或 data 非法抛出 BAD_REQUEST；目标为关联相册抛出 CONFLICT
 */
export async function copyAssetToAlbum(options: CopyAssetToAlbumOptions): Promise<CopiedAsset> {
    // 目标相册的序号分配与登记必须与导入、回收站等写入者在同一把相册写锁内串行。
    const target = resolveWritableAlbum(options.database, options.targetAlbumId)
    return withAlbumWriteLock(target.dataDir, () => copyAssetToAlbumUnlocked(options))
}

/**
 * 在已持有目标相册写锁的前提下执行另存。
 *
 * @param options 另存参数
 * @returns 新资产在目标相册中的序号与是否已生成缩略图
 */
async function copyAssetToAlbumUnlocked(options: CopyAssetToAlbumOptions): Promise<CopiedAsset> {
    const database = options.database
    if (options.targetAlbumId === options.albumId) {
        throw new AppError('BAD_REQUEST', '目标相册不能与源相册相同')
    }
    const row = readAssetFileRow(database, options.albumId, options.seq)
    if (!row) {
        throw new AppError('NOT_FOUND', '资产不存在或已移入回收站')
    }
    const source = resolveReadableAlbum(database, options.albumId)
    const sourceRecord = getAlbumRecord(database, options.albumId)
    const sourceLoose = sourceRecord?.type === 'link' && sourceRecord.path.startsWith('px-loose://')
    const sourcePath = resolveAlbumAssetPath(source.mediaRoot, row.storage_key, sourceLoose)
    if (!existsSync(sourcePath)) {
        throw new AppError('BAD_REQUEST', '源文件已不在磁盘上，无法复制')
    }
    const target = resolveWritableAlbum(database, options.targetAlbumId)

    const targetStore = openAlbumStore(database, options.targetAlbumId)
    const maxSeq = targetStore.nextFileId() - 1
    // 已在相册写锁内：直接走无锁版分配，否则会重入同一把文件锁导致超时。
    const seq = allocateSequenceLocked(target.dataDir, 1, {
        maxAssetSeq: maxSeq,
        ...(options.now === undefined ? {} : { now: options.now }),
    }).start

    // 带编辑结果时先按新内容落一份临时文件，再走同一套登记流程，避免两根写盘分支分叉。
    let writePath = sourcePath
    let writeExt = row.ext
    let writeMime = row.mime
    let writeFilename = row.filename
    let writeSize = statSync(sourcePath).size
    let writeSha256 = row.sha256 ?? (await hashFile(sourcePath))
    let writeWidth = Math.max(1, row.width)
    let writeHeight = Math.max(1, row.height)
    let temporaryExport: string | null = null
    if (options.dataUrl !== undefined) {
        if (row.kind !== 'image') {
            throw new AppError('BAD_REQUEST', '只有图片资产可以带编辑结果另存')
        }
        const decoded = decodeImageDataUrl(options.dataUrl)
        const format = resolveOutputFormat(decoded.ext)
        const encoded = await encodeImage(decoded.data, format.ext)
        let metadata: SharpMetadata
        try {
            const sharp = await loadSharp()
            metadata = await sharp(encoded, { failOn: 'error' }).metadata()
        } catch {
            throw new AppError('BAD_REQUEST', '编辑后的图片无法解码')
        }
        const encodedWidth = metadata.width ?? 0
        const encodedHeight = metadata.height ?? 0
        if (encodedWidth <= 0 || encodedHeight <= 0) {
            throw new AppError('BAD_REQUEST', '编辑后的图片缺少有效尺寸')
        }
        const exportDir = join(options.dataDir, 'cache', 'edit-export')
        await mkdir(exportDir, { recursive: true })
        temporaryExport = join(exportDir, `${randomBytes(8).toString('hex')}.${format.ext}`)
        await writeFile(temporaryExport, encoded)
        writePath = temporaryExport
        writeExt = format.ext
        writeMime = format.mime
        writeFilename = replaceExtension(row.filename, format.ext)
        writeSize = encoded.length
        writeSha256 = createHash('sha256').update(encoded).digest('hex')
        writeWidth = encodedWidth
        writeHeight = encodedHeight
    }

    try {
        const written = await writeAsset({
            database,
            albumId: options.targetAlbumId,
            dataDir: target.dataDir,
            seq,
            mediaRoot: target.mediaRoot,
            sourcePath: writePath,
            filename: writeFilename,
            ext: writeExt,
            mime: writeMime,
            kind: row.kind === 'video' ? 'video' : 'image',
            size: writeSize,
            sha256: writeSha256,
            takenAt: row.taken_at,
            maxAssetSeq: maxSeq,
            ...(options.now === undefined ? {} : { now: options.now }),
        })

        try {
            // 复制详情面板需要的元数据；宽高对视频是占位值时用源行修正。
            targetStore.updateFileExt(written.seq, {
                meta_json: row.meta_json,
                duration_ms: row.duration_ms,
                width: writeWidth,
                height: writeHeight,
            })

            const sourceStore = openAlbumStore(database, options.albumId)
            for (const tagId of sourceStore.listFileTagIds(options.seq)) {
                const sourceTag = sourceStore.getTag(tagId)
                if (!sourceTag) {
                    continue
                }
                const existing = targetStore.findTagByNameKey(sourceTag.name_key)
                const attachedId =
                    existing?.tag_id ??
                    targetStore.insertTag({
                        name: sourceTag.name,
                        name_key: sourceTag.name_key,
                        display_name: sourceTag.display_name,
                        display_names: sourceTag.display_names,
                        color: sourceTag.color,
                        created_at: sourceTag.created_at,
                        updated_at: sourceTag.updated_at,
                    })
                attachTag(
                    database,
                    options.targetAlbumId,
                    written.seq,
                    `${String(options.targetAlbumId)}:${String(attachedId)}`,
                )
            }

            // 扩展能力（如 Pixiv 关联）通过事件自行维护自有表，核心不感知具体模块。

            // 图片顺手生成缩略图，视频留待相册的分析任务补齐（抽帧代价过高）。
            let analyzed = false
            if (row.kind === 'image') {
                const cacheRoot = join(options.dataDir, 'cache')
                const result = await analyzeAssetFile({
                    path: written.targetPath,
                    kind: 'image',
                    width: writeWidth,
                    height: writeHeight,
                })
                await persistAssetAnalysis({
                    database,
                    cacheRoot,
                    albumId: options.targetAlbumId,
                    seq: written.seq,
                    path: written.targetPath,
                    result,
                })
                analyzed = true
            }

            return { seq: written.seq, storageKey: written.storageKey, analyzed }
        } catch (error) {
            // 分析或后续登记失败：撤销刚登记的资产与落盘文件，避免半成品行残留。
            await rollbackRegisteredAsset(
                database,
                options.targetAlbumId,
                written.seq,
                written.targetPath,
            )
            throw error
        }
    } finally {
        // 中途任一步失败都要清掉编辑导出的临时文件，否则缓存目录会持续膨胀。
        if (temporaryExport !== null) {
            await rm(temporaryExport, { force: true }).catch(() => undefined)
        }
    }
}

/**
 * 撤销刚登记但后续处理失败的资产行与落盘文件。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param targetPath 已落盘的媒体文件路径
 * @returns 无
 */
async function rollbackRegisteredAsset(
    database: AppDatabase,
    albumId: number,
    seq: number,
    targetPath: string,
): Promise<void> {
    try {
        openAlbumStore(database, albumId).deleteFile(seq)
    } catch (error) {
        coreLogger.warn('Failed to roll back asset registration', {
            albumId,
            seq,
            error: error instanceof Error ? error.message : String(error),
        })
    }
    await rm(targetPath, { force: true }).catch(() => undefined)
}
