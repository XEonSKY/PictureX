/**
 * 系统消息：写入、未读、分页、标记与删除。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/engine/data/database'
import {
    countUnreadMessages,
    createSystemMessage,
    deleteSystemMessage,
    listSystemMessages,
    markSystemMessagesRead,
} from '../../../../src/main/engine/system/messages.ts'

let dataDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

/**
 * 创建临时数据库。
 *
 * @returns 应用数据库
 */
function fixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-messages-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    return db
}

describe('系统消息', () => {
    it('写入后未读、可分页读取并支持全部已读', () => {
        const db = fixture()
        const first = createSystemMessage(
            db,
            {
                kind: 'task',
                level: 'success',
                title: '导入完成',
                body: '共处理 3 项',
                link: 'tasks',
            },
            1000,
        )
        createSystemMessage(db, { kind: 'system', level: 'info', title: '提示' }, 2000)
        expect(countUnreadMessages(db)).toBe(2)

        const page = listSystemMessages(db, { limit: 1 })
        expect(page.items).toHaveLength(1)
        expect(page.items[0]?.title).toBe('提示')
        expect(page.nextCursor).not.toBeNull()
        expect(page.unread).toBe(2)
        expect(page.total).toBe(2)

        const next = listSystemMessages(db, { limit: 1, cursor: page.nextCursor ?? undefined })
        expect(next.items[0]?.id).toBe(first.id)

        const result = markSystemMessagesRead(db, [first.id], undefined, 3000)
        expect(result).toEqual({ updated: 1, unread: 1 })
        expect(
            listSystemMessages(db, { limit: 10 }).items.find((item) => item.id === first.id)?.read,
        ).toBe(true)

        const all = markSystemMessagesRead(db, undefined, true, 4000)
        expect(all.unread).toBe(0)
        expect(listSystemMessages(db, { limit: 10, unreadOnly: 'true' }).items).toHaveLength(0)
    })

    it('删除不存在的消息返回 false，删除后总数减少', () => {
        const db = fixture()
        const message = createSystemMessage(db, { kind: 'task', level: 'info', title: '可删除' })
        expect(deleteSystemMessage(db, 'missing')).toBe(false)
        expect(deleteSystemMessage(db, message.id)).toBe(true)
        expect(listSystemMessages(db, { limit: 10 }).total).toBe(0)
    })
})
