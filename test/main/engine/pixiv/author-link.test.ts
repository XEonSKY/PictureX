import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { linkAuthorIds } from '../../../../src/main/engine/pixiv/author-link.ts'

let dataDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时数据目录与应用数据库。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-author-link-'))
    database = openAppDatabase(join(dataDir, 'app.db'))
    return database
}

/**
 * 插入一件作品缓存。
 *
 * @param db 应用数据库
 * @param id 插画 ID
 * @param userName 作者昵称
 * @param userId 作者 ID；缺作者 ID 时传 null
 * @returns 无
 */
function insertWork(db: AppDatabase, id: string, userName: string, userId: string | null): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, updated_at)
         VALUES (?, ?, ?, ?, 1, 1000)`,
    ).run(id, `作品 ${id}`, userName, userId)
}

/**
 * 读取作品的作者 ID。
 *
 * @param db 应用数据库
 * @param id 插画 ID
 * @returns 作者 ID
 */
function readUserId(db: AppDatabase, id: string): string | null {
    const row = db.prepare('SELECT user_id FROM pixiv_illusts WHERE id = ?').get(id) as
        { user_id: string | null } | undefined
    return row?.user_id ?? null
}

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

describe('按昵称自动关联作者 ID', () => {
    it('昵称唯一对应一个作者 ID 时回填空行，按作者计数', () => {
        const db = createFixture()
        insertWork(db, '1', '画师甲', '77')
        insertWork(db, '2', '画师甲', null)
        insertWork(db, '3', '画师甲', '')
        insertWork(db, '4', '画师乙', null)

        const result = linkAuthorIds(db)

        expect(result.linked).toBe(1)
        expect(readUserId(db, '2')).toBe('77')
        expect(readUserId(db, '3')).toBe('77')
        // 没有真实 ID 可参照的昵称不动。
        expect(readUserId(db, '4')).toBeNull()
    })

    it('同名对应多个作者 ID 时不回填', () => {
        const db = createFixture()
        insertWork(db, '1', '重名画师', '77')
        insertWork(db, '2', '重名画师', '88')
        insertWork(db, '3', '重名画师', null)

        expect(linkAuthorIds(db).linked).toBe(0)
        expect(readUserId(db, '3')).toBeNull()
    })

    it('已经是数字 ID 的行与空昵称行都不动', () => {
        const db = createFixture()
        insertWork(db, '1', '画师甲', '77')
        insertWork(db, '2', '画师甲', '88')
        insertWork(db, '3', '', null)

        expect(linkAuthorIds(db).linked).toBe(0)
        expect(readUserId(db, '2')).toBe('88')
        expect(readUserId(db, '3')).toBeNull()
    })

    it('重复调用幂等', () => {
        const db = createFixture()
        insertWork(db, '1', '画师甲', '77')
        insertWork(db, '2', '画师甲', null)

        expect(linkAuthorIds(db).linked).toBe(1)
        expect(linkAuthorIds(db).linked).toBe(0)
        expect(readUserId(db, '2')).toBe('77')
    })
})
