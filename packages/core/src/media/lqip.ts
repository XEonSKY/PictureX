/**
 * LQIP 持久化（实验性未接线）。
 *
 * 分析任务目前只通过 `saveLqip` 写入 `asset_lqip`，资产查询与媒体协议尚未读取该表；
 * 待契约补充 LQIP 字段后再接线读取。`createLqip` 系列是图片解码失败时的内嵌预览回退，
 * 仅测试覆盖，未进入生产链路。
 */
import type { AppDatabase } from '../database'
import { readPreviewFrame } from './probe/exif'

/** LQIP 记录。 */
export interface LqipRecord {
    /** 预览摘要，通常为内嵌缩略图的 base64 */
    readonly hash: string
    /** 主色，`#rrggbb` */
    readonly color: string
    /** 原始宽 */
    readonly width: number
    /** 原始高 */
    readonly height: number
}

/** 写入 LQIP 参数。 */
export interface CreateLqipOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly assetSeq: number
    /** 媒体文件路径 */
    readonly path: string
    /** 原始宽 */
    readonly width: number
    /** 原始高 */
    readonly height: number
    /** 当前时间 */
    readonly now?: number
}

/**
 * 保存 LQIP 记录。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param record LQIP 记录
 * @param now 当前时间
 * @returns 无
 */
export function saveLqip(
    database: AppDatabase,
    albumId: string,
    assetSeq: number,
    record: LqipRecord,
    now: number = Date.now(),
): void {
    database
        .prepare(
            `INSERT INTO asset_lqip (album_id, asset_seq, hash, color, width, height, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (album_id, asset_seq) DO UPDATE SET
                 hash = excluded.hash, color = excluded.color, width = excluded.width,
                 height = excluded.height, updated_at = excluded.updated_at`,
        )
        .run(albumId, assetSeq, record.hash, record.color, record.width, record.height, now)
}

/**
 * 实验性：从媒体文件生成 LQIP，优先使用内嵌缩略图，否则退化为纯色占位。
 *
 * 当前未接入分析任务，仅测试覆盖。
 *
 * @param path 媒体文件路径
 * @param width 原始宽
 * @param height 原始高
 * @returns LQIP 记录
 */
export function createLqipFromFile(path: string, width: number, height: number): LqipRecord {
    const preview = readPreviewFrame(path)
    if (preview && preview.length > 0) {
        return {
            hash: preview.toString('base64'),
            color: '#808080',
            width,
            height,
        }
    }
    return { hash: '', color: '#808080', width, height }
}

/**
 * 实验性：为资产生成并保存 LQIP。
 *
 * 当前未接入分析任务，仅测试覆盖。
 *
 * @param options 生成参数
 * @returns 写入的 LQIP 记录
 */
export function createLqip(options: CreateLqipOptions): LqipRecord {
    const record = createLqipFromFile(options.path, options.width, options.height)
    saveLqip(options.database, options.albumId, options.assetSeq, record, options.now)
    return record
}
