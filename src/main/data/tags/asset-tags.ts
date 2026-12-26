import type { AppDatabase } from '../database'
import { openAlbumStore } from '../album/album-store'
import {
    attachTag,
    createOrGetTag,
    detachTag,
    listGlobalTags,
    normalizeTagKey,
    parseTagId,
    tagIdOf,
    toTagRow,
    type TagRow,
} from './tags'
import { nowSeconds } from '../util/time'

/**
 * 查询资产已绑定的标签，按名称升序排列。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 该资产的标签行
 */
export function getAssetTags(database: AppDatabase, albumId: number, seq: number): TagRow[] {
    const store = openAlbumStore(database, albumId)
    return store
        .listFileTagIds(seq)
        .map((tagId) => {
            const row = store.getTag(tagId)
            return row ? toTagRow(database, row, store.listTagFileIds(tagId).length) : null
        })
        .filter((row): row is TagRow => row !== null)
        .sort((left, right) => left.nameKey.localeCompare(right.nameKey))
}

/**
 * 列出资产已绑定的标签 ID（组合字符串）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 标签组合标识列表
 */
export function listAssetTagIds(database: AppDatabase, albumId: number, seq: number): string[] {
    return openAlbumStore(database, albumId)
        .listFileTagIds(seq)
        .map((tagId) => tagIdOf(albumId, tagId))
}

/**
 * 把标签名批量解析为相册内标签 ID（组合字符串）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param names 标签名列表
 * @param now 当前时间（毫秒）
 * @returns 去重后的标签标识
 * @throws {RangeError} 标签名称为空时抛出
 */
export function resolveTagIds(
    database: AppDatabase,
    albumId: number,
    names: readonly string[],
    now: number = Date.now(),
): string[] {
    const ids: string[] = []
    const seen = new Set<string>()
    for (const rawName of names) {
        const name = rawName.trim()
        if (name.length === 0) {
            throw new RangeError('标签名不能为空')
        }
        const tag = createOrGetTag(database, { albumId, name, origin: 'local', now })
        if (seen.has(tag.id)) {
            continue
        }
        seen.add(tag.id)
        ids.push(tag.id)
    }
    return ids
}

/**
 * 覆盖式设置资产标签（按标识）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param tagIds 目标标签标识
 * @returns 无
 */
export function applyAssetTagIds(
    database: AppDatabase,
    albumId: number,
    seq: number,
    tagIds: readonly string[],
): void {
    const targetIds = new Set(tagIds)
    const existingIds = new Set(listAssetTagIds(database, albumId, seq))
    for (const tagId of targetIds) {
        if (!existingIds.has(tagId)) {
            attachTag(database, albumId, seq, tagId)
        }
    }
    for (const tagId of existingIds) {
        if (!targetIds.has(tagId)) {
            detachTag(database, albumId, seq, tagId)
        }
    }
}

/**
 * 合并式写入资产标签（按标识）：只新增绑定。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param tagIds 需要新增的标签标识
 * @returns 无
 */
export function mergeAssetTagIds(
    database: AppDatabase,
    albumId: number,
    seq: number,
    tagIds: readonly string[],
): void {
    for (const tagId of tagIds) {
        attachTag(database, albumId, seq, tagId)
    }
}

/**
 * 从资产上移除指定标签（按标识）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param tagIds 要移除的标签标识
 * @returns 无
 */
export function removeAssetTagIds(
    database: AppDatabase,
    albumId: number,
    seq: number,
    tagIds: readonly string[],
): void {
    if (tagIds.length === 0) {
        return
    }
    const target = new Set(tagIds)
    for (const tagId of listAssetTagIds(database, albumId, seq)) {
        if (target.has(tagId)) {
            detachTag(database, albumId, seq, tagId)
        }
    }
}

/**
 * 覆盖式设置资产标签（按名称）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param names 目标标签名
 * @param now 当前时间（毫秒）
 * @returns 设置完成后的标签行
 */
export function applyAssetTags(
    database: AppDatabase,
    albumId: number,
    seq: number,
    names: string[],
    now: number = Date.now(),
): TagRow[] {
    applyAssetTagIds(database, albumId, seq, resolveTagIds(database, albumId, names, now))
    return getAssetTags(database, albumId, seq)
}

/** 相册内重命名标签的结果。 */
export interface AlbumTagRenameResult {
    /** 重命名后本相册使用的标签 */
    readonly tag: TagRow
    /** 改写的资产绑定数 */
    readonly moved: number
    /** 原标签是否被删除 */
    readonly deletedSource: boolean
}

/** 相册内删除标签的结果。 */
export interface AlbumTagDeleteResult {
    /** 被删除的标签 ID */
    readonly id: string
    /** 解除的资产绑定数 */
    readonly removed: number
    /** 标签是否被删除 */
    readonly deleted: boolean
}

/**
 * 在相册内重命名标签：把绑定迁到新标签并删除旧标签。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param tagId 原标签标识
 * @param displayName 新显示名
 * @param now 当前时间（毫秒）
 * @returns 新标签、改写数量与删除标记；标签不存在时返回 null
 * @throws {RangeError} 新标签名为空时抛出
 */
export function renameAlbumTag(
    database: AppDatabase,
    albumId: number,
    tagId: string,
    displayName: string,
    now: number = Date.now(),
): AlbumTagRenameResult | null {
    const ref = parseTagId(tagId, albumId)
    if (!ref || ref.albumId !== albumId) {
        return null
    }
    const store = openAlbumStore(database, albumId)
    const source = store.getTag(ref.tagId)
    if (!source) {
        return null
    }
    const name = displayName.trim()
    if (name.length === 0) {
        throw new RangeError('标签名不能为空')
    }
    if (normalizeTagKey(name) === source.name_key) {
        return { tag: toTagRow(database, source), moved: 0, deletedSource: false }
    }
    return database.transaction(() => {
        const target = createOrGetTag(database, {
            albumId,
            name,
            displayName: name,
            origin: 'local',
            now,
        })
        const targetRef = parseTagId(target.id)
        if (!targetRef) {
            throw new Error('目标标签标识非法')
        }
        let moved = 0
        for (const fileId of store.listTagFileIds(ref.tagId)) {
            if (!store.listFileTagIds(fileId).includes(targetRef.tagId)) {
                store.attachTag(fileId, targetRef.tagId, nowSeconds())
                moved += 1
            }
        }
        store.deleteTag(ref.tagId)
        return { tag: target, moved, deletedSource: true }
    })
}

/**
 * 在相册内删除标签及其全部资产绑定。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param tagId 标签标识
 * @returns 删除结果；标签不存在时返回 null
 */
export function deleteAlbumTag(
    database: AppDatabase,
    albumId: number,
    tagId: string,
): AlbumTagDeleteResult | null {
    const ref = parseTagId(tagId, albumId)
    if (!ref || ref.albumId !== albumId) {
        return null
    }
    const store = openAlbumStore(database, albumId)
    if (!store.getTag(ref.tagId)) {
        return null
    }
    const removed = store.listTagFileIds(ref.tagId).length
    store.deleteTag(ref.tagId)
    return { id: tagId, removed, deleted: true }
}

/**
 * 删除标签及其相册内全部绑定。
 *
 * @param database 应用数据库
 * @param tagId 标签标识
 * @returns 标签存在并删除时返回 true
 */
export function deleteTag(database: AppDatabase, tagId: string): boolean {
    const ref = parseTagId(tagId)
    if (!ref) {
        return false
    }
    try {
        const store = openAlbumStore(database, ref.albumId)
        if (!store.getTag(ref.tagId)) {
            return false
        }
        store.deleteTag(ref.tagId)
        return true
    } catch {
        return false
    }
}

/**
 * 重命名标签显示名。
 *
 * @param database 应用数据库
 * @param tagId 标签标识
 * @param displayName 新显示名
 * @returns 更新后的标签行；标签不存在时返回 null
 */
export function renameTag(
    database: AppDatabase,
    tagId: string,
    displayName: string,
): TagRow | null {
    const ref = parseTagId(tagId)
    if (!ref) {
        return null
    }
    const store = openAlbumStore(database, ref.albumId)
    const existing = store.getTag(ref.tagId)
    if (!existing) {
        return null
    }
    const nextDisplayName = displayName.trim()
    if (nextDisplayName.length > 0) {
        store.updateTag(ref.tagId, {
            display_name: nextDisplayName,
            updated_at: nowSeconds(),
        })
    }
    const updated = store.getTag(ref.tagId)
    return updated ? toTagRow(database, updated) : null
}

/**
 * 按关键字搜索标签（对名称与展示名做大小写不敏感子串匹配）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID；省略时搜索全部相册
 * @param keyword 搜索关键字
 * @param limit 最多返回条数，默认 50
 * @returns 匹配的标签行，按活动资产数降序
 */
/**
 * 公开接口。
 * @public
 */
export function searchTags(
    database: AppDatabase,
    albumId: number | undefined,
    keyword: string,
    limit: number = 50,
): TagRow[] {
    const normalized = keyword.trim().toLowerCase()
    const source =
        albumId === undefined
            ? listGlobalTags(database)
            : (() => {
                  const store = openAlbumStore(database, albumId)
                  return store
                      .listTags()
                      .map((row) =>
                          toTagRow(database, row, store.listTagFileIds(row.tag_id).length),
                      )
              })()
    return source
        .filter(
            (tag) =>
                normalized.length === 0 ||
                tag.name.toLowerCase().includes(normalized) ||
                tag.displayName.toLowerCase().includes(normalized),
        )
        .sort(
            (left, right) =>
                right.assetCount - left.assetCount || left.nameKey.localeCompare(right.nameKey),
        )
        .slice(0, limit)
}
