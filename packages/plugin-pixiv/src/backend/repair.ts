import type { AppDatabase } from '@picturex/core/db'

/** 静默清理结果。 */
export interface PixivRepairResult {
    /** 删除的作品缓存行数 */
    readonly works: number
    /** 同时删除的相册分页关联数 */
    readonly links: number
    /** 保留字段：自动清理不返回任务 ID */
    readonly taskId: string | null
}

/** 清理缺少作者 ID 的 Pixiv 数据选项。 */
export interface PixivRepairOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
}

/**
 * 删除缺少作者 ID 的作品缓存，并连带删除它们的相册分页关联。
 *
 * 早期版本写入收藏资料库时不带作者 ID，作者维度无法归属，只能丢弃后重新同步；
 * 相册里的资产本体**不删除**，`pixiv_authors` 与 `pixiv_tags` 也不受影响。
 * 整个清理在一个事务内完成，作品与关联要么一起删掉，要么都不动。
 *
 * @param options 清理选项
 * @returns 删除的作品数与关联数；taskId 恒为 null，重新同步由调用方负责
 * @throws {Error} 数据库写入失败时抛出（事务回滚，不留下半清理状态）
 */
export function repairPixivData(options: PixivRepairOptions): PixivRepairResult {
    const { database } = options
    return database.transaction((): PixivRepairResult => {
        // 先取出待删作品 ID：关联表按 illust_id 删除，必须在作品行消失之前定位，
        // 否则子查询会命中不到任何行。
        const targets = database
            .prepare("SELECT id FROM pixiv_illusts WHERE user_id IS NULL OR user_id = ''")
            .all() as unknown as { id: string }[]
        if (targets.length === 0) {
            return { works: 0, links: 0, taskId: null }
        }
        const illustIds = targets.map((row) => row.id)
        const placeholders = illustIds.map(() => '?').join(', ')
        const removedLinks = database
            .prepare(`DELETE FROM pixiv_links WHERE illust_id IN (${placeholders})`)
            .run(...illustIds)
        const removedWorks = database
            .prepare(`DELETE FROM pixiv_illusts WHERE id IN (${placeholders})`)
            .run(...illustIds)
        return {
            works: Number(removedWorks.changes),
            links: Number(removedLinks.changes),
            taskId: null,
        }
    })
}
