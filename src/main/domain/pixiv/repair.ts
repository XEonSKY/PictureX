import type { AppDatabase } from '../../data/database'

/** kv 中记录空作者 ID 清理已完成的键；旧版遗留修复只需执行一次。 */
const REPAIR_DONE_KEY = 'pixiv_repair_empty_user_v1'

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
 * 判断本地库是否已完成过空作者 ID 清理。
 *
 * 读取 kv 标记而不扫描作品表：调用方在每个作品列表请求都会进来，
 * 不能每次请求都开启写事务做全表扫描；kv 表不存在时按未完成处理。
 *
 * @param database 应用数据库
 * @returns 已执行过清理时返回 true
 */
function isRepairDone(database: AppDatabase): boolean {
    const hasKv =
        database
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
            .get() !== undefined
    if (!hasKv) {
        return false
    }
    const row = database.prepare('SELECT value FROM kv WHERE key = ?').get(REPAIR_DONE_KEY) as
        { value: string | null } | undefined
    return row?.value === '1'
}

/**
 * 写入「空作者 ID 清理已完成」标记。
 *
 * @param database 应用数据库
 * @returns 无
 */
function markRepairDone(database: AppDatabase): void {
    const hasKv =
        database
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
            .get() !== undefined
    if (!hasKv) {
        return
    }
    database.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, '1')").run(REPAIR_DONE_KEY)
}

/**
 * 删除缺少作者 ID 的作品缓存，并连带删除它们的相册分页关联。
 *
 * 早期版本写入收藏资料库时不带作者 ID，作者维度无法归属，只能丢弃后重新同步；
 * `status = 'missing'` 的占位行例外：上游已删除或不可见的作品本来就拿不到作者信息，
 * 并靠着占位链接让相册同步跳过该资产，清掉会让它们重新回到待同步集合，每轮重复请求 404。
 * 相册里的资产本体**不删除**，`pixiv_authors` 与 `pixiv_tags` 也不受影响。
 * 整个清理在一个事务内完成，作品与关联要么一起删掉，要么都不动。
 *
 * 结果按 kv 标记缓存：清理成功后后续调用直接返回零计数，不再开写事务全表扫描。
 *
 * @param options 清理选项
 * @returns 删除的作品数与关联数；taskId 恒为 null，重新同步由调用方负责
 * @throws {Error} 数据库写入失败时抛出（事务回滚，不留下半清理状态）
 */
export function repairPixivData(options: PixivRepairOptions): PixivRepairResult {
    const { database } = options
    if (isRepairDone(database)) {
        return { works: 0, links: 0, taskId: null }
    }
    return database.transaction((): PixivRepairResult => {
        // 先取出待删作品 ID：关联表按 illust_id 删除，必须在作品行消失之前定位，
        // 否则子查询会命中不到任何行。
        const targets = database
            .prepare(
                `SELECT id FROM pixiv_illusts
                 WHERE (user_id IS NULL OR user_id = '') AND status <> 'missing'`,
            )
            .all() as unknown as { id: string }[]
        if (targets.length === 0) {
            markRepairDone(database)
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
        markRepairDone(database)
        return {
            works: Number(removedWorks.changes),
            links: Number(removedLinks.changes),
            taskId: null,
        }
    })
}
