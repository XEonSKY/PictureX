import type { AppDatabase } from '../../data/database'

/** 唯一昵称候选表：昵称下只有一个数字作者 ID 才算可信。 */
const candidateSql = `SELECT user_name AS user_name, MIN(user_id) AS user_id
    FROM pixiv_illusts
    WHERE user_name <> '' AND user_id IS NOT NULL AND user_id <> ''
    GROUP BY user_name
    HAVING COUNT(DISTINCT user_id) = 1`

/** 自动关联作者 ID 的选项。 */
export interface LinkAuthorIdsOptions {
    /** 可选日志接口；仅在确有回填时输出一条信息级日志 */
    readonly logger?: {
        /**
         * 普通日志。
         *
         * @param message 日志文本
         * @param meta 附加信息
         * @returns 无
         */
        info: (message: string, meta?: unknown) => void
    }
}

/** 自动关联结果。 */
export interface LinkAuthorIdsResult {
    /** 本次被回填的作者数（按昵称计，不是作品行数） */
    readonly linked: number
}

/**
 * 按昵称把已缓存作品里的真实作者 ID 回填到缺作者 ID 的历史行。
 *
 * 只在「同一昵称唯一对应一个数字作者 ID」时回填，避免同名不同作者被错误合并；已是数字 ID 的行与空昵称行不动。
 * 一次分组候选表 + 一条 UPDATE，不做逐行循环，天然幂等。linked 按作者计（同一昵称几十行也只算 1）。
 *
 * @param database 应用数据库
 * @param options 选项，可省略
 * @returns 本次回填的作者数
 * @throws {Error} 数据库写入失败时抛出（调用方可按 best-effort 处理）
 */
export function linkAuthorIds(
    database: AppDatabase,
    options: LinkAuthorIdsOptions = {},
): LinkAuthorIdsResult {
    return database.transaction(() => {
        const pending = database
            .prepare(
                `WITH candidates AS (${candidateSql})
                 SELECT COUNT(*) AS authors FROM candidates AS candidate
                 WHERE EXISTS (
                     SELECT 1 FROM pixiv_illusts AS work
                     WHERE work.user_name = candidate.user_name
                       AND (work.user_id IS NULL OR work.user_id = '')
                 )`,
            )
            .get() as { authors: number } | undefined
        const authors = pending?.authors ?? 0
        if (authors === 0) {
            return { linked: 0 }
        }
        // 子查询只引用候选表，逐行命中主键以外的 user_name 比较；候选表最多等于昵称种数，
        // 比「先查回填清单再逐条 UPDATE」少一次往返，也不会按作品数放大写入次数。
        database
            .prepare(
                `WITH candidates AS (${candidateSql})
                 UPDATE pixiv_illusts
                 SET user_id = (
                     SELECT candidate.user_id FROM candidates AS candidate
                     WHERE candidate.user_name = pixiv_illusts.user_name
                 )
                 WHERE (pixiv_illusts.user_id IS NULL OR pixiv_illusts.user_id = '')
                   AND pixiv_illusts.user_name <> ''
                   AND EXISTS (
                       SELECT 1 FROM candidates AS candidate
                       WHERE candidate.user_name = pixiv_illusts.user_name
                   )`,
            )
            .run()
        options.logger?.info('已按昵称自动关联 Pixiv 作者 ID', { authors })
        return { linked: authors }
    })
}
