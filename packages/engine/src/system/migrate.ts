import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AppDatabase } from '@picturex/core/db'
import { migrateAlbumPackage, removeLegacyVectorDir } from '@picturex/core/album'

/**
 * 启动期旧数据迁移。
 *
 * 以 0.1.0 为基线，把本机已登记相册的旧布局逐项升级：`album.db` → `index.db`、
 * 序号与计数落位 `index.db.meta`、已删除文件移入回收站、相册根旧向量目录直接删除。
 * 全程幂等，单个相册失败只记日志，不阻断启动。
 */

/** 启动期迁移汇总。 */
export interface LegacyMigrationSummary {
    /** 遍历的相册数 */
    readonly albums: number
    /** 实际执行迁移的相册数 */
    readonly migratedAlbums: number
    /** 由 `album.db` 升级的索引库数 */
    readonly indexDatabases: number
    /** 移入回收站的文件数 */
    readonly trashedFiles: number
    /** 清理掉的旧向量目录数 */
    readonly removedVectorDirs: number
    /** 发生目录扁平化的相册数 */
    readonly flattenedAlbums: number
    /** 迁移失败的相册数 */
    readonly failed: number
}

/** 迁移依赖。 */
export interface LegacyMigrationDeps {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 是否输出 WARN 日志 */
    readonly warn: (message: string, detail?: unknown) => void
}

/** 已登记相册行。 */
interface AlbumRow {
    /** 相册 ID */
    readonly id: string
    /** 相册形态 */
    readonly kind: string
    /** 相册根目录 */
    readonly root_path: string
    /** 相册数据目录 */
    readonly data_dir: string
}

/**
 * 迁移本机全部已登记相册的 0.1.0 数据。
 *
 * 关联与散装相册不移动媒体文件（源目录只读），只迁移数据目录里的库与状态；
 * 相册根不存在时跳过，交给后续「离线」状态处理。
 *
 * @param deps 迁移依赖
 * @returns 迁移汇总
 */
export function migrateLegacyAlbumData(deps: LegacyMigrationDeps): LegacyMigrationSummary {
    const { database, warn } = deps
    const rows = database
        .prepare("SELECT id, kind, root_path, data_dir FROM albums WHERE root_path <> ''")
        .all() as unknown as AlbumRow[]
    let migratedAlbums = 0
    let indexDatabases = 0
    let trashedFiles = 0
    let removedVectorDirs = 0
    let flattenedAlbums = 0
    let failed = 0

    for (const row of rows) {
        const dataDir = row.data_dir.length > 0 ? row.data_dir : join(row.root_path, '.px')
        if (!existsSync(dataDir) && !existsSync(row.root_path)) {
            continue
        }
        try {
            const result = migrateAlbumPackage({
                dataDir,
                // 只有自有相册会移动用户文件；关联相册的源目录只读。
                ...(row.kind === 'owned' ? { mediaRoot: row.root_path } : {}),
            })
            if (result.migrated) {
                migratedAlbums += 1
            }
            if (result.indexDatabase) {
                indexDatabases += 1
            }
            if (result.flattened) {
                flattenedAlbums += 1
            }
            trashedFiles += result.trashedFiles
            if (row.kind === 'owned' && existsSync(row.root_path)) {
                // 向量是可重建数据：旧目录直接删除，不做导入。
                if (removeLegacyVectorDir(dataDir, row.root_path)) {
                    removedVectorDirs += 1
                }
            }
        } catch (error) {
            failed += 1
            warn('Album package migration failed', {
                albumId: row.id,
                message: error instanceof Error ? error.message : String(error),
            })
        }
    }

    return {
        albums: rows.length,
        migratedAlbums,
        indexDatabases,
        trashedFiles,
        removedVectorDirs,
        flattenedAlbums,
        failed,
    }
}
