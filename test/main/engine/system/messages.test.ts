import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import {
    createSystemMessage,
    deleteSystemMessage,
    listSystemMessages,
    markSystemMessagesRead,
} from '../../../../src/main/system/messages.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('系统消息', () => {
    it('在 0.4.0 的 app.db 上完成创建、分页、标记已读与删除', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-messages-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const first = createSystemMessage(
            database,
            { kind: 'system', level: 'info', title: '第一条', body: '正文' },
            1000,
        )
        const second = createSystemMessage(
            database,
            { kind: 'task', level: 'success', title: '第二条' },
            2000,
        )
        const page = listSystemMessages(database, { limit: 30 })
        expect(page.total).toBe(2)
        expect(page.unread).toBe(2)
        expect(page.items.map((item) => item.id)).toEqual([second.id, first.id])

        const firstPage = listSystemMessages(database, { limit: 1 })
        expect(firstPage.items.map((item) => item.id)).toEqual([second.id])
        expect(firstPage.nextCursor).not.toBeNull()
        const secondPage = listSystemMessages(database, {
            limit: 1,
            cursor: firstPage.nextCursor ?? undefined,
        })
        expect(secondPage.items.map((item) => item.id)).toEqual([first.id])

        const unreadOnly = listSystemMessages(database, { limit: 30, unreadOnly: 'true' })
        expect(unreadOnly.items).toHaveLength(2)
        const marked = markSystemMessagesRead(database, [first.id], undefined, 3000)
        expect(marked).toEqual({ updated: 1, unread: 1 })
        expect(
            listSystemMessages(database, { limit: 30, unreadOnly: 'true' }).items.map(
                (item) => item.id,
            ),
        ).toEqual([second.id])
        expect(deleteSystemMessage(database, second.id)).toBe(true)
        expect(listSystemMessages(database, { limit: 30 }).total).toBe(1)
        expect(deleteSystemMessage(database, second.id)).toBe(false)
    })
})
