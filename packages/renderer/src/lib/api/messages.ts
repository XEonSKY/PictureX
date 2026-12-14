import type { MarkMessagesReadResult, SystemMessagePage } from '@picturex/contracts'
import {
    buildPath,
    buildQueryObject,
    deleteSystemMessageRoute,
    listSystemMessagesRoute,
    markMessagesReadRoute,
} from '@picturex/contracts'
import { createRequest, requestData } from './core'

/**
 * 读取系统消息分页。
 *
 * @param options 分页、未读筛选与游标
 * @returns 消息分页与未读数
 */
export function listSystemMessages(
    options: {
        /** 每页条数 */
        limit?: number
        /** 只看未读 */
        unreadOnly?: boolean
        /** 创建时间:ID 游标 */
        cursor?: string
    } = {},
): Promise<SystemMessagePage> {
    // 路径与参数名来自契约；改路由只改契约一处。
    const query = buildQueryObject({
        limit: String(options.limit ?? 30),
        unreadOnly: options.unreadOnly === true ? 'true' : undefined,
        cursor: options.cursor,
    })
    return requestData<SystemMessagePage>(
        createRequest('GET', listSystemMessagesRoute.path, { query }),
    )
}

/**
 * 标记消息已读。
 *
 * @param options 指定 ID 或全部标记
 * @returns 更新条数与最新未读数
 */
export function markSystemMessagesRead(options: {
    /** 消息 ID 列表 */
    ids?: string[]
    /** 全部标记已读 */
    all?: boolean
}): Promise<MarkMessagesReadResult> {
    return requestData<MarkMessagesReadResult>(
        createRequest('POST', markMessagesReadRoute.path, { body: { ...options } }),
    )
}

/**
 * 删除一条系统消息。
 *
 * @param id 消息 ID
 * @returns 被删除的消息 ID
 */
export function deleteSystemMessage(id: string): Promise<{ id: string }> {
    return requestData<{ id: string }>(
        createRequest('DELETE', buildPath(deleteSystemMessageRoute, { messageId: id })),
    )
}
