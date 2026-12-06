import { createHash, randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { AppError } from '@picturex/contracts'
import type { PixivRestoreTarget } from '@picturex/contracts'
import sharp from 'sharp'
import type { AppDatabase } from '@picturex/core/db'
import { formatSeq } from '@picturex/core/id'
import { analyzeAssetFile } from '@picturex/core/media/analyze'
import { persistAssetAnalysis, resolveAlbumThumbRoot } from '@picturex/core/media/analyze-task'
import { renderThumbnail } from '@picturex/core/media/image'
import { flushAlbumThumbIndex } from '@picturex/core/media/thumbs/album-pack'
import { putThumb, type ThumbSize } from '@picturex/core/media/thumbs/cache'
import { ensureThumbPackIndex } from '@picturex/core/media/thumbs/integrity'
import { pixivImageCacheKey } from './image-cache'
import {
    PIXIV_LOCAL_FILE_MISSING,
    clearPixivLocalFileMark,
    resolveAlbumMediaRoot,
} from './local-cache'
import { fetchPageBytes } from './pages'

/** 回填后重建的缩略图尺寸档位。 */
const RESTORE_THUMB_SIZE: ThumbSize = 256

/** 回填缩略图的 JPEG 质量，与缩略图预热默认值一致。 */
const RESTORE_THUMB_QUALITY = 80

/** 每处理多少页让出一次事件循环，避免长任务饿死其它 IPC 请求。 */
const RESTORE_YIELD_INTERVAL = 8

/**
 * 本地图缺失补全结果。
 *
 * 只统计被标记为 `file-missing` 的资产：`linked` 是成功回填的页数，`downloaded` 是
 * 其中真正回源下载的页数（缩略图命中或文件已在盘上的页不计），`failed` 按页计失败，
 * `fileMissing` 是收尾时仍挂着缺失标记的作品数。
 */
export interface PixivRestoreResult {
    /** 成功回填的页数（含缩略图命中） */
    readonly linked: number
    /** 实际下载并落盘的页数 */
    readonly downloaded: number
    /** 下载、落盘或登记失败的页数 */
    readonly failed: number
    /** 本轮处理过的作品数（去重） */
    readonly works: number
    /** 结束时仍标记为本地文件缺失的作品数 */
    readonly fileMissing: number
}

/** 本地图缺失补全参数。 */
export interface RestorePixivMissingOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录，缩略图 pack 与索引落在其下的 `cache` */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 补全目标：thumb 只落缩略图；original 追加下载源文件并原地回填同一资产 */
    readonly target: PixivRestoreTarget
    /** 只补这些资产序号；省略时处理相册内全部被标记为文件缺失的资产 */
    readonly seqs?: readonly number[]
    /** 缩略图 JPEG 质量 1-100，默认 80 */
    readonly quality?: number
    /** 取消信号；触发后在当前页处理完后停止剩余页 */
    readonly signal?: AbortSignal
    /** 逐页进度回调：已处理数、总页数与当前作品 ID */
    readonly onProgress?: (done: number, total: number, current: string) => void
    /** 单页失败回调，参数为作品 ID 与失败原因；失败不中断整批 */
    readonly onError?: (illustId: string, error: unknown) => void
    /** 注入 fetch，省略时走带代理与限流的模块化网络请求 */
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
    /** 注入时钟，便于测试 */
    readonly now?: () => number
}

/** 待补全的单页。 */
interface RestorePage {
    /** 资产序号 */
    readonly seq: number
    /** 作品 ID */
    readonly illustId: string
    /** 页序号，0 起 */
    readonly pageIndex: number
    /** 相对媒体根的存储键 */
    readonly storageKey: string
    /** 当前扩展名，不含点 */
    readonly ext: string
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
    const target = join(mediaRoot, storageKey)
    const root = join(mediaRoot)
    if (!target.startsWith(`${root}${sep}`)) {
        throw new AppError('INTERNAL', '资产存储键越界')
    }
    return target
}

/**
 * 判断文件是否仍在磁盘上且非空。
 *
 * @param path 绝对路径
 * @returns 存在且非空时返回 true
 */
function isFilePresent(path: string): boolean {
    try {
        return statSync(path).size > 0
    } catch {
        return false
    }
}

/**
 * 读取需要补全的页。
 *
 * 只取资产未删除、作品挂着 `file-missing` 标记且有 `pixiv_links` 关联的行；
 * 关联缺失时无法原地回填，直接不出现在待办里。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 限定资产序号，省略时不过滤
 * @returns 按资产序号升序的待补全页
 * @throws {Error} 数据库查询失败时抛出
 */
function listRestorePages(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[] | undefined,
): RestorePage[] {
    const conditions = ['a.album_id = ?', 'a.deleted_at IS NULL', 'm.status = ?']
    const params: Array<string | number> = [albumId, PIXIV_LOCAL_FILE_MISSING]
    if (seqs && seqs.length > 0) {
        conditions.push(`a.seq IN (${seqs.map(() => '?').join(', ')})`)
        params.push(...seqs)
    }
    return database
        .prepare(
            `SELECT a.seq AS seq, l.illust_id AS illust_id, l.page_index AS page_index,
                    a.storage_key AS storage_key, a.ext AS ext
             FROM assets a
             JOIN pixiv_marks m ON m.album_id = a.album_id
             JOIN pixiv_links l ON l.album_id = a.album_id AND l.asset_seq = a.seq
             WHERE m.illust_id = l.illust_id AND ${conditions.join(' AND ')}
             ORDER BY a.seq ASC`,
        )
        .all(...params)
        .map((row: unknown): RestorePage => {
            const record = row as {
                seq: number
                illust_id: string
                page_index: number
                storage_key: string
                ext: string
            }
            const page: RestorePage = {
                seq: record.seq,
                illustId: record.illust_id,
                pageIndex: record.page_index,
                storageKey: record.storage_key,
                ext: record.ext,
            }
            return page
        })
}

/**
 * 读取作品某一页的原图地址。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @param pageIndex 页序号
 * @returns 原图地址；作品不在本地或该页无地址时为 null
 */
function readPageUrl(readDb: AppDatabase, pageIllustId: string, pageNo: number): string | null {
    const row = readDb
        .prepare('SELECT page_urls_json FROM pixiv_illusts WHERE id = ?')
        .get(pageIllustId) as { page_urls_json: string | null } | undefined
    if (!row || row.page_urls_json === null) {
        return null
    }
    let urls: unknown
    try {
        urls = JSON.parse(row.page_urls_json)
    } catch {
        return null
    }
    if (!Array.isArray(urls)) {
        return null
    }
    const value: unknown = urls[pageNo]
    if (typeof value !== 'string' || value.trim().length === 0) {
        return null
    }
    return value.trim()
}

/**
 * 原地回填原图：覆盖同一序号的媒体文件并重建缩略图。
 *
 * 不新增资产、不改序号：文件缺失是这张图的文件没了，不是又来一张新图。
 * 先写同目录临时文件再原子改名；写入或登记失败时保留明确错误，交给调用方计失败。
 *
 * @param options 补全参数
 * @param mediaRoot 媒体根绝对路径
 * @param page 待回填页
 * @param bytes 原图字节与落盘格式
 * @returns 写入后的绝对路径
 * @throws {AppError} 写入或登记失败时抛出
 */
async function writeBackOriginal(
    options: RestorePixivMissingOptions,
    mediaRoot: string,
    page: RestorePage,
    bytes: { data: Buffer; ext: string; mime: string },
): Promise<string> {
    const seqHex = formatSeq(page.seq)
    const storageKey = `${seqHex.slice(0, 4)}/${seqHex}.${bytes.ext}`
    const targetPath = resolveMediaPath(mediaRoot, storageKey)
    const oldPath = resolveMediaPath(mediaRoot, page.storageKey)
    await mkdir(dirname(targetPath), { recursive: true })
    const temporary = `${targetPath}.tmp-${randomBytes(4).toString('hex')}`
    try {
        await writeFile(temporary, bytes.data)
        await rename(temporary, targetPath)
    } catch {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw new AppError('INTERNAL', 'Pixiv 缺失图回填写入失败')
    }

    const sha256 = createHash('sha256').update(bytes.data).digest('hex')
    let width = 0
    let height = 0
    try {
        const metadata = await sharp(bytes.data).metadata()
        width = metadata.width ?? 0
        height = metadata.height ?? 0
    } catch {
        // 尺寸探测失败不阻断回填：宽高保持原值，缩略图另走解码。
    }
    options.database.transaction(() => {
        options.database
            .prepare(
                `UPDATE assets
                 SET storage_key = ?, ext = ?, mime = ?, size = ?, sha256 = ?,
                     width = CASE WHEN ? > 0 THEN ? ELSE width END,
                     height = CASE WHEN ? > 0 THEN ? ELSE height END
                 WHERE album_id = ? AND seq = ?`,
            )
            .run(
                storageKey,
                bytes.ext,
                bytes.mime,
                bytes.data.byteLength,
                sha256,
                width,
                width,
                height,
                height,
                options.albumId,
                page.seq,
            )
        // 缩略图与 LQIP 都对应旧内容，必须先失效再由写入路径重建。
        options.database
            .prepare('DELETE FROM thumb_cache WHERE album_id = ? AND asset_seq = ?')
            .run(options.albumId, page.seq)
        options.database
            .prepare('DELETE FROM asset_lqip WHERE album_id = ? AND asset_seq = ?')
            .run(options.albumId, page.seq)
    })
    if (oldPath !== targetPath) {
        await rm(oldPath, { force: true }).catch(() => undefined)
    }
    try {
        const albumRoot = resolveAlbumThumbRoot(options.database, options.albumId)
        const result = await analyzeAssetFile({ path: targetPath, kind: 'image', width, height })
        await persistAssetAnalysis({
            database: options.database,
            cacheRoot: join(options.dataDir, 'cache'),
            albumId: options.albumId,
            seq: page.seq,
            path: targetPath,
            result,
            albumRoot,
        })
        if (albumRoot) {
            flushAlbumThumbIndex(albumRoot)
        }
    } catch {
        // 分析失败只影响 LQIP 与 64 档；缩略图由调用方按页单独写入。
    }
    return targetPath
}

/** 逐页补全被标记缺失的 Pixiv 资产，原地回填原 seq；幂等、可取消、失败不中断整批。 */
export async function restorePixivMissing(
    options: RestorePixivMissingOptions,
): Promise<PixivRestoreResult> {
    const database = options.database
    const album = database
        .prepare('SELECT root_path, kind FROM albums WHERE id = ?')
        .get(options.albumId) as { root_path: string; kind: string } | undefined
    if (!album) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    const pages = listRestorePages(database, options.albumId, options.seqs)
    const total = pages.length
    // 关联相册的源目录只读：没有可回填的位置，直接返回而不是逐页记失败。
    if (album.kind === 'linked' || total === 0) {
        return { works: 0, linked: 0, downloaded: 0, failed: 0, fileMissing: 0 }
    }

    const mediaRoot = resolveAlbumMediaRoot(database, options.albumId) ?? join(album.root_path)
    const cacheRoot = join(options.dataDir, 'cache')
    const size = RESTORE_THUMB_SIZE
    const quality = options.quality ?? RESTORE_THUMB_QUALITY
    // 数据根里的 pack 可能被用户清理或写坏：索引仍标 ready 时下面的写入会白算一次渲染。
    ensureThumbPackIndex(database, cacheRoot, size)
    const fingerprintOf = (url: string): string => pixivImageCacheKey(url)

    let linked = 0
    let downloaded = 0
    let failed = 0
    let done = 0
    /** 本轮已补齐的页数，按作品累计。 */
    const repaired = new Map<string, number>()
    /** 本轮处理到的页数，按作品累计；等于该作品在待办里的页数才算补齐。 */
    const handled = new Map<string, number>()
    /** 每个作品在本次待办里的总页数。 */
    const expected = new Map<string, number>()
    for (const page of pages) {
        expected.set(page.illustId, (expected.get(page.illustId) ?? 0) + 1)
    }
    /**
     * 该作品的待办页全部补齐后清掉它的缺失标记。
     *
     * @param illustId 作品 ID
     * @returns 无
     */
    const markSettled = (illustId: string): void => {
        const wanted = expected.get(illustId) ?? 0
        if (wanted > 0 && handled.get(illustId) === wanted && repaired.get(illustId) === wanted) {
            clearPixivLocalFileMark(database, options.albumId, illustId)
        }
    }
    for (const page of pages) {
        if (options.signal?.aborted === true) {
            break
        }
        /** 本页失败原因，成功时为 null。 */
        let failure: unknown = null
        try {
            const pageUrl = readPageUrl(database, page.illustId, page.pageIndex)
            if (pageUrl === null) {
                throw new AppError('BAD_REQUEST', 'Pixiv 分页地址缺失')
            }
            const path = resolveMediaPath(mediaRoot, page.storageKey)
            const present = isFilePresent(path)
            const fingerprint = fingerprintOf(pageUrl)
            const thumb = database
                .prepare(
                    `SELECT 1 AS hit FROM thumb_cache
                     WHERE album_id = ? AND asset_seq = ? AND size = ? AND state = 'ready'
                       AND fingerprint = ?`,
                )
                .get(options.albumId, page.seq, size, fingerprint) as { hit: number } | undefined
            // 幂等：文件在盘上、缩略图已登记，这一页无需回源，也不再重复下载。
            if (present && thumb) {
                // 上一轮已补齐、只是标记没来得及清：计入回填但不重复下载。
                linked += 1
                repaired.set(page.illustId, (repaired.get(page.illustId) ?? 0) + 1)
                // 幂等命中也要参与标记清理的计数，否则取消后重跑永远凑不齐页数。
                handled.set(page.illustId, (handled.get(page.illustId) ?? 0) + 1)
                markSettled(page.illustId)
                done += 1
                options.onProgress?.(done, total, page.illustId)
                continue
            }

            let pageDownloaded = false
            if (options.target === 'thumb' && present) {
                // 只补缩略图且文件仍在：本地重渲染，不联网。
                const data = await renderThumbnail(path, size, quality)
                putThumb({
                    database,
                    cacheRoot,
                    albumId: options.albumId,
                    assetSeq: page.seq,
                    size,
                    data,
                    fingerprint,
                    ...(options.now === undefined ? {} : { now: options.now() }),
                })
            } else {
                const bytes = await fetchPageBytes(pageUrl, {
                    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
                    ...(options.signal === undefined ? {} : { signal: options.signal }),
                })
                pageDownloaded = true
                const ext = bytes.ext.length > 0 ? bytes.ext : page.ext
                if (options.target === 'original' || !present) {
                    // 源文件缺失即要回填：不新增资产，覆盖同序号同位置的媒体文件。
                    const written = await writeBackOriginal(options, mediaRoot, page, {
                        data: bytes.data,
                        ext,
                        mime: bytes.mime,
                    })
                    const data = await renderThumbnail(written, size, quality)
                    putThumb({
                        database,
                        cacheRoot,
                        albumId: options.albumId,
                        assetSeq: page.seq,
                        size,
                        data,
                        fingerprint,
                        ...(options.now === undefined ? {} : { now: options.now() }),
                    })
                } else {
                    const data = await renderThumbnail(bytes.data, size, quality)
                    putThumb({
                        database,
                        cacheRoot,
                        albumId: options.albumId,
                        assetSeq: page.seq,
                        size,
                        data,
                        fingerprint,
                        ...(options.now === undefined ? {} : { now: options.now() }),
                    })
                }
            }
            if (pageDownloaded) {
                downloaded += 1
            }
            linked += 1
            repaired.set(page.illustId, (repaired.get(page.illustId) ?? 0) + 1)
        } catch (error) {
            // 404 与其它失败都不中断整批；标记保留，下一轮或用户再次触发时重试。
            failure = error
            failed += 1
        }
        if (failure !== null) {
            options.onError?.(page.illustId, failure)
        }
        handled.set(page.illustId, (handled.get(page.illustId) ?? 0) + 1)
        markSettled(page.illustId)
        done += 1
        options.onProgress?.(done, total, page.illustId)
        if (done % RESTORE_YIELD_INTERVAL === 0) {
            await new Promise((resolve) => setImmediate(resolve))
        }
    }

    const remaining = database
        .prepare(
            `SELECT COUNT(DISTINCT m.illust_id) AS count
             FROM pixiv_marks m
             JOIN assets a ON a.album_id = m.album_id AND a.deleted_at IS NULL
             JOIN pixiv_links l ON l.album_id = a.album_id AND l.asset_seq = a.seq
             WHERE m.album_id = ? AND m.status = ? AND l.illust_id = m.illust_id`,
        )
        .get(options.albumId, PIXIV_LOCAL_FILE_MISSING) as { count: number } | undefined
    return { works: handled.size, linked, downloaded, failed, fileMissing: remaining?.count ?? 0 }
}
