import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
    albumManifestAssetSchema,
    albumManifestSchema,
    AppError,
    type AlbumManifest,
    type AlbumManifestAsset,
} from '@picturex/contracts'
import { generateAlbumId } from '@picturex/core/id'
import { readJsonWithBackup, writeJsonAtomic } from '@picturex/core/utils/atomic-json'

/** 相册在用户文件夹里存放自身数据的目录名。 */
export const ALBUM_DATA_DIR_NAME = '.px'

/**
 * 计算相册在本机的位置。
 *
 * @param root 相册媒体根（用户文件夹）
 * @returns `<相册根>/.px` 绝对路径
 */
export function albumDataDirOf(root: string): string {
    return join(root, ALBUM_DATA_DIR_NAME)
}

/** 清单资产条目在数据库里的原始行。 */
export interface AlbumManifestAssetRow {
    /** 资产序号 */
    readonly seq: number
    /** 全局资产 ID */
    readonly globalId: string
    /** 文件名 */
    readonly filename: string
    /** Pixiv 作品号；普通资产为 null */
    readonly illustId: string | null
    /** 页序号，0 起 */
    readonly pageIndex: number | null
    /** 作品标题 */
    readonly title: string | null
    /** 作者昵称 */
    readonly userName: string | null
    /** 标签 JSON 文本（字符串数组） */
    readonly tagsJson: string | null
    /** 分级 */
    readonly xRestrict: number | null
    /** 系列 ID */
    readonly seriesId: string | null
}

/**
 * 把数据库行转成清单资产条目。
 *
 * 只保留换机后仍有用的最小信息：序号、全局 ID、文件名与 Pixiv 最小元数据；
 * 非 Pixiv 资产不带 pixiv 字段。标签解析失败按空数组处理，不让坏数据卡住同步。
 *
 * @param rows 数据库行
 * @returns 清单资产条目
 */
export function manifestAssetsFromRows(
    rows: readonly AlbumManifestAssetRow[],
): AlbumManifestAsset[] {
    return rows.map((row) => {
        if (row.illustId === null) {
            return { seq: row.seq, globalId: row.globalId, filename: row.filename }
        }
        let tags: string[] = []
        if (row.tagsJson !== null) {
            try {
                const parsed = JSON.parse(row.tagsJson) as unknown
                if (Array.isArray(parsed)) {
                    tags = parsed.filter((tag): tag is string => typeof tag === 'string')
                }
            } catch {
                tags = []
            }
        }
        return {
            seq: row.seq,
            globalId: row.globalId,
            filename: row.filename,
            pixiv: {
                illustId: row.illustId,
                pageIndex: row.pageIndex ?? 0,
                title: row.title ?? '',
                userName: row.userName ?? '',
                tags,
                xRestrict: row.xRestrict === 2 ? 2 : row.xRestrict === 1 ? 1 : 0,
                seriesId: row.seriesId,
            },
        }
    })
}

/** 已打开的相册数据。 */
export interface AlbumPackage {
    /** 相册媒体根（用户文件夹） */
    readonly root: string
    /** 相册数据目录：普通相册为 `.px`，关联相册为数据根 `link/<相册ID>` */
    readonly dataDir: string
    /** 清单 */
    readonly manifest: AlbumManifest
    /** 清单里的可选资产条目（含最小 Pixiv 元数据）；未写入时为 undefined */
    readonly assets?: readonly AlbumManifestAsset[]
    /** 媒体根绝对路径；与相册根相同 */
    readonly mediaRootPath: string
}

/** 带可选资产条目的相册清单文档。 */
export interface AlbumManifestDocument extends AlbumManifest {
    /** 可选资产条目；缺省表示未写入 */
    readonly assets?: readonly AlbumManifestAsset[]
}

/**
 * 解析清单里的可选资产条目。
 *
 * 条目非法时整体忽略而不是报错：损坏条目不应阻止相册打开。
 *
 * @param raw 清单里的原始 assets 值
 * @returns 解析后的资产条目；没有该字段或格式非法时返回 undefined
 */
function parseManifestAssets(raw: unknown): AlbumManifestAsset[] | undefined {
    if (!Array.isArray(raw)) {
        return undefined
    }
    const parsed = albumManifestAssetSchema.array().safeParse(raw)
    return parsed.success ? parsed.data : undefined
}

/** 创建相册参数。 */
export interface CreateAlbumOptions {
    /** 显示名称 */
    name: string
    /** 指定相册 ID，缺省随机生成 */
    id?: string
    /** 当前时间，便于测试 */
    now?: number
}

/**
 * 清单文件路径。
 *
 * @param dataDir 相册数据目录
 * @returns `album.json` 绝对路径
 */
function manifestPathOf(dataDir: string): string {
    return join(dataDir, 'album.json')
}

/**
 * 打开相册数据目录，校验清单并补齐缺失目录。
 *
 * @param dataDir 相册数据目录（`.px` 或数据根 `link/<相册ID>`）
 * @param root 相册媒体根；缺省时按数据目录推断
 * @returns 相册数据
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function openAlbumData(dataDir: string, root: string = dataDir): AlbumPackage {
    const manifestPath = manifestPathOf(dataDir)
    if (!existsSync(manifestPath)) {
        throw new AppError('NOT_FOUND', '未找到 album.json')
    }
    const raw = readJsonWithBackup<Record<string, unknown> | null>(manifestPath, null)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AppError('BAD_REQUEST', 'album.json 不是合法 JSON')
    }
    // 版本闸：只接受当前格式，旧格式不解析也不转换。
    const declaredVersion = raw['formatVersion']
    if (declaredVersion !== 0) {
        throw new AppError(
            'BAD_REQUEST',
            `相册格式版本 ${String(declaredVersion)} 不受支持（需要 0）`,
        )
    }
    let manifest: AlbumManifest
    try {
        manifest = albumManifestSchema.parse(raw)
    } catch {
        throw new AppError('BAD_REQUEST', 'album.json 字段非法')
    }
    const assets = parseManifestAssets(raw['assets'])
    const manifestDocument: AlbumManifestDocument =
        assets === undefined ? manifest : { ...manifest, assets }
    const needsRepair = [
        'snapshot',
        'snapshotSha256',
        'includedSegments',
        'counts',
        'maxAssetSeq',
        'createdAt',
        'updatedAt',
    ].some((key) => raw[key] === undefined)
    try {
        if (needsRepair) {
            writeJsonAtomic(manifestPath, manifestDocument)
        }
        for (const directory of [join(dataDir, 'metadata'), join(dataDir, 'metadata', 'journal')]) {
            if (!existsSync(directory)) {
                mkdirSync(directory, { recursive: true })
            }
        }
    } catch {
        // 只读介质或网络盘：保持可读即可，修复写盘失败不阻断打开相册。
    }

    return {
        root,
        dataDir,
        // 把可选资产条目挂在 manifest 上，压缩与改名沿用同一对象时不会丢字段。
        manifest: manifestDocument,
        ...(assets === undefined ? {} : { assets }),
        mediaRootPath: root,
    }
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
 * 在指定数据目录创建相册数据。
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
    const manifestPath = manifestPathOf(dataDir)
    if (existsSync(manifestPath)) {
        throw new AppError('CONFLICT', '相册已存在')
    }
    mkdirSync(dataDir, { recursive: true })
    const now = options.now ?? Date.now()
    const manifest = albumManifestSchema.parse({
        id: options.id ?? generateAlbumId(),
        name: options.name,
        formatVersion: 0,
        snapshot: null,
        snapshotSha256: null,
        includedSegments: [],
        counts: { assets: 0, tags: 0, pixivLinks: 0 },
        maxAssetSeq: 0,
        createdAt: now,
        updatedAt: now,
    })

    mkdirSync(join(dataDir, 'metadata', 'journal'), { recursive: true })
    writeJsonAtomic(manifestPath, manifest)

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
 * 重命名相册并回写指定数据目录的清单。
 *
 * @param dataDir 相册数据目录
 * @param name 新名称
 * @returns 更新后的清单
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function renameAlbumData(dataDir: string, name: string): AlbumManifest {
    const album = openAlbumData(dataDir)
    const manifest: AlbumManifest = {
        ...album.manifest,
        name,
        updatedAt: Date.now(),
    }
    writeJsonAtomic(manifestPathOf(dataDir), manifest)
    return manifest
}

/**
 * 重命名普通相册（数据目录为 `.px`）。
 *
 * @param root 相册媒体根
 * @param name 新名称
 * @returns 更新后的清单
 * @throws {AppError} 清单缺失或非法时抛出
 */
export function renameAlbumPackage(root: string, name: string): AlbumManifest {
    return renameAlbumData(albumDataDirOf(root), name)
}

/**
 * 更新指定数据目录清单中的资产计数与最大序号。
 *
 * @param dataDir 相册数据目录
 * @param counts 最新计数
 * @param maxAssetSeq 最大资产序号
 * @returns 无
 */
export function updateAlbumDataCounts(
    dataDir: string,
    counts: { assets: number; tags: number; pixivLinks: number },
    maxAssetSeq: number,
): void {
    if (!existsSync(manifestPathOf(dataDir))) {
        return
    }
    try {
        const album = openAlbumData(dataDir)
        const manifest: AlbumManifest = {
            ...album.manifest,
            counts,
            maxAssetSeq,
            updatedAt: Date.now(),
        }
        writeJsonAtomic(manifestPathOf(dataDir), manifest)
    } catch {
        return
    }
}

/**
 * 更新普通相册清单中的资产计数与最大序号。
 *
 * @param root 相册媒体根
 * @param counts 最新计数
 * @param maxAssetSeq 最大资产序号
 * @returns 无
 */
export function updateAlbumManifestCounts(
    root: string,
    counts: { assets: number; tags: number; pixivLinks: number },
    maxAssetSeq: number,
): void {
    updateAlbumDataCounts(albumDataDirOf(root), counts, maxAssetSeq)
}

/**
 * 把最小资产元数据写回指定数据目录的清单。
 *
 * @param dataDir 相册数据目录
 * @param assets 资产条目；空数组表示清空可选元数据
 * @param now 更新时间，便于测试
 * @returns 写入后的清单文档
 * @throws {AppError} 清单缺失或字段非法时抛出
 */
export function writeAlbumDataAssets(
    dataDir: string,
    assets: readonly AlbumManifestAsset[],
    now: number = Date.now(),
): AlbumManifestDocument {
    const album = openAlbumData(dataDir)
    const normalized = albumManifestAssetSchema.array().parse(assets)
    const document: AlbumManifestDocument = {
        ...album.manifest,
        assets: normalized,
        updatedAt: now,
    }
    writeJsonAtomic(manifestPathOf(dataDir), document)
    return document
}

/**
 * 把最小资产元数据写回普通相册（`.px`）清单。
 *
 * @param root 相册媒体根
 * @param assets 资产条目；空数组表示清空可选元数据
 * @param now 更新时间，便于测试
 * @returns 写入后的清单文档
 * @throws {AppError} 清单缺失或字段非法时抛出
 */
export function writeAlbumManifestAssets(
    root: string,
    assets: readonly AlbumManifestAsset[],
    now: number = Date.now(),
): AlbumManifestDocument {
    return writeAlbumDataAssets(albumDataDirOf(root), assets, now)
}

/**
 * 读取指定数据目录清单里的可选资产条目。
 *
 * @param dataDir 相册数据目录
 * @returns 资产条目；未写入时为 undefined
 * @throws {AppError} 清单缺失或字段非法时抛出
 */
export function readAlbumDataAssets(dataDir: string): readonly AlbumManifestAsset[] | undefined {
    return openAlbumData(dataDir).assets
}

/**
 * 读取普通相册清单里的可选资产条目。
 *
 * @param root 相册媒体根
 * @returns 资产条目；未写入时为 undefined
 * @throws {AppError} 清单缺失或字段非法时抛出
 */
export function readAlbumManifestAssets(root: string): readonly AlbumManifestAsset[] | undefined {
    return readAlbumDataAssets(albumDataDirOf(root))
}

/**
 * 在候选目录中按相册 ID 重新定位相册，用于搬移后重连。
 *
 * 候选可以是相册根（检查其中的 `.px`），也可以直接是数据目录。
 *
 * @param albumId 目标相册 ID
 * @param candidates 候选目录
 * @returns 命中的数据目录，未找到返回 null
 */
export function reconnectAlbum(albumId: string, candidates: readonly string[]): string | null {
    for (const candidate of candidates) {
        for (const dataDir of [candidate, albumDataDirOf(candidate)]) {
            const manifestPath = manifestPathOf(dataDir)
            if (!existsSync(manifestPath)) {
                continue
            }
            try {
                const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id?: unknown }
                if (manifest.id === albumId) {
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
export function listAlbumDirectories(root: string): string[] {
    if (!existsSync(root)) {
        return []
    }
    return readdirSync(root)
        .map((name) => join(root, name))
        .filter((path) => statSync(path).isDirectory())
}

/**
 * 判断路径是否是相册数据目录。
 *
 * @param path 目录路径
 * @returns 目录名为 `.px` 时为 true
 */
export function isAlbumDataDir(path: string): boolean {
    return basename(path) === ALBUM_DATA_DIR_NAME
}
