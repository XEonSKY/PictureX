import { AppError } from '../../../renderer/contracts'

/** 仅本地作者键前缀：`name:<昵称>`。 */
const LOCAL_AUTHOR_KEY_PREFIX = 'name:'

/**
 * 判断作者键是否带上游作者 ID。
 *
 * 只有纯数字键才有 Pixiv 在线能力；历史数据缺 `user_id` 的作者用
 * `name:<昵称>` 作键，只能查看本地作品。
 *
 * @param key 作者键
 * @returns 键为纯数字时返回 true
 */
export function isOnlineAuthorKey(key: string): boolean {
    return /^\d+$/.test(key)
}

/**
 * 取仅本地作者键里的昵称。
 *
 * @param key 作者键
 * @returns 昵称；键不是 `name:<昵称>` 形式时返回 null
 */
export function localAuthorName(key: string): string | null {
    return key.startsWith(LOCAL_AUTHOR_KEY_PREFIX)
        ? key.slice(LOCAL_AUTHOR_KEY_PREFIX.length)
        : null
}

/**
 * 要求作者键带上游作者 ID。
 *
 * 仅本地作者没有可用的 Pixiv 作者 ID，在线资料、关注与在线作品都无从请求；
 * 这里提前拦截，避免拿假键发出上游请求。
 *
 * @param key 作者键
 * @returns 无
 * @throws {AppError} 键不是纯数字作者 ID 时抛出 BAD_REQUEST
 */
export function assertOnlineAuthorKey(key: string): void {
    if (!isOnlineAuthorKey(key)) {
        throw new AppError('BAD_REQUEST', '该作者缺少 Pixiv 作者 ID，只能查看本地作品')
    }
}

/**
 * 构造作者键的 SQL 表达式。
 *
 * 有 `user_id` 的作品用作者 ID 作键；缺 `user_id` 的历史数据按最近昵称聚合成
 * `name:<昵称>`，这样离线也能把同一作者的本地作品串成一条。
 *
 * @param prefix 列所属的表别名前缀，例如 `w.`；直接查本表时传空串
 * @returns 作者键 SQL 表达式
 */
export function authorKeySql(prefix: string): string {
    return `CASE WHEN ${prefix}user_id IS NOT NULL AND ${prefix}user_id <> '' THEN ${prefix}user_id ELSE '${LOCAL_AUTHOR_KEY_PREFIX}' || ${prefix}user_name END`
}

/**
 * 按作者键构造过滤条件。
 *
 * 数字键匹配 `user_id`；`name:<昵称>` 键匹配作者 ID 为空且昵称相同的行，
 * 与作者聚合的分组口径保持一致。
 *
 * @param prefix 列所属的表别名前缀
 * @param key 作者键
 * @returns SQL 条件与绑定参数
 */
export function authorKeyFilter(
    prefix: string,
    key: string,
): { readonly clause: string; readonly params: readonly string[] } {
    if (isOnlineAuthorKey(key)) {
        return { clause: `${prefix}user_id = ?`, params: [key] }
    }
    return {
        clause: `(${prefix}user_id IS NULL OR ${prefix}user_id = '') AND ${prefix}user_name = ?`,
        params: [localAuthorName(key) ?? key],
    }
}
