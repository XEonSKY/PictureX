import { randomBytes } from 'node:crypto'
import { AppError } from '../../renderer/contracts'
import type {
    SystemMessage,
    SystemMessagePage,
    SystemMessagesQuery,
} from '../../renderer/contracts'
import type { AppDatabase } from '../data/database'
import { fromUnixSeconds, nowSeconds, toUnixSeconds } from '../data/util/time'

/** 单条消息最多保留的正文长度，避免上游错误堆栈把表撑大。 */
const MAX_BODY_LENGTH = 2000

/** 消息表最多保留的条数；超出后从最旧的未读/已读一起清理。 */
const MAX_MESSAGES = 500

/** 消息行。 */
interface MessageRow {
    readonly id: string
    readonly kind: string
    readonly level: string
    readonly title: string
    readonly body: string
    readonly link: string | null
    readonly read_at: number | null
    readonly created_at: number
}

/** 创建消息的输入。 */
export interface CreateSystemMessageInput {
    /** 分类：任务、系统或更新 */
    readonly kind: SystemMessage['kind']
    /** 级别 */
    readonly level: SystemMessage['level']
    /** 标题 */
    readonly title: string
    /** 正文，省略为空 */
    readonly body?: string
    /** 点击后跳转的视图；没有跳转时为 null */
    readonly link?: string | null
}

/**
 * 把数据库行映射成消息。
 *
 * @param row 原始行
 * @returns 消息
 */
function toMessage(row: MessageRow): SystemMessage {
    return {
        id: row.id,
        kind: row.kind === 'task' || row.kind === 'update' ? row.kind : 'system',
        level:
            row.level === 'success' || row.level === 'warning' || row.level === 'error'
                ? row.level
                : 'info',
        title: row.title,
        body: row.body,
        link: row.link,
        read: row.read_at !== null,
        createdAt: fromUnixSeconds(row.created_at),
        readAt: row.read_at === null ? null : fromUnixSeconds(row.read_at),
    }
}

/**
 * 写入一条系统消息，并按上限裁剪旧记录。
 *
 * @param database 应用数据库
 * @param input 消息内容
 * @param now 注入时钟，默认当前时间
 * @returns 写入后的消息
 */
export function createSystemMessage(
    database: AppDatabase,
    input: CreateSystemMessageInput,
    now = nowSeconds(),
): SystemMessage {
    const stored = toUnixSeconds(now)
    const id = randomBytes(8).toString('hex')
    const body = (input.body ?? '').slice(0, MAX_BODY_LENGTH)
    database
        .prepare(
            `INSERT INTO system_messages (message_id, kind, level, title, body, link, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            id,
            input.kind,
            input.level,
            input.title.slice(0, 200),
            body,
            input.link ?? null,
            stored,
        )
    // 只保留最近 N 条：消息是提示，不是审计日志，不能让表无限增长。
    database
        .prepare(
            `DELETE FROM system_messages
             WHERE message_id IN (
                 SELECT message_id FROM system_messages
                 ORDER BY created_at DESC, message_id DESC
                 LIMIT -1 OFFSET ?
             )`,
        )
        .run(MAX_MESSAGES)
    return {
        id,
        kind: input.kind,
        level: input.level,
        title: input.title.slice(0, 200),
        body,
        link: input.link ?? null,
        read: false,
        createdAt: fromUnixSeconds(stored),
        readAt: null,
    }
}

/**
 * 读取未读消息数。
 *
 * @param database 应用数据库
 * @returns 未读数
 */
export function countUnreadMessages(database: AppDatabase): number {
    const row = database
        .prepare('SELECT COUNT(*) AS total FROM system_messages WHERE read_at IS NULL')
        .get() as { total: number } | undefined
    return row?.total ?? 0
}

/**
 * 分页读取系统消息。
 *
 * @param database 应用数据库
 * @param query 分页与筛选条件
 * @returns 消息分页与未读数
 */
export function listSystemMessages(
    database: AppDatabase,
    query: SystemMessagesQuery,
): SystemMessagePage {
    const conditions: string[] = []
    const params: (string | number)[] = []
    if (query.unreadOnly === 'true') {
        conditions.push('read_at IS NULL')
    }
    if (query.cursor) {
        const separator = query.cursor.lastIndexOf(':')
        const createdAt = Number(query.cursor.slice(0, separator))
        const id = query.cursor.slice(separator + 1)
        if (separator <= 0 || !Number.isFinite(createdAt) || id === '') {
            // 游标非法直接拒绝，而不是静默回第一页造成无限重复拉取（ENG-25）。
            throw new AppError('BAD_REQUEST', '消息游标格式不合法')
        } else {
            conditions.push('(created_at < ? OR (created_at = ? AND message_id < ?))')
            params.push(createdAt, createdAt, id)
        }
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = database
        .prepare(
            `SELECT message_id AS id, kind, level, title, body, link, read_at, created_at
             FROM system_messages ${where}
             ORDER BY created_at DESC, message_id DESC
             LIMIT ?`,
        )
        .all(...params, query.limit + 1) as unknown as MessageRow[]
    const page = rows.slice(0, query.limit)
    const last = page.at(-1)
    const totalRow = database.prepare('SELECT COUNT(*) AS total FROM system_messages').get() as
        { total: number } | undefined
    return {
        items: page.map(toMessage),
        nextCursor:
            rows.length > query.limit && last ? `${String(last.created_at)}:${last.id}` : null,
        unread: countUnreadMessages(database),
        total: totalRow?.total ?? 0,
    }
}

/**
 * 标记消息已读。
 *
 * @param database 应用数据库
 * @param ids 目标消息 ID；省略时要求 all 为 true
 * @param all 是否全部标记
 * @param now 注入时钟
 * @returns 更新条数与最新未读数
 */
export function markSystemMessagesRead(
    database: AppDatabase,
    ids: readonly string[] | undefined,
    all: boolean | undefined,
    now = nowSeconds(),
): { updated: number; unread: number } {
    const stored = toUnixSeconds(now)
    let result: { changes: number }
    if (all === true) {
        result = database
            .prepare('UPDATE system_messages SET read_at = ? WHERE read_at IS NULL')
            .run(stored) as { changes: number }
    } else if (ids && ids.length > 0) {
        const placeholders = ids.map(() => '?').join(', ')
        result = database
            .prepare(
                `UPDATE system_messages SET read_at = ?
                 WHERE read_at IS NULL AND message_id IN (${placeholders})`,
            )
            .run(stored, ...ids) as { changes: number }
    } else {
        result = { changes: 0 }
    }
    return { updated: Number(result.changes), unread: countUnreadMessages(database) }
}

/**
 * 删除一条系统消息。
 *
 * @param database 应用数据库
 * @param id 消息 ID
 * @returns 是否真的删除了
 */
export function deleteSystemMessage(database: AppDatabase, id: string): boolean {
    const result = database.prepare('DELETE FROM system_messages WHERE message_id = ?').run(id) as {
        changes: number
    }
    return Number(result.changes) > 0
}
