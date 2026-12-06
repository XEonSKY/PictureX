import { randomBytes } from 'node:crypto'
import type { AppDatabase } from '@picturex/core/db'
import { normalizeTagKey, normalizeTagStore } from '@picturex/core/tags'
import { compareHlc, decodeHlc, type Hlc, type HlcTuple } from './hlc'
import type { JournalRecordInput } from './journal'

/** 合并结果。 */
export interface MergeResult {
    /** 实际应用的记录数 */
    readonly applied: number
    /** 因旧于本地时钟而跳过的记录数 */
    readonly skipped: number
    /** 写入的冲突记录数 */
    readonly conflicts: number
    /** 无法识别而忽略的记录数 */
    readonly ignored: number
}

/** 合并参数。 */
export interface MergeOptions {
    /** 当前时间，便于测试 */
    now?: number
}

/** 资产字段时钟允许的字段。 */
const assetFieldWhitelist = new Set(['favorite', 'rating', 'description'])

/**
 * 把实体键路径序列化为稳定字符串。
 *
 * @param key 键路径
 * @returns 序列化键
 */
function entityKeyOf(key: readonly string[]): string {
    return JSON.stringify(key)
}

/**
 * 读取字段时钟。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param entity 实体名
 * @param key 键路径
 * @param field 字段名
 * @returns 已存储的 HLC，缺失返回 null
 */
function readFieldClock(
    database: AppDatabase,
    albumId: string,
    entity: string,
    key: string,
    field: string,
): Hlc | null {
    const row = database
        .prepare(
            `SELECT wall, counter, device FROM field_clocks
             WHERE album_id = ? AND entity = ? AND entity_key = ? AND field = ?`,
        )
        .get(albumId, entity, key, field) as
        { wall: number; counter: number; device: string } | undefined
    return row ? { wall: row.wall, counter: row.counter, device: row.device } : null
}

/**
 * 写入字段时钟。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param entity 实体名
 * @param key 键路径
 * @param field 字段名
 * @param hlc 记录时钟
 * @returns 无
 */
function writeFieldClock(
    database: AppDatabase,
    albumId: string,
    entity: string,
    key: string,
    field: string,
    hlc: Hlc,
): void {
    database
        .prepare(
            `INSERT INTO field_clocks (album_id, entity, entity_key, field, wall, counter, device)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (album_id, entity, entity_key, field) DO UPDATE SET
                 wall = excluded.wall, counter = excluded.counter, device = excluded.device`,
        )
        .run(albumId, entity, key, field, hlc.wall, hlc.counter, hlc.device)
}

/**
 * 判断记录是否应覆盖已有时钟。
 *
 * @param incoming 记录时钟
 * @param existing 已有时钟
 * @returns 是否更新
 */
function isNewer(incoming: Hlc, existing: Hlc | null): boolean {
    return existing === null || compareHlc(incoming, existing) > 0
}

/**
 * 读取资产墓碑。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqHex 资产序号十六进制
 * @returns 墓碑时钟，不存在返回 null
 */
function readTombstone(database: AppDatabase, albumId: string, seqHex: string): Hlc | null {
    const row = database
        .prepare(
            `SELECT wall, counter, device FROM tombstones
             WHERE album_id = ? AND entity = 'asset' AND entity_key = ?`,
        )
        .get(albumId, seqHex) as { wall: number; counter: number; device: string } | undefined
    return row ? { wall: row.wall, counter: row.counter, device: row.device } : null
}

/**
 * 写入提交冲突。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param entity 实体名
 * @param key 键路径
 * @param local 本地快照
 * @param remote 远端记录
 * @param now 当前时间
 * @returns 无
 */
function recordConflict(
    database: AppDatabase,
    albumId: string,
    entity: string,
    key: readonly string[],
    local: unknown,
    remote: unknown,
    now: number,
): void {
    database
        .prepare(
            `INSERT INTO conflicts (id, album_id, entity, key, local_json, remote_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            randomBytes(8).toString('hex'),
            albumId,
            entity,
            JSON.stringify(key),
            JSON.stringify(local),
            JSON.stringify(remote),
            now,
        )
}

/**
 * 判断同一条冲突是否已经登记过。
 *
 * 冲突按「实体 + 键路径」去重：同一远端标签的重复日志不该刷出一堆相同冲突。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param entity 实体名
 * @param keyText 序列化后的键路径
 * @returns 是否已登记
 */
function hasConflict(
    database: AppDatabase,
    albumId: string,
    entity: string,
    keyText: string,
): boolean {
    return (
        database
            .prepare('SELECT 1 AS hit FROM conflicts WHERE album_id = ? AND entity = ? AND key = ?')
            .get(albumId, entity, keyText) !== undefined
    )
}

/**
 * 合并资产字段。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param key 键路径 `[albumId, seqHex, field]`
 * @param value 新值
 * @param hlc 记录时钟
 * @returns 是否应用
 */
function mergeAssetField(
    database: AppDatabase,
    albumId: string,
    key: readonly string[],
    value: unknown,
    hlc: Hlc,
): boolean {
    const [, seqHex, field] = key
    if (!seqHex || !field || !assetFieldWhitelist.has(field)) {
        return false
    }
    if (readTombstone(database, albumId, seqHex)) {
        return false
    }
    const seq = Number.parseInt(seqHex, 16)
    const row = database
        .prepare('SELECT meta_json FROM assets WHERE album_id = ? AND seq = ?')
        .get(albumId, seq) as { meta_json: string } | undefined
    if (!row) {
        return false
    }
    if (!isNewer(hlc, readFieldClock(database, albumId, 'asset_field', entityKeyOf(key), field))) {
        return false
    }

    if (field === 'favorite') {
        database
            .prepare('UPDATE assets SET favorite = ? WHERE album_id = ? AND seq = ?')
            .run(value === true || value === 1 ? 1 : 0, albumId, seq)
    } else {
        /**
         * 解析资产元信息；损坏时按空对象处理，避免单行坏数据中断整批合并。
         *
         * @returns 元信息对象
         */
        const meta = ((): Record<string, unknown> => {
            try {
                const parsed: unknown = JSON.parse(row.meta_json)
                return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
                    ? (parsed as Record<string, unknown>)
                    : {}
            } catch {
                return {}
            }
        })()
        meta[field] = value
        database
            .prepare('UPDATE assets SET meta_json = ? WHERE album_id = ? AND seq = ?')
            .run(JSON.stringify(meta), albumId, seq)
    }
    writeFieldClock(database, albumId, 'asset_field', entityKeyOf(key), field, hlc)
    return true
}

/**
 * 合并资产标签关联。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param key 键路径 `[albumId, seqHex, tagId]`
 * @param present 是否存在
 * @param hlc 记录时钟
 * @param now 当前时间
 * @param dirtyTags 本批内被改动过的标签集合，批末统一重算计数
 * @returns 是否应用
 */
function mergeAssetTag(
    database: AppDatabase,
    albumId: string,
    key: readonly string[],
    present: boolean,
    hlc: Hlc,
    now: number,
    dirtyTags: Set<string>,
    tagAliases: ReadonlyMap<string, string>,
): boolean {
    const [, seqHex, remoteTagId] = key
    if (!seqHex || !remoteTagId) {
        return false
    }
    if (readTombstone(database, albumId, seqHex)) {
        return false
    }
    // 同名标签在远端是另一个 ID 时，按本地保留的 ID 落库，避免指向不存在的标签。
    const tagId = tagAliases.get(remoteTagId) ?? remoteTagId
    const seq = Number.parseInt(seqHex, 16)
    const keyText = entityKeyOf(key)
    if (!isNewer(hlc, readFieldClock(database, albumId, 'asset_tag', keyText, 'present'))) {
        return false
    }
    if (present) {
        // 标签定义可能还没到（或远端从未写过），此时不建立关联：
        // 悬空 asset_tags 会让计数虚高、JOIN 查不到，比暂时丢一条关联更难修。
        if (!tagExists(database, albumId, tagId)) {
            return false
        }
        database
            .prepare(
                `INSERT OR IGNORE INTO asset_tags (album_id, asset_seq, tag_id, created_at)
                 VALUES (?, ?, ?, ?)`,
            )
            .run(albumId, seq, tagId, now)
    } else {
        database
            .prepare('DELETE FROM asset_tags WHERE album_id = ? AND asset_seq = ? AND tag_id = ?')
            .run(albumId, seq, tagId)
    }
    dirtyTags.add(tagId)
    writeFieldClock(database, albumId, 'asset_tag', keyText, 'present', hlc)
    return true
}

/**
 * 判断标签在本地是否存在（相册缓存或全局表）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param tagId 标签 ID
 * @returns 是否存在
 */
function tagExists(database: AppDatabase, albumId: string, tagId: string): boolean {
    const albumRow = database
        .prepare('SELECT 1 AS hit FROM tags WHERE album_id = ? AND id = ?')
        .get(albumId, tagId)
    if (albumRow) {
        return true
    }
    return (
        database.prepare('SELECT 1 AS hit FROM global_tags WHERE id = ?').get(tagId) !== undefined
    )
}

/**
 * 合并标签定义。
 *
 * 同名标签按 HLC 最早保留，后来者写入冲突记录，并登记「远端 ID → 本地 ID」映射，
 * 让同一批里的关联记录落到本地标签上。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param key 键路径 `[albumId, tagId]`
 * @param fields 标签字段
 * @param hlc 记录时钟
 * @param now 当前时间
 * @returns 是否应用、冲突数与「远端 ID → 本地 ID」映射
 */
function mergeTag(
    database: AppDatabase,
    albumId: string,
    key: readonly string[],
    fields: Record<string, unknown>,
    hlc: Hlc,
    now: number,
): { applied: boolean; conflicts: number; alias: { remoteId: string; localId: string } | null } {
    const [, tagId] = key
    const name = typeof fields.name === 'string' ? fields.name.trim() : ''
    if (!tagId || name.length === 0) {
        return { applied: false, conflicts: 0, alias: null }
    }
    const nameKey = normalizeTagKey(name)
    const existing = database
        .prepare('SELECT id, created_at FROM tags WHERE album_id = ? AND name_key = ?')
        .get(albumId, nameKey) as { id: string; created_at: number } | undefined
    if (existing && existing.id !== tagId) {
        // 同名不同 ID：保留本地标签，冲突只登记一次（按字段时钟判重），
        // 后续关联记录通过 alias 映射到本地 ID。
        const keyText = entityKeyOf(key)
        let recorded = 0
        if (!hasConflict(database, albumId, 'tag', keyText)) {
            recordConflict(database, albumId, 'tag', key, existing, fields, now)
            recorded = 1
        }
        if (isNewer(hlc, readFieldClock(database, albumId, 'tag', keyText, 'name'))) {
            writeFieldClock(database, albumId, 'tag', keyText, 'name', hlc)
        }
        return {
            applied: false,
            conflicts: recorded,
            alias: { remoteId: tagId, localId: existing.id },
        }
    }
    if (existing) {
        if (!isNewer(hlc, readFieldClock(database, albumId, 'tag', entityKeyOf(key), 'name'))) {
            return { applied: false, conflicts: 0, alias: null }
        }
        database
            .prepare(
                `UPDATE tags SET display_name = ?, origin = ?, color = ?, updated_at = ?
                 WHERE album_id = ? AND id = ?`,
            )
            .run(
                typeof fields.displayName === 'string' ? fields.displayName : name,
                typeof fields.origin === 'string' ? fields.origin : 'local',
                typeof fields.color === 'string' ? fields.color : null,
                now,
                albumId,
                tagId,
            )
    } else {
        database
            .prepare(
                `INSERT INTO tags (album_id, id, name, name_key, display_name, display_names,
                    origin, color, asset_count, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 0, ?, ?)`,
            )
            .run(
                albumId,
                tagId,
                name,
                nameKey,
                typeof fields.displayName === 'string' ? fields.displayName : name,
                typeof fields.origin === 'string' ? fields.origin : 'local',
                typeof fields.color === 'string' ? fields.color : null,
                now,
                now,
            )
    }
    writeFieldClock(database, albumId, 'tag', entityKeyOf(key), 'name', hlc)
    return { applied: true, conflicts: 0, alias: null }
}

/**
 * 应用资产墓碑。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param key 键路径 `[albumId, seqHex]`
 * @param hlc 记录时钟
 * @returns 是否应用
 */
function mergeAssetTombstone(
    database: AppDatabase,
    albumId: string,
    key: readonly string[],
    hlc: Hlc,
): boolean {
    const [, seqHex] = key
    if (!seqHex) {
        return false
    }
    const existing = readTombstone(database, albumId, seqHex)
    if (existing && compareHlc(hlc, existing) <= 0) {
        return false
    }
    // 较早批次的恢复记录可能已经落库并清掉了墓碑，这里必须回看恢复时钟：
    // 否则迟到的旧删除记录会把已经恢复的资产再次打进回收站。
    const restoredClock = readFieldClock(
        database,
        albumId,
        'asset_state',
        entityKeyOf(['asset', seqHex]),
        'deleted',
    )
    if (restoredClock && compareHlc(hlc, restoredClock) <= 0) {
        return false
    }
    database
        .prepare(
            `INSERT INTO tombstones (album_id, entity, entity_key, wall, counter, device)
             VALUES (?, 'asset', ?, ?, ?, ?)
             ON CONFLICT (album_id, entity, entity_key) DO UPDATE SET
                 wall = excluded.wall, counter = excluded.counter, device = excluded.device`,
        )
        .run(albumId, seqHex, hlc.wall, hlc.counter, hlc.device)
    database
        .prepare('UPDATE assets SET deleted_at = ? WHERE album_id = ? AND seq = ?')
        .run(hlc.wall, albumId, Number.parseInt(seqHex, 16))
    writeFieldClock(
        database,
        albumId,
        'asset_state',
        entityKeyOf(['asset', seqHex]),
        'deleted',
        hlc,
    )
    return true
}

/**
 * 应用资产恢复：较新的恢复记录清除墓碑并把资产移出回收站。
 *
 * 墓碑早于恢复时保留恢复结果；恢复早于墓碑时由墓碑继续生效。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param key 键路径 `[albumId, seqHex]`
 * @param hlc 记录时钟
 * @returns 是否应用
 */
function mergeAssetRestore(
    database: AppDatabase,
    albumId: string,
    key: readonly string[],
    hlc: Hlc,
): boolean {
    const [, seqHex] = key
    if (!seqHex) {
        return false
    }
    const existing = readTombstone(database, albumId, seqHex)
    if (existing && compareHlc(hlc, existing) <= 0) {
        return false
    }
    const restored = database
        .prepare('UPDATE assets SET deleted_at = NULL WHERE album_id = ? AND seq = ?')
        .run(albumId, Number.parseInt(seqHex, 16))
    if (Number(restored.changes) === 0) {
        return false
    }
    if (existing) {
        database
            .prepare(
                "DELETE FROM tombstones WHERE album_id = ? AND entity = 'asset' AND entity_key = ?",
            )
            .run(albumId, seqHex)
    }
    // 记住恢复时钟，之后才到的旧删除记录（可能来自另一台设备尚未同步的段）会被挡掉。
    writeFieldClock(
        database,
        albumId,
        'asset_state',
        entityKeyOf(['asset', seqHex]),
        'deleted',
        hlc,
    )
    return true
}

/**
 * 按 HLC 顺序应用日志记录，实现字段级最后写入优先。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param records 日志记录
 * @param options 合并参数
 * @returns 合并结果
 * @throws {TypeError} 记录 HLC 非法时抛出
 */
export function applyJournalRecords(
    database: AppDatabase,
    albumId: string,
    records: readonly JournalRecordInput[],
    options: MergeOptions = {},
): MergeResult {
    const now = options.now ?? Date.now()
    let ignored = 0
    // HLC 无法解析的记录在排序前就剔除，否则一条坏数据会让整批同步直接抛错。
    const sorted: { record: JournalRecordInput; hlc: Hlc }[] = []
    for (const record of records) {
        try {
            sorted.push({ record, hlc: decodeHlc(record.hlc) })
        } catch {
            ignored += 1
        }
    }
    sorted.sort((left, right) => compareHlc(left.hlc, right.hlc))

    let applied = 0
    let skipped = 0
    let conflicts = 0
    const dirtyTags = new Set<string>()
    /** 同名标签在远端的 ID → 本地保留的 ID；本批关联记录据此落库。 */
    const tagAliases = new Map<string, string>()

    database.transaction(() => {
        // 先合并标签定义：关联记录需要知道目标标签是否存在以及它的本地 ID，
        // 否则会写出指向不存在标签的孤儿关联。
        for (const { record, hlc } of sorted) {
            if (record.entity !== 'tag') {
                continue
            }
            if (record.key[0] !== albumId) {
                ignored += 1
                continue
            }
            try {
                const result = mergeTag(
                    database,
                    albumId,
                    record.key,
                    record.fields ?? {},
                    hlc,
                    now,
                )
                if (result.alias) {
                    tagAliases.set(result.alias.remoteId, result.alias.localId)
                }
                conflicts += result.conflicts
                if (result.applied) {
                    applied += 1
                } else {
                    skipped += 1
                }
            } catch {
                ignored += 1
            }
        }
        for (const { record, hlc } of sorted) {
            if (record.entity === 'tag') {
                continue
            }
            if (record.key[0] !== albumId) {
                ignored += 1
                continue
            }
            try {
                let changed: boolean
                switch (record.entity) {
                    case 'asset':
                    case 'asset_delete':
                        if (record.op === 'delete') {
                            changed = mergeAssetTombstone(database, albumId, record.key, hlc)
                        } else {
                            // 资产本体由相册目录与索引扫描负责，日志只承载元数据与删除；
                            // 非删除记录显式计为 ignored，避免排障时误以为已合并。
                            ignored += 1
                            continue
                        }
                        break
                    case 'asset_field':
                        changed = mergeAssetField(database, albumId, record.key, record.value, hlc)
                        break
                    case 'asset_restore':
                        changed = mergeAssetRestore(database, albumId, record.key, hlc)
                        break
                    case 'asset_tag':
                        changed = mergeAssetTag(
                            database,
                            albumId,
                            record.key,
                            record.op !== 'delete' &&
                                (record.value === true || record.fields?.present === true),
                            hlc,
                            now,
                            dirtyTags,
                            tagAliases,
                        )
                        break
                    default:
                        ignored += 1
                        continue
                }
                if (changed) {
                    applied += 1
                } else {
                    skipped += 1
                }
            } catch {
                // 单条记录损坏（HLC、JSON、字段类型）只跳过该条，不能拖垮整批同步。
                ignored += 1
            }
        }
        // 历史批次可能已经写下指向不存在标签的关联，批末统一清理，防止计数继续虚高。
        database
            .prepare(
                `DELETE FROM asset_tags
                 WHERE album_id = ?
                   AND tag_id NOT IN (SELECT id FROM global_tags)
                   AND tag_id NOT IN (SELECT id FROM tags WHERE album_id = ?)`,
            )
            .run(albumId, albumId)
        database
            .prepare('DELETE FROM tag_counts WHERE tag_id NOT IN (SELECT id FROM global_tags)')
            .run()
        database
            .prepare(
                'DELETE FROM tag_album_counts WHERE tag_id NOT IN (SELECT id FROM global_tags)',
            )
            .run()
        // 标签计数在批末统一重算，避免每条关联一次全表 COUNT。
        const recount = database.prepare(
            `UPDATE tags SET asset_count = (
                 SELECT COUNT(*) FROM asset_tags
                 WHERE album_id = ? AND tag_id = ?
             ), updated_at = ?
             WHERE album_id = ? AND id = ?`,
        )
        for (const tagId of dirtyTags) {
            recount.run(albumId, tagId, now, albumId, tagId)
        }
        // 远端标签可能带着别的相册的 ID，合并后统一到全局表并重建缓存。
        normalizeTagStore(database, now)
    })

    return { applied, skipped, conflicts, ignored }
}

/**
 * 生成标签关联日志记录。
 *
 * @param albumId 相册 ID
 * @param seqHex 资产序号十六进制
 * @param tagId 标签 ID
 * @param present 是否保留关联
 * @param hlc 记录时钟
 * @returns 日志记录
 */
export function assetTagRecord(
    albumId: string,
    seqHex: string,
    tagId: string,
    present: boolean,
    hlc: HlcTuple,
): JournalRecordInput {
    return { hlc, op: 'set', entity: 'asset_tag', key: [albumId, seqHex, tagId], value: present }
}

/**
 * 生成资产字段日志记录。
 *
 * @param albumId 相册 ID
 * @param seqHex 资产序号十六进制
 * @param field 字段名
 * @param value 新值
 * @param hlc 记录时钟
 * @returns 日志记录
 */
export function assetFieldRecord(
    albumId: string,
    seqHex: string,
    field: string,
    value: unknown,
    hlc: HlcTuple,
): JournalRecordInput {
    return { hlc, op: 'set', entity: 'asset_field', key: [albumId, seqHex, field], value }
}
