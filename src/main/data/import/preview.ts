import { dirname } from 'node:path'
import { AppError } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import { hashFile } from './hash'
import { scanMediaFiles } from './scanner'
import { yieldToEventLoop } from '../util/async'
import { openAlbumStore } from '../album/album-store'
import { coreLogger } from '../util/logger'
import { flushKnownSha256Cache, lookupKnownSha256, rememberKnownSha256 } from './sha-cache'

/** 预览时最多计算多少个文件的摘要。 */
const MAX_HASHED_FILES = 200

/** 预览摘要的总字节上限：大视频不再整份读盘，避免预览比导入还慢。 */
const MAX_HASH_BYTES = 512 * 1024 * 1024

/** 导入预览选项。 */
export interface ImportPreviewOptions {
    /** 取消信号 */
    readonly signal?: AbortSignal
    /** 可注入的哈希实现，默认流式 SHA-256（测试用） */
    readonly hashFile?: (path: string, signal?: AbortSignal) => Promise<string>
}

/** 导入预览结果。 */
export interface ImportPreviewResult {
    /** 扫描到的媒体文件总数 */
    readonly total: number
    /** 总体积（字节） */
    readonly bytes: number
    /** 与相册现有内容重复的数量；未覆盖全部文件时为 null */
    readonly duplicates: number | null
    /** 参与重复判定的文件数 */
    readonly hashed: number
}

/**
 * 构造「按内容哈希查相册内活动资产」的 SQL。
 *
 * 从 `file_exts.sha256` 索引直接命中候选行，再按主键确认对应资产未进回收站，
 * 不再把整册资产的哈希拉进主进程内存。link 库的视图含多个相册，需显式限定 album_id。
 *
 * @param isLinkAlbum 是否 link 库视图
 * @returns 带 `sha256`（及 link 库 `album_id`）参数的查询语句
 */
export function duplicateSha256Query(isLinkAlbum: boolean): string {
    return `SELECT 1 AS hit
     FROM album_file_exts e
     WHERE e.sha256 = ?${isLinkAlbum ? ' AND e.album_id = ?' : ''}
       AND EXISTS (
           SELECT 1 FROM album_files f
           WHERE f.album_id = e.album_id AND f.file_id = e.file_id AND f.deleted_at IS NULL
       )
     LIMIT 1`
}

/**
 * 预览导入：统计文件数与体积，并对前若干个文件做内容去重判断。
 *
 * 文件或体积过大时只检查一部分，此时 duplicates 为 null。
 * 摘要与正式导入共用按「路径 + 大小 + mtime」持久化的已知哈希缓存，
 * 预览算过的未变更文件在正式导入时不再重复哈希。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param sourceRoot 主源
 * @param sources 额外的源
 * @param options 取消信号与可注入哈希
 * @returns 预览结果
 */
export async function previewImport(
    database: AppDatabase,
    albumId: number,
    sourceRoot: string,
    sources: readonly string[] = [],
    options: ImportPreviewOptions = {},
): Promise<ImportPreviewResult> {
    const roots = [sourceRoot, ...sources]
    let total = 0
    let bytes = 0
    // 单次扫描同时收集候选哈希文件，避免对同一批目录完整遍历两遍。
    const candidates: { path: string; size: number; mtimeMs: number }[] = []
    let candidateBytes = 0
    for (const root of roots) {
        for await (const file of scanMediaFiles(root, { signal: options.signal })) {
            total += 1
            bytes += file.size
            if (
                candidates.length < MAX_HASHED_FILES &&
                candidateBytes + file.size <= MAX_HASH_BYTES
            ) {
                candidates.push({ path: file.path, size: file.size, mtimeMs: file.mtimeMs })
                candidateBytes += file.size
            }
        }
    }
    if (total === 0) {
        throw new AppError(
            'BAD_REQUEST',
            '没有找到可导入的媒体文件，请确认源路径存在且包含受支持的图片或视频',
        )
    }

    // 共享缓存落在数据根（app.db 同目录），与正式导入使用同一份键。
    const cacheRoot = dirname(database.path)
    const computeHash = options.hashFile ?? hashFile
    const store = openAlbumStore(database, albumId)
    const isLinkAlbum = store.type === 'link'
    const duplicateStatement = store.prepare(duplicateSha256Query(isLinkAlbum))
    const hasExistingBySha = (sha256: string): boolean =>
        duplicateStatement.get(sha256, ...(isLinkAlbum ? [albumId] : [])) !== undefined

    let hashed = 0
    let duplicates = 0
    const seenHashes = new Set<string>()
    let truncated = candidates.length < total
    if (candidateBytes < bytes && candidates.length >= MAX_HASHED_FILES) {
        truncated = true
    }
    try {
        for (const file of candidates) {
            if (options.signal?.aborted) {
                throw new AppError('UNAVAILABLE', '请求已取消')
            }
            let sha256 = lookupKnownSha256(cacheRoot, file.path, file.size, file.mtimeMs)
            if (sha256 === null) {
                sha256 = await computeHash(file.path, options.signal)
                rememberKnownSha256(cacheRoot, file.path, file.size, file.mtimeMs, sha256)
            }
            hashed += 1
            if (hasExistingBySha(sha256) || seenHashes.has(sha256)) {
                duplicates += 1
            }
            seenHashes.add(sha256)
            if (hashed % 8 === 0) {
                await yieldToEventLoop()
            }
        }
    } finally {
        // 已算出的摘要即使中途取消或失败也值得保留；派生缓存落盘失败只告警不改写预览结果。
        await flushKnownSha256Cache(cacheRoot).catch((error: unknown) => {
            coreLogger.warn('Failed to persist import hash cache', {
                cacheRoot,
                error: error instanceof Error ? error.message : String(error),
            })
        })
    }
    if (hashed < total) {
        truncated = true
    }
    return {
        total,
        bytes,
        duplicates: truncated ? null : duplicates,
        hashed,
    }
}
