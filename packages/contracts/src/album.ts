import { z } from 'zod'
import { albumIdSchema } from './schemas'

/**
 * 散装媒体逻辑相册占位根目录。
 *
 * 逻辑相册不绑定任何目录，记录里存的是文件绝对路径；这个伪地址只是相册行上的标记，
 * 引擎与渲染层共用它来判定「这是全局逻辑相册」，不参与任何路径拼接。
 */
export const looseAlbumRootPath = 'px-loose://global'

/** 设备 ID：8 位小写十六进制。 */
export const deviceIdSchema = z.string().regex(/^[0-9a-f]{8}$/, '设备 ID 必须是 8 位十六进制')

/** 已合并日志段。 */
export const includedSegmentSchema = z.object({
    /** 写入设备 */
    device: deviceIdSchema,
    /** 段文件名 */
    file: z.string().min(1),
    /** 段 SHA-256 */
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
})

/** 相册计数。 */
export const albumCountsSchema = z.object({
    assets: z.number().int().nonnegative(),
    tags: z.number().int().nonnegative(),
    pixivLinks: z.number().int().nonnegative(),
})

/** `album.json` 清单。 */
export const albumManifestSchema = z.object({
    /** 12 位相册 ID */
    id: albumIdSchema,
    /** 显示名称 */
    name: z.string().min(1),
    /** 格式版本 */
    formatVersion: z.literal(0),
    /** 已合并修订号 */
    revision: z.number().int().nonnegative().default(0),
    /** 当前快照相对路径 */
    snapshot: z.string().nullable(),
    /** 快照 SHA-256 */
    snapshotSha256: z.string().nullable(),
    /** 已合并日志段 */
    includedSegments: z.array(includedSegmentSchema),
    /** 计数 */
    counts: albumCountsSchema,
    /** 已分配最大资产序号 */
    maxAssetSeq: z.number().int().nonnegative(),
    /** 创建时间（毫秒） */
    createdAt: z.number().int(),
    /** 更新时间（毫秒） */
    updatedAt: z.number().int(),
})

/** 相册清单类型。 */
export type AlbumManifest = z.infer<typeof albumManifestSchema>
