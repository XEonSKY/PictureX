import { dirname, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { AppError } from '../renderer/contracts'
import { linkedMediaRoot } from './data/album/linked'
import { isLooseAlbum } from './data/album/loose'
import { isPathInside, legacyFlatStorageKey } from './data/util/path-safety'
import { buildMediaUrl, buildThumbUrls } from './asset-rows'

/**
 * 相册媒体与分组的纯函数工具。
 *
 * 这些函数只依赖入参，不持有引擎状态；从编排层移出后，
 * createEngine 只保留生命周期与路由接线，媒体路径与分组摘要可以单独测试。
 */

/**
 * 计算相册的媒体根目录。
 *
 * 相册包与关联相册的媒体都直接位于相册文件夹里；散装媒体没有统一根。
 *
 * @param rootPath 相册根目录
 * @param kind 相册形态
 * @returns 媒体根；散装媒体返回空串
 */
function albumMediaRootPath(rootPath: string, kind: string): string {
    if (isLooseAlbum(kind, rootPath)) {
        return ''
    }
    return linkedMediaRoot(rootPath)
}

/**
 * 计算资产对应的文件绝对路径，并做越界校验。
 *
 * 逻辑相册的存储键是文件绝对路径，没有统一的媒体根可比：
 * 这里改用文件所在目录作为「根」返回，主进程的符号链接校验仍然有效。
 *
 * @param rootPath 相册根目录
 * @param kind 相册形态
 * @param storageKey 存储键
 * @returns 校验用根目录与文件绝对路径
 * @throws {AppError} 相对路径越出媒体根时抛出
 */
export function resolveAssetFile(
    rootPath: string,
    kind: string,
    storageKey: string,
    seqHex?: string,
): { base: string; path: string } {
    if (isLooseAlbum(kind, rootPath)) {
        const filePath = resolve(storageKey)
        return { base: dirname(filePath), path: filePath }
    }
    const base = albumMediaRootPath(rootPath, kind)
    let filePath = resolve(base, storageKey)
    // 相册包内相对路径不得越出媒体根；Windows 大小写/盘符差异按不区分大小写判定。
    if (!isPathInside(base, filePath, { allowEqual: true })) {
        throw new AppError('NOT_FOUND', '媒体文件不存在')
    }
    if (seqHex !== undefined) {
        const flatKey = legacyFlatStorageKey(seqHex, storageKey)
        if (flatKey !== null && !existsSync(filePath)) {
            const flatPath = resolve(base, flatKey)
            if (isPathInside(base, flatPath, { allowEqual: true }) && existsSync(flatPath)) {
                filePath = flatPath
            }
        }
    }
    return { base, path: filePath }
}

/** 分组结果行：按相册与序号定位资产。 */
export interface GroupSummaryRow {
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 全局资产 ID */
    readonly globalId: string
    /** 资产种类 */
    readonly kind: string
    /** 宽度 */
    readonly width: number
    /** 高度 */
    readonly height: number
    /** 字节数 */
    readonly size: number
    /** 拍摄时间 */
    readonly takenAt: number | null
    /** 入库时间 */
    readonly addedAt: number
}

/**
 * 把分组资产行转换为资产摘要。
 *
 * @param row 分组资产行
 * @param mediaSecret 媒体签名密钥
 * @returns 资产摘要
 */
export function toGroupSummary(
    row: GroupSummaryRow,
    mediaSecret: string,
): {
    id: string
    albumId: string
    seq: number
    filename: string
    kind: 'image' | 'video'
    width: number
    height: number
    size: number
    takenAt: number | null
    addedAt: number | null
    favorite: boolean
    thumbUrl: string
    thumbUrls: Partial<Record<number, string>>
    originalUrl: string
    previewUrl: string | null
} {
    return {
        id: row.globalId,
        albumId: row.albumId,
        seq: row.seq,
        filename: '',
        kind: row.kind === 'video' ? 'video' : 'image',
        width: row.width,
        height: row.height,
        size: row.size,
        takenAt: row.takenAt,
        addedAt: row.addedAt,
        favorite: false,
        thumbUrl: buildMediaUrl(mediaSecret, row.albumId, row.seq, 'thumb'),
        thumbUrls: buildThumbUrls(
            mediaSecret,
            row.albumId,
            row.seq,
            Math.max(row.width, row.height),
        ),
        originalUrl: buildMediaUrl(mediaSecret, row.albumId, row.seq, 'original'),
        // 分组行不带文件名，无法判定是否 HEIC；查看器会按序号另取资产详情。
        previewUrl: null,
    }
}
