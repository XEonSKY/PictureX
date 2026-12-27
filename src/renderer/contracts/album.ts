import { z } from 'zod'

/**
 * 散装媒体逻辑相册占位根目录。
 *
 * 逻辑相册不绑定任何目录，记录里存的是文件绝对路径；这个伪地址只是相册行上的标记，
 * 引擎与渲染层共用它来判定「这是全局逻辑相册」，不参与任何路径拼接。
 */
export const looseAlbumRootPath = 'px-loose://global'

/** 相册内同步段记录。 */
const albumIncludedSegmentSchema = z.object({
    /** 设备 ID */
    device: z.string(),
    /** 文件名 */
    file: z.string(),
    /** SHA-256 */
    sha256: z.string(),
})

/**
 * `.px/index.json`：相册设置与全部便携元信息。
 *
 * 文件索引仍在同目录的 `index.db`；本文件只保存设置、计数、序号与同步状态。
 * 所有时间字段统一为 Unix 秒级时间戳。
 */
export const albumIndexJsonSchema = z.object({
    /** 本地自增相册 ID（对应 app.db.albums.album_id） */
    album_id: z.number().int().positive(),
    /** 显示名称 */
    name: z.string().min(1),
    /** 格式版本 */
    formatVersion: z.literal(1),
    /** 是否启用 Pixiv 模式 */
    pixivMode: z.boolean().default(false),
    /** 封面文件 ID；未设置时为 null */
    coverFileId: z.number().int().positive().nullable().default(null),
    /** 创建时间（Unix 秒） */
    createdAt: z.number().int(),
    /** 更新时间（Unix 秒） */
    updatedAt: z.number().int(),
    /** 相册修订号 */
    revision: z.number().int().nonnegative().default(0),
    /** 已分配的最大文件 ID */
    maxFileId: z.number().int().nonnegative().default(0),
    /** 计数快照 */
    counts: z
        .object({
            /** 文件数 */
            files: z.number().int().nonnegative(),
            /** 标签数 */
            tags: z.number().int().nonnegative(),
        })
        .default({ files: 0, tags: 0 }),
    /** 序号分配状态 */
    sequence: z
        .object({
            /** 下一个可分配文件 ID */
            next: z.number().int().positive(),
            /** 预分配块大小 */
            blockSize: z.number().int().positive(),
            /** 更新时间（Unix 秒） */
            updatedAt: z.number().int().nonnegative(),
        })
        .default({ next: 1, blockSize: 256, updatedAt: 0 }),
    /** 同步状态 */
    snapshot: z
        .object({
            /** 快照修订号 */
            revision: z.number().int().nonnegative(),
            /** 快照文件名 */
            file: z.string().nullable(),
            /** 快照 SHA-256 */
            sha256: z.string().nullable(),
            /** 快照设备 */
            device: z.string().nullable(),
        })
        .default({ revision: 0, file: null, sha256: null, device: null }),
    /** 已合并的同步段 */
    includedSegments: z.array(albumIncludedSegmentSchema).default([]),
})

/** 相册设置 JSON 类型。 */
export type AlbumIndexJson = z.infer<typeof albumIndexJsonSchema>

/** 相册清单类型（兼容旧命名）。 */
export type AlbumManifest = AlbumIndexJson
