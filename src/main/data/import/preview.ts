import { AppError } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import { hashFile } from './hash'
import { scanMediaFiles } from './scanner'
import { yieldToEventLoop } from '../util/async'
import { openAlbumStore } from '../album/album-store'

/** 预览时最多计算多少个文件的摘要。 */
const MAX_HASHED_FILES = 200

/** 预览摘要的总字节上限：大视频不再整份读盘，避免预览比导入还慢。 */
const MAX_HASH_BYTES = 512 * 1024 * 1024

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
 * 预览导入：统计文件数与体积，并对前若干个文件做内容去重判断。
 *
 * 文件或体积过大时只检查一部分，此时 duplicates 为 null。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param sourceRoot 主源
 * @param sources 额外的源
 * @param options 取消信号
 * @returns 预览结果
 */
export async function previewImport(
    database: AppDatabase,
    albumId: number,
    sourceRoot: string,
    sources: readonly string[] = [],
    options: { signal?: AbortSignal } = {},
): Promise<ImportPreviewResult> {
    const roots = [sourceRoot, ...sources]
    let total = 0
    let bytes = 0
    // 单次扫描同时收集候选哈希文件，避免对同一批目录完整遍历两遍。
    const candidates: { path: string; size: number }[] = []
    let candidateBytes = 0
    for (const root of roots) {
        for await (const file of scanMediaFiles(root, { signal: options.signal })) {
            total += 1
            bytes += file.size
            if (
                candidates.length < MAX_HASHED_FILES &&
                candidateBytes + file.size <= MAX_HASH_BYTES
            ) {
                candidates.push({ path: file.path, size: file.size })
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

    // 只对候选文件逐个按摘要查库，避免把相册全部 sha256 一次性拉进主进程内存。
    const existing = new Set(
        openAlbumStore(database, albumId)
            .listFiles({ includeDeleted: false })
            .map((file) => file.sha256)
            .filter((hash): hash is string => hash !== null),
    )

    let hashed = 0
    let duplicates = 0
    const seenHashes = new Set<string>()
    let truncated = candidates.length < total
    if (candidateBytes < bytes && candidates.length >= MAX_HASHED_FILES) {
        truncated = true
    }
    for (const file of candidates) {
        if (options.signal?.aborted) {
            throw new AppError('UNAVAILABLE', '请求已取消')
        }
        const sha256 = await hashFile(file.path, options.signal)
        hashed += 1
        if (existing.has(sha256) || seenHashes.has(sha256)) {
            duplicates += 1
        }
        seenHashes.add(sha256)
        if (hashed % 8 === 0) {
            await yieldToEventLoop()
        }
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
