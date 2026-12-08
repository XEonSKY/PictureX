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

/** `album.json` 清单：只放人类可读设置，索引与同步状态在各自的 SQLite 库里。 */
export const albumManifestSchema = z.object({
    /** 12 位相册 ID */
    id: albumIdSchema,
    /** 显示名称 */
    name: z.string().min(1),
    /** 格式版本 */
    formatVersion: z.literal(0),
    /** 创建时间（毫秒） */
    createdAt: z.number().int(),
    /** 更新时间（毫秒） */
    updatedAt: z.number().int(),
})

/** 相册清单类型。 */
export type AlbumManifest = z.infer<typeof albumManifestSchema>
