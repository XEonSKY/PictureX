import { join } from 'node:path'
import { AppError } from '@picturex/contracts'
export { escapeLike } from '@picturex/core/utils'
import type { AppDatabase } from '@picturex/core/db'

/** 示例数据的机器 ID 前缀。 */
const sampleMachineId = '00000001'

/** 全库图库游标版本前缀：`seq` 只在相册内唯一，v2 起把相册 ID 一并写进排序键。 */
export const LIBRARY_CURSOR_VERSION = 'v2'

/** 相册列表排序键。 */
export type AlbumSortKey = 'updated' | 'name' | 'created' | 'assets'

/**
 * 解码 keyset 游标。
 *
 * @param cursor 游标字符串，格式为 `时间:键`
 * @returns 时间与键；格式非法返回 null
 */
export function decodeCursor(cursor: string): { time: number; key: string } | null {
    const separator = cursor.indexOf(':')
    if (separator <= 0) {
        return null
    }
    const time = Number(cursor.slice(0, separator))
    const key = cursor.slice(separator + 1)
    if (!Number.isInteger(time) || key.length === 0) {
        return null
    }
    return { time, key }
}

/**
 * 解码全库图库的 keyset 游标。
 *
 * 格式固定为 `v2:排序值:相册ID:序号`；解析失败返回 null，由路由拒绝该请求。
 *
 * @param cursor 游标字符串
 * @returns 排序值、相册 ID 与序号；格式不合法时返回 null
 */
export function decodeLibraryCursor(
    cursor: string,
): { value: number; albumId: string; seq: number } | null {
    const parts = cursor.split(':')
    if (parts.length !== 4 || parts[0] !== LIBRARY_CURSOR_VERSION) {
        return null
    }
    const value = Number(parts[1])
    const albumId = parts[2] ?? ''
    const seq = Number(parts[3])
    if (!Number.isInteger(value) || albumId.length === 0 || !Number.isInteger(seq)) {
        return null
    }
    return { value, albumId, seq }
}

/**
 * 解析相册列表的 keyset 游标。
 *
 * 数值排序沿用 `值:键` 约定；名称排序的排序值是字符串，拼接前先做 URL 编码，
 * 这样名称中的冒号不会破坏解析。两种形式都由本函数与列表返回的 nextCursor 互相配套。
 *
 * @param cursor 游标字符串
 * @param sort 排序键
 * @returns 排序值与相册 ID；格式非法返回 null
 */
export function decodeAlbumCursor(
    cursor: string,
    sort: AlbumSortKey,
): { value: string | number; id: string } | null {
    if (sort === 'name') {
        const separator = cursor.lastIndexOf(':')
        if (separator <= 0 || separator === cursor.length - 1) {
            return null
        }
        try {
            const value = decodeURIComponent(cursor.slice(0, separator))
            return value.length > 0 ? { value, id: cursor.slice(separator + 1) } : null
        } catch {
            return null
        }
    }
    const decoded = decodeCursor(cursor)
    return decoded ? { value: decoded.time, id: decoded.key } : null
}

/**
 * 读取相册根目录绝对路径。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 相册根路径，不存在时返回 null
 */
export function albumRootPathOf(database: AppDatabase, albumId: string): string | null {
    const row = database.prepare('SELECT root_path FROM albums WHERE id = ?').get(albumId) as
        { root_path: string } | undefined
    return row?.root_path && row.root_path.length > 0 ? row.root_path : null
}

/**
 * 读取相册数据目录绝对路径。
 *
 * `data_dir` 为空时回退到相册根下的 `.px`；两者都缺失时返回 null。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 数据目录，解析失败时返回 null
 */
export function albumDataDirOf(database: AppDatabase, albumId: string): string | null {
    const row = database
        .prepare('SELECT root_path, data_dir FROM albums WHERE id = ?')
        .get(albumId) as { root_path: string; data_dir: string } | undefined
    if (!row) {
        return null
    }
    if (row.data_dir.length > 0) {
        return row.data_dir
    }
    return row.root_path.length > 0 ? join(row.root_path, '.px') : null
}

/** 导入重复策略。 */
export type DuplicateMode = 'auto' | 'overwrite' | 'skip' | 'coexist'

/**
 * 校验并归一化导入重复策略。
 *
 * 旧任务负载或外部调用可能带未知取值，一律回落到默认的「自动」。
 *
 * @param value 原始取值
 * @returns 合法的重复策略
 */
export function readDuplicateMode(value: unknown): DuplicateMode {
    return value === 'overwrite' || value === 'skip' || value === 'coexist' ? value : 'auto'
}

/**
 * 解析单选与多选标签参数。
 *
 * 单选的 tagId 保留给旧调用方；多选的 tagIds 用逗号分隔，语义是同时命中（AND）。
 *
 * @param tagId 单选标签 ID
 * @param tagIds 逗号分隔的多选标签 ID
 * @returns 去重后的标签 ID 列表，最多 50 个
 */
export function parseTagIds(tagId: string | undefined, tagIds: string | undefined): string[] {
    const list = [...(tagId ? [tagId] : []), ...(tagIds ? tagIds.split(',') : [])]
        .map((value) => value.trim())
        .filter((value) => value !== '')
    return [...new Set(list)].slice(0, 50)
}

/**
 * 判断字符串是否包含控制字符（0x00–0x1f 与 0x7f）。
 *
 * 单独抽成函数而非常量正则，避免在源码里出现裸控制字符。
 *
 * @param value 待检查文本
 * @returns 是否包含控制字符
 */
function containsControlCharacter(value: string): boolean {
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0
        if (code < 0x20 || code === 0x7f) {
            return true
        }
    }
    return false
}

/**
 * 校验用户提交的文件名/文件名前缀。
 *
 * 单条重命名与批量重命名必须共用同一套约束：路径分隔符会破坏按存储键拼路径的
 * 逻辑，控制字符会污染导出、日志与前端布局，空名在列表里无法辨认。
 *
 * @param value 待校验的名称或前缀
 * @param field 出错时的字段说明，用于错误文案
 * @returns 无
 * @throws {AppError} 名称为空、含路径分隔符或控制字符时抛出 BAD_REQUEST
 */
export function assertValidAssetFilename(value: string, field = '文件名'): void {
    if (value.trim().length === 0) {
        throw new AppError('BAD_REQUEST', `${field}不能为空`)
    }
    if (value.includes('/') || value.includes('\\') || containsControlCharacter(value)) {
        throw new AppError('BAD_REQUEST', `${field}不能包含路径分隔符或控制字符`)
    }
}

/**
 * 写入演示用相册与资产，仅在首次启动且没有数据时执行。
 *
 * @param database 应用数据库
 * @returns 无
 */
export function seedSampleData(database: AppDatabase): void {
    const albumCount = database.prepare('SELECT COUNT(*) AS total FROM albums').get() as {
        total: number
    }
    const now = Date.now()

    database.transaction(() => {
        if (albumCount.total === 0) {
            const insertAlbum = database.prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision,
                    capabilities_json, status, last_opened_at, last_synced_at)
                 VALUES (?, ?, ?, 0, 0, '{}', 'online', ?, ?)`,
            )
            const samples: [string, string][] = [
                ['0a1b2c3d4e5f', '示例相册'],
                ['1a2b3c4d5e6f', '旅行'],
                ['2a3b4c5d6e7f', '收藏'],
            ]
            samples.forEach(([id, name], index) => {
                insertAlbum.run(id, '', name, now - index * 1000, now - index * 1000)
            })
        }

        const assetCount = database.prepare('SELECT COUNT(*) AS total FROM assets').get() as {
            total: number
        }
        if (assetCount.total > 0) {
            return
        }
        const albums = database.prepare('SELECT id FROM albums').all() as { id: string }[]
        const insertAsset = database.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1024, 1600, 1200, ?, ?)`,
        )
        let offset = 0
        for (const album of albums) {
            for (let seq = 1; seq <= 6; seq += 1) {
                offset += 1
                const hex = seq.toString(16).padStart(8, '0')
                const takenAt = now - offset * 1000
                insertAsset.run(
                    album.id,
                    seq,
                    hex,
                    sampleMachineId,
                    `${sampleMachineId}-${album.id}-${hex}`,
                    `0000/${hex}.jpg`,
                    `${hex}.jpg`,
                    takenAt,
                    takenAt,
                )
            }
        }
    })
}
