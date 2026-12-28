import type { AppDatabase } from '../database'
import {
    getAlbumStoreRevision,
    getAlbumTagRevision,
    openAlbumStore,
    type AlbumStore,
    type AlbumTagRow,
} from '../album/album-store'
import { getAlbumRegistryRevision, listAlbumRecords } from '../album/registry'
import { fromUnixSeconds, nowSeconds } from '../util/time'
import { normalizeDisplayKeys, parseDisplayNames } from './display-key'

/**
 * 标签统计缓存选项。
 */
export interface TagStatsOptions {
    /**
     * 主线程写代次令牌。
     *
     * 查询 worker 运行在独立线程，观察不到主线程的写入代次；主线程把当前代次令牌
     * 随查询载荷传入后，worker 侧缓存即可随主线程写入精确失效。省略时仅按本线程
     * 代次与短 TTL 校验。
     */
    readonly revision?: string
}

/**
 * 一次聚合相册内各标签的活动资产数，避免逐标签查询的 N+1 扫描。
 *
 * @param store 相册库
 * @returns 标签 ID → 活动资产数
 */
function countActiveAssetsByTag(store: AlbumStore): Map<number, number> {
    const rows = store
        .prepare(
            `SELECT ft.tag_id AS tag_id, COUNT(*) AS total
             FROM album_file_tags ft
             JOIN album_files f ON f.album_id = ft.album_id AND f.file_id = ft.file_id
             WHERE ft.album_id = ? AND f.deleted_at IS NULL
             GROUP BY ft.tag_id`,
        )
        .all(store.albumId) as { tag_id: number; total: number }[]
    return new Map(rows.map((row) => [Number(row.tag_id), Number(row.total)]))
}

/** 相册活动标签计数缓存条目。 */
interface AlbumTagCountsCacheEntry {
    /** 写入代次签名：相册库代次 + 标签代次 + 主线程令牌 */
    readonly signature: string
    /** 计算时间（毫秒） */
    readonly at: number
    /** 标签 ID → 活动资产数 */
    readonly counts: ReadonlyMap<number, number>
}

/** 每册活动标签计数缓存：文件增删、标签绑定变化都由代次驱动失效。 */
const albumTagCountsCaches = new WeakMap<AppDatabase, Map<number, AlbumTagCountsCacheEntry>>()

/** 无主线程令牌时的兜底新鲜期（毫秒）：只用于跨线程且未携带令牌的查询。 */
const albumTagCountsCacheTtlMs = 1_000

/**
 * 读取相册内各标签的活动资产计数。
 *
 * 计数按相册库写入代次与标签写入代次缓存：文件增删、收藏/回收站变化、标签绑定与删除
 * 都会推进代次并立即使缓存失效；同一代次下标签分页、全局标签与单标签查询共用结果，
 * 不再每次执行整册 GROUP BY 或逐标签 COUNT。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param options 缓存选项（主线程令牌）
 * @returns 标签 ID → 活动资产数
 */
export function readAlbumTagCounts(
    database: AppDatabase,
    albumId: number,
    options?: TagStatsOptions,
): ReadonlyMap<number, number> {
    const revision = options?.revision
    const signature = `${String(getAlbumStoreRevision(albumId))}:${String(getAlbumTagRevision(albumId))}:${revision ?? ''}`
    const now = Date.now()
    let cache = albumTagCountsCaches.get(database)
    if (cache === undefined) {
        cache = new Map()
        albumTagCountsCaches.set(database, cache)
    }
    const cached = cache.get(albumId)
    if (
        cached !== undefined &&
        cached.signature === signature &&
        (revision !== undefined || now - cached.at < albumTagCountsCacheTtlMs)
    ) {
        return cached.counts
    }
    const counts = countActiveAssetsByTag(openAlbumStore(database, albumId))
    cache.set(albumId, { signature, at: now, counts })
    return counts
}

/** 标签来源（相册标签统一视为本地标签）。 */
type TagOrigin = 'local' | 'pixiv'

/** 标签行（对外结构；`id` 为 `<album_id>:<tag_id>` 组合标识）。 */
export interface TagRow {
    /** 标签组合标识 */
    id: string
    /** 所属相册 ID */
    albumId: number
    /** 原始名称 */
    name: string
    /** 归一化键 */
    nameKey: string
    /** 展示名 */
    displayName: string
    /** 多语言展示名 */
    displayNames: Record<string, string>
    /** 来源 */
    origin: TagOrigin
    /** 颜色 */
    color: string | null
    /** 活动资产计数 */
    assetCount: number
    /** 创建时间（毫秒，对外兼容） */
    createdAt: number
    /** 更新时间（毫秒，对外兼容） */
    updatedAt: number
}

/** 创建标签参数。 */
export interface CreateTagInput {
    /** 所属相册 ID */
    albumId: number
    /** 原始名称 */
    name: string
    /** 展示名 */
    displayName?: string
    /** 多语言展示名 */
    displayNames?: Record<string, string>
    /** 来源 */
    origin?: TagOrigin
    /** 颜色 */
    color?: string | null
    /** 当前时间（毫秒） */
    now?: number
}

/**
 * 归一化标签名，作为相册内唯一键。
 *
 * @param name 原始名称
 * @returns 归一化名称
 */
export function normalizeTagKey(name: string): string {
    return name.normalize('NFKC').trim().toLowerCase()
}

/**
 * 生成对外标签组合标识。
 *
 * @param albumId 相册 ID
 * @param tagId 相册内标签 ID
 * @returns 组合标识
 */
export function tagIdOf(albumId: number, tagId: number): string {
    return `${String(albumId)}:${String(tagId)}`
}

/**
 * 解析标签标识（组合字符串或纯数字）。
 *
 * @param value 标识
 * @param fallbackAlbumId 纯数字时的所属相册
 * @returns 相册与本地标签 ID；非法时为 null
 */
export function parseTagId(
    value: string | number,
    fallbackAlbumId?: number,
): { albumId: number; tagId: number } | null {
    if (typeof value === 'number') {
        return Number.isInteger(value) && value > 0 && fallbackAlbumId !== undefined
            ? { albumId: fallbackAlbumId, tagId: value }
            : null
    }
    const match = /^([1-9][0-9]*):([1-9][0-9]*)$/.exec(value)
    if (match?.[1] && match[2]) {
        return { albumId: Number(match[1]), tagId: Number(match[2]) }
    }
    if (/^[1-9][0-9]*$/.test(value) && fallbackAlbumId !== undefined) {
        return { albumId: fallbackAlbumId, tagId: Number(value) }
    }
    return null
}

/**
 * 统计单个标签在本相册的活动资产数（共用相册标签计数缓存）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param tagId 本地标签 ID
 * @returns 活动资产数
 */
function tagAssetCount(database: AppDatabase, albumId: number, tagId: number): number {
    return readAlbumTagCounts(database, albumId).get(tagId) ?? 0
}

/**
 * 把相册标签行转换为对外标签行。
 *
 * @param database 应用数据库
 * @param row 相册标签行
 * @param assetCount 活动资产数（省略时现算）
 * @returns 标签行
 */
export function toTagRow(database: AppDatabase, row: AlbumTagRow, assetCount?: number): TagRow {
    return {
        id: tagIdOf(row.album_id, row.tag_id),
        albumId: row.album_id,
        name: row.name,
        nameKey: row.name_key,
        displayName: row.display_name,
        displayNames: parseDisplayNames(row.display_names),
        origin: 'local',
        color: row.color,
        assetCount: assetCount ?? tagAssetCount(database, row.album_id, row.tag_id),
        createdAt: fromUnixSeconds(row.created_at),
        updatedAt: fromUnixSeconds(row.updated_at),
    }
}

/**
 * 在相册内查找显示名命中的已有标签。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param displayName 展示名
 * @param displayNames 多语言展示名
 * @returns 命中的相册标签行或 undefined
 */
function findByDisplayName(
    database: AppDatabase,
    albumId: number,
    displayName: string,
    displayNames: Record<string, string>,
): AlbumTagRow | undefined {
    const keys = new Set(normalizeDisplayKeys(displayName, displayNames))
    if (keys.size === 0) {
        return undefined
    }
    return openAlbumStore(database, albumId)
        .listTags()
        .find((tag) => {
            const parsed = parseDisplayNames(tag.display_names)
            return normalizeDisplayKeys(tag.display_name, parsed).some((key) => keys.has(key))
        })
}

/**
 * 创建或复用相册内标签。
 *
 * @param database 应用数据库
 * @param input 标签参数
 * @returns 标签行
 */
export function createOrGetTag(database: AppDatabase, input: CreateTagInput): TagRow {
    const store = openAlbumStore(database, input.albumId)
    const name = input.name.trim()
    const nameKey = normalizeTagKey(name)
    const now = nowSeconds()
    const existing =
        store.findTagByNameKey(nameKey) ??
        findByDisplayName(
            database,
            input.albumId,
            input.displayName ?? name,
            input.displayNames ?? {},
        )
    if (existing) {
        return toTagRow(database, existing)
    }
    const displayName = (input.displayName ?? name).trim()
    const tagId = store.insertTag({
        name,
        name_key: nameKey,
        display_name: displayName,
        display_names: JSON.stringify(input.displayNames ?? {}),
        color: input.color ?? null,
        created_at: nowSeconds(),
        updated_at: now,
    })
    const created = store.getTag(tagId)
    if (!created) {
        throw new Error('创建标签失败')
    }
    return toTagRow(database, created, 0)
}

/**
 * 设置标签在指定语言下的显示名。
 *
 * @param database 应用数据库
 * @param tagId 标签组合标识（或纯数字配合 albumId）
 * @param language 语言代码
 * @param name 显示名
 * @param albumId 纯数字标识时的相册 ID
 * @returns 更新后的标签行；标签不存在返回 null
 */
/**
 * 公开接口。
 * @public
 */
export function setTagDisplayName(
    database: AppDatabase,
    tagId: string | number,
    language: string,
    name: string,
    albumId?: number,
): TagRow | null {
    const ref = parseTagId(tagId, albumId)
    if (!ref) {
        return null
    }
    const store = openAlbumStore(database, ref.albumId)
    const existing = store.getTag(ref.tagId)
    if (!existing) {
        return null
    }
    const displayNames = parseDisplayNames(existing.display_names)
    displayNames[language] = name.trim()
    store.updateTag(ref.tagId, {
        display_names: JSON.stringify(displayNames),
        updated_at: nowSeconds(),
    })
    const updated = store.getTag(ref.tagId)
    return updated ? toTagRow(database, updated, undefined) : null
}

/**
 * 列出相册内标签（按活动资产数降序）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param options 缓存选项（主线程令牌）
 * @returns 标签行
 */
export function listTags(
    database: AppDatabase,
    albumId: number,
    options?: TagStatsOptions,
): TagRow[] {
    const store = openAlbumStore(database, albumId)
    const counts = readAlbumTagCounts(database, albumId, options)
    return store
        .listTags()
        .map((tag) => toTagRow(database, tag, counts.get(tag.tag_id) ?? 0))
        .sort(
            (left, right) =>
                right.assetCount - left.assetCount || left.nameKey.localeCompare(right.nameKey),
        )
}

/**
 * 按标识读取单个标签（含活动资产计数）。
 *
 * @param database 应用数据库
 * @param id 标签组合标识
 * @param options 缓存选项（主线程令牌）
 * @returns 标签行；不存在时返回 null
 */
export function getGlobalTag(
    database: AppDatabase,
    id: string,
    options?: TagStatsOptions,
): TagRow | null {
    const ref = parseTagId(id)
    if (!ref) {
        return null
    }
    try {
        const store = openAlbumStore(database, ref.albumId)
        const row = store.getTag(ref.tagId)
        if (!row) {
            return null
        }
        const counts = readAlbumTagCounts(database, ref.albumId, options)
        return toTagRow(database, row, counts.get(ref.tagId) ?? 0)
    } catch {
        return null
    }
}

/**
 * 列出全部相册标签并按全局活动资产数排序。
 *
 * @param database 应用数据库
 * @param options 缓存选项（主线程令牌）
 * @returns 标签行
 */
export function listGlobalTags(database: AppDatabase, options?: TagStatsOptions): TagRow[] {
    const now = Date.now()
    const revision = options?.revision
    const signature = `${String(getAlbumRegistryRevision())}|${String(getAlbumStoreRevision())}|${String(getAlbumTagRevision())}|${revision ?? ''}`
    const cached = globalTagsCaches.get(database)
    if (
        cached !== undefined &&
        cached.signature === signature &&
        (revision !== undefined || now - cached.at < globalTagsCacheTtlMs)
    ) {
        return [...cached.tags]
    }
    const tags: TagRow[] = []
    for (const album of listAlbumRecords(database)) {
        try {
            const store = openAlbumStore(database, album.album_id)
            const counts = readAlbumTagCounts(database, album.album_id, options)
            for (const row of store.listTags()) {
                tags.push(toTagRow(database, row, counts.get(row.tag_id) ?? 0))
            }
        } catch {
            // 离线相册的标签库不可读时跳过该册。
        }
    }
    const sorted = tags.sort(
        (left, right) =>
            right.assetCount - left.assetCount || left.nameKey.localeCompare(right.nameKey),
    )
    globalTagsCaches.set(database, { signature, at: now, tags: sorted })
    return [...sorted]
}

/** 全局标签聚合缓存：同一写代次下多次读取（查询、拼音筛选、仪表盘）不再重复聚合。 */
const globalTagsCaches = new WeakMap<
    AppDatabase,
    { readonly signature: string; readonly at: number; readonly tags: TagRow[] }
>()
const globalTagsCacheTtlMs = 1_000

/**
 * 把标签关联到资产。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param tagId 标签标识（可来自其它相册，会按名称在本相册复用/创建）
 * @returns 关联后标签在本相册内的活动资产计数
 */
export function attachTag(
    database: AppDatabase,
    albumId: number,
    assetSeq: number,
    tagId: string | number,
): number {
    const store = openAlbumStore(database, albumId)
    let localTagId: number | null = null
    const ref = parseTagId(tagId, albumId)
    if (ref) {
        if (ref.albumId === albumId) {
            localTagId = store.getTag(ref.tagId) ? ref.tagId : null
        } else {
            try {
                const sourceStore = openAlbumStore(database, ref.albumId)
                const source = sourceStore.getTag(ref.tagId)
                if (source) {
                    const existing = store.findTagByNameKey(source.name_key)
                    localTagId =
                        existing?.tag_id ??
                        store.insertTag({
                            name: source.name,
                            name_key: source.name_key,
                            display_name: source.display_name,
                            display_names: source.display_names,
                            color: source.color,
                            created_at: nowSeconds(),
                            updated_at: nowSeconds(),
                        })
                }
            } catch {
                localTagId = null
            }
        }
    }
    if (localTagId === null) {
        return 0
    }
    store.attachTag(assetSeq, localTagId, nowSeconds())
    return store.countTagFiles(localTagId)
}

/**
 * 解除标签与资产的关联。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param tagId 标签标识
 * @returns 解除后标签在本相册内的活动资产计数
 */
export function detachTag(
    database: AppDatabase,
    albumId: number,
    assetSeq: number,
    tagId: string | number,
): number {
    const store = openAlbumStore(database, albumId)
    const ref = parseTagId(tagId, albumId)
    if (!ref || ref.albumId !== albumId) {
        return 0
    }
    store.detachTag(assetSeq, ref.tagId)
    return store.countTagFiles(ref.tagId)
}

/**
 * 合并标签：把源标签的资产关联迁移到目标标签并删除源标签。
 *
 * 当前实现在同一相册内完整合并；跨相册时只合并同相册内与源标签同名的标签。
 *
 * @param database 应用数据库
 * @param sourceId 源标签标识
 * @param targetId 目标标签标识
 * @returns 合并后目标标签的活动资产计数
 * @throws {RangeError} 源与目标相同或目标不存在时抛出
 */
export function mergeTags(database: AppDatabase, sourceId: string, targetId: string): number {
    if (sourceId === targetId) {
        throw new RangeError('不能合并到自身')
    }
    const source = parseTagId(sourceId)
    const target = parseTagId(targetId)
    if (!source || !target) {
        throw new RangeError('标签不存在')
    }
    const targetStore = openAlbumStore(database, target.albumId)
    if (!targetStore.getTag(target.tagId)) {
        throw new RangeError('目标标签不存在')
    }
    const sourceStore = openAlbumStore(database, source.albumId)
    const sourceRow = sourceStore.getTag(source.tagId)
    if (!sourceRow) {
        throw new RangeError('源标签不存在')
    }
    const albumIds = new Set<number>([source.albumId, target.albumId])
    for (const albumId of albumIds) {
        if (albumId === source.albumId && albumId === target.albumId) {
            targetStore.transaction(() => {
                for (const fileId of sourceStore.listTagFileIds(source.tagId)) {
                    targetStore.attachTag(fileId, target.tagId, nowSeconds())
                }
                sourceStore.deleteTag(source.tagId)
            })
            continue
        }
        if (albumId === source.albumId) {
            sourceStore.transaction(() => {
                for (const fileId of sourceStore.listTagFileIds(source.tagId)) {
                    sourceStore.detachTag(fileId, source.tagId)
                }
            })
            continue
        }
        const store = openAlbumStore(database, albumId)
        const localSource = store.findTagByNameKey(sourceRow.name_key)
        if (localSource) {
            store.transaction(() => {
                for (const fileId of store.listTagFileIds(localSource.tag_id)) {
                    store.attachTag(fileId, target.tagId, nowSeconds())
                }
                store.deleteTag(localSource.tag_id)
            })
        }
    }
    return targetStore.countTagFiles(target.tagId)
}
