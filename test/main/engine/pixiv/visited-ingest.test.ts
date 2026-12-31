import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openSqliteDatabase,
    type SqliteDatabase,
} from '../../../../src/main/data/database/sqlite.ts'
import {
    pixivDatabaseSchemaSql,
    pixivDatabaseSchemaVersion,
} from '../../../../src/main/data/database/pixiv-schema.ts'
import type { PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import { recordVisitedPixivWork, upsertPixivWork } from '../../../../src/main/domain/pixiv/store.ts'

const dirs: string[] = []
const databases: SqliteDatabase[] = []

afterEach(() => {
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/** 创建一个只带 Pixiv 资料表的临时库。 */
function openPixiv(): SqliteDatabase {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-visited-ingest-'))
    dirs.push(dir)
    const database = openSqliteDatabase(join(dir, 'pixiv.db'), {
        schema: pixivDatabaseSchemaSql,
        schemaVersion: pixivDatabaseSchemaVersion,
        foreignKeys: false,
    })
    databases.push(database)
    return database
}

/** 构造一份在线作品详情。 */
function makeDetail(overrides: Partial<PixivIllustDetail> = {}): PixivIllustDetail {
    return {
        id: '123456',
        title: '在线作品',
        userName: '作者甲',
        userId: '42',
        authorAvatarUrl: 'https://i.pximg.net/avatar.jpg',
        pageCount: 2,
        urls: ['https://i.pximg.net/p0.jpg', 'https://i.pximg.net/p1.jpg'],
        thumbUrl: 'https://i.pximg.net/thumb.jpg',
        tags: ['原创', '风景'],
        translatedTags: ['original', 'scenery'],
        isUgoira: false,
        ...overrides,
    }
}

describe('浏览过的在线作品自动入库', () => {
    it('首次访问写入作品、分页、标签与作者，并标记为在线来源', () => {
        const database = openPixiv()
        const detail = makeDetail()

        expect(recordVisitedPixivWork(database, detail, 1_700_000_000_000)).toBe(true)

        const work = database
            .prepare(
                'SELECT title, user_name, page_count, origin, has_local_ever, local_first_seen_at FROM main.pixiv_illusts WHERE illust_id = ?',
            )
            .get('123456') as {
            title: string
            user_name: string
            page_count: number
            origin: string
            has_local_ever: number
            local_first_seen_at: number | null
        }
        expect(work).toEqual({
            title: '在线作品',
            user_name: '作者甲',
            page_count: 2,
            origin: 'online',
            has_local_ever: 0,
            local_first_seen_at: null,
        })
        const pages = database
            .prepare(
                'SELECT page_index, url FROM main.pixiv_illust_pages WHERE illust_id = ? ORDER BY page_index',
            )
            .all('123456') as { page_index: number; url: string }[]
        expect(pages).toEqual([
            { page_index: 0, url: 'https://i.pximg.net/p0.jpg' },
            { page_index: 1, url: 'https://i.pximg.net/p1.jpg' },
        ])
        const tags = database
            .prepare(
                'SELECT t.tag, t.translated_name FROM main.pixiv_illust_tags l JOIN main.pixiv_tags t ON t.pixiv_tag_id = l.pixiv_tag_id WHERE l.illust_id = ? ORDER BY l.position',
            )
            .all('123456') as { tag: string; translated_name: string }[]
        expect(tags.map((row) => row.tag)).toEqual(['原创', '风景'])
        expect(tags[1]?.translated_name).toBe('scenery')
        const author = database
            .prepare('SELECT user_name FROM main.pixiv_authors WHERE user_id = ?')
            .get('42') as { user_name: string } | undefined
        expect(author?.user_name).toBe('作者甲')
    })

    it('重复访问只更新资料并替换标签分页，不产生重复行', () => {
        const database = openPixiv()
        expect(recordVisitedPixivWork(database, makeDetail(), 1_700_000_000_000)).toBe(true)
        expect(
            recordVisitedPixivWork(
                database,
                makeDetail({ title: '改名后的作品', tags: ['新标签'], translatedTags: ['new'] }),
                1_700_000_100_000,
            ),
        ).toBe(false)

        const works = database
            .prepare('SELECT COUNT(*) AS count FROM main.pixiv_illusts')
            .get() as {
            count: number
        }
        expect(Number(works.count)).toBe(1)
        const title = (
            database
                .prepare('SELECT title FROM main.pixiv_illusts WHERE illust_id = ?')
                .get('123456') as {
                title: string
            }
        ).title
        expect(title).toBe('改名后的作品')
        const tagRows = database
            .prepare('SELECT COUNT(*) AS count FROM main.pixiv_illust_tags WHERE illust_id = ?')
            .get('123456') as { count: number }
        expect(Number(tagRows.count)).toBe(1)
    })

    it('本地来源的作品被在线浏览后仍保持本地来源', () => {
        const database = openPixiv()
        upsertPixivWork(database, makeDetail({ title: '本地标题' }), 1_700_000_000_000, 'local')

        expect(
            recordVisitedPixivWork(database, makeDetail({ title: '在线标题' }), 1_700_000_100_000),
        ).toBe(false)

        const work = database
            .prepare(
                'SELECT title, origin, local_first_seen_at FROM main.pixiv_illusts WHERE illust_id = ?',
            )
            .get('123456') as {
            title: string
            origin: string
            local_first_seen_at: number | null
        }
        expect(work.origin).toBe('local')
        expect(work.local_first_seen_at).not.toBeNull()
        expect(work.title).toBe('在线标题')
    })
})
