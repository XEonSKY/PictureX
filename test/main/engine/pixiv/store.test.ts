import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import type { PixivIllustDetail } from '../../../../src/main/engine/pixiv/client.ts'
import {
    markPixivWorksLocal,
    touchAuthorFromIllust,
    upsertPixivWork,
} from '../../../../src/main/engine/pixiv/store.ts'

let dataDir: string | undefined
let database: AppDatabase | undefined

/**
 * 构造插画详情。
 *
 * @param overrides 覆盖字段
 * @returns 插画详情
 */
function makeDetail(overrides: Partial<PixivIllustDetail> = {}): PixivIllustDetail {
    return {
        id: '123456',
        title: '海边',
        userName: '画师',
        userId: '77',
        authorAvatarUrl: 'https://img/avatar-77.jpg',
        pageCount: 1,
        urls: ['https://img/123456_p0.jpg'],
        thumbUrl: 'https://img/123456_square.jpg',
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
        ...overrides,
    }
}

/**
 * 创建临时数据目录与应用数据库。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-store-'))
    database = openAppDatabase(join(dataDir, 'app.db'))
    return database
}

/**
 * 读取作者资料行。
 *
 * @param db 应用数据库
 * @param userId 作者 ID
 * @returns 资料行，缺失时为 undefined
 */
function readAuthor(db: AppDatabase, userId: string): Record<string, unknown> | undefined {
    return db
        .prepare(
            `SELECT user_name, avatar_url, account, fetched_at FROM pixiv_authors
             WHERE user_id = ?`,
        )
        .get(userId) as Record<string, unknown> | undefined
}

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

describe('Pixiv 作品写入顺带补作者资料', () => {
    it('作品同步写入昵称与头像，但 fetched_at 保持 0', () => {
        const db = createFixture()

        upsertPixivWork(db, makeDetail(), 5000)

        expect(readAuthor(db, '77')).toEqual({
            user_name: '画师',
            avatar_url: 'https://img/avatar-77.jpg',
            account: '',
            // 资料补全时间必须保持「未补全」，否则在线 tab 不会再请求作者详情。
            fetched_at: 0,
        })
    })

    it('头像为空时不覆盖已有头像，也不刷新资料补全时间', () => {
        const db = createFixture()
        upsertPixivWork(db, makeDetail(), 5000)
        db.prepare('UPDATE pixiv_authors SET account = ?, fetched_at = ? WHERE user_id = ?').run(
            '@painter',
            1234,
            '77',
        )

        upsertPixivWork(
            db,
            makeDetail({
                userName: '新昵称',
                authorAvatarUrl: null,
                thumbUrl: 'https://img/new.jpg',
            }),
            6000,
        )

        expect(readAuthor(db, '77')).toEqual({
            user_name: '新昵称',
            avatar_url: 'https://img/avatar-77.jpg',
            account: '@painter',
            fetched_at: 1234,
        })
    })

    it('缺少作者 ID 时不写资料表', () => {
        const db = createFixture()

        upsertPixivWork(db, makeDetail({ userId: null }), 5000)

        expect(readAuthor(db, '77')).toBeUndefined()
        expect(readAuthor(db, '')).toBeUndefined()
    })

    it('touchAuthorFromIllust 可单独调用且不覆盖已补全资料', () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, account, comment, avatar_url, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('77', '旧昵称', '@painter', '自述', 'https://img/old.jpg', 4321)

        touchAuthorFromIllust(db, makeDetail({ userName: '画师' }))

        expect(readAuthor(db, '77')).toEqual({
            user_name: '画师',
            avatar_url: 'https://img/avatar-77.jpg',
            account: '@painter',
            fetched_at: 4321,
        })
    })
})

describe('Pixiv 作品详情字段', () => {
    it('写入发布时间、尺寸、分级、统计、简介与系列', () => {
        const db = createFixture()
        upsertPixivWork(
            db,
            makeDetail({
                illustType: 'manga',
                createDate: '2026-01-02T03:04:05+09:00',
                width: 1200,
                height: 1600,
                xRestrict: 1,
                sanityLevel: 6,
                stats: { views: 1200, bookmarks: 88, comments: 3 },
                description: '第一话',
                series: { id: '9001', title: '连载', order: 1 },
            }),
            5000,
        )

        const row = db
            .prepare(
                `SELECT illust_type, create_date, width, height, x_restrict, sanity_level,
                    stats_json, description, series_id, series_title, series_order
                 FROM pixiv_illusts WHERE id = ?`,
            )
            .get('123456') as Record<string, unknown>

        expect(row['illust_type']).toBe('manga')
        expect(row['create_date']).toBe('2026-01-02T03:04:05+09:00')
        expect(row['width']).toBe(1200)
        expect(row['height']).toBe(1600)
        expect(row['x_restrict']).toBe(1)
        expect(row['sanity_level']).toBe(6)
        expect(JSON.parse(String(row['stats_json']))).toEqual({
            views: 1200,
            bookmarks: 88,
            comments: 3,
        })
        expect(row['description']).toBe('第一话')
        expect(row['series_id']).toBe('9001')
        expect(row['series_title']).toBe('连载')
        expect(row['series_order']).toBe(1)
    })

    it('字段缺失时按默认值写入', () => {
        const db = createFixture()
        upsertPixivWork(db, makeDetail(), 5000)

        const row = db
            .prepare(
                `SELECT illust_type, create_date, x_restrict, sanity_level, stats_json,
                    description, series_id FROM pixiv_illusts WHERE id = ?`,
            )
            .get('123456') as Record<string, unknown>

        expect(row['illust_type']).toBe('illust')
        expect(row['create_date']).toBeNull()
        expect(row['x_restrict']).toBe(0)
        expect(row['sanity_level']).toBe(1)
        expect(row['description']).toBe('')
        expect(row['series_id']).toBeNull()
    })

    it('迁移建立 series 索引', () => {
        const db = createFixture()
        const indexes = db
            .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pixiv_illusts'",
            )
            .all() as { name: string }[]
        expect(indexes.map((index) => index.name)).toContain('pixiv_illusts_series_idx')
    })
})

describe('Pixiv 作品来源与本地标记', () => {
    it('online 写入不更新本地出现时间，local 写入同时写首末时间', () => {
        const db = createFixture()

        upsertPixivWork(db, makeDetail(), 5000)
        let row = db
            .prepare(
                `SELECT origin, has_local_ever, local_first_seen_at, local_last_seen_at
                 FROM pixiv_illusts WHERE id = ?`,
            )
            .get('123456') as Record<string, unknown>
        expect(row).toEqual({
            origin: 'local',
            has_local_ever: 0,
            local_first_seen_at: 5000,
            local_last_seen_at: 5000,
        })

        upsertPixivWork(db, makeDetail({ title: '在线标题' }), 6000, 'online')
        row = db
            .prepare(
                `SELECT origin, has_local_ever, local_first_seen_at, local_last_seen_at
                 FROM pixiv_illusts WHERE id = ?`,
            )
            .get('123456') as Record<string, unknown>
        expect(row).toEqual({
            origin: 'online',
            has_local_ever: 0,
            local_first_seen_at: 5000,
            local_last_seen_at: 5000,
        })

        upsertPixivWork(db, makeDetail(), 7000, 'local')
        row = db
            .prepare(
                `SELECT origin, has_local_ever, local_first_seen_at, local_last_seen_at
                 FROM pixiv_illusts WHERE id = ?`,
            )
            .get('123456') as Record<string, unknown>
        expect(row).toEqual({
            origin: 'local',
            has_local_ever: 0,
            local_first_seen_at: 5000,
            local_last_seen_at: 7000,
        })
    })

    it('markPixivWorksLocal 只置标记，首次时间保留、最近时间刷新', () => {
        const db = createFixture()
        upsertPixivWork(db, makeDetail(), 5000)

        markPixivWorksLocal(db, ['123456'], 8000)
        let row = db
            .prepare(
                `SELECT has_local_ever, local_first_seen_at, local_last_seen_at
                 FROM pixiv_illusts WHERE id = ?`,
            )
            .get('123456') as Record<string, unknown>
        expect(row).toEqual({
            has_local_ever: 1,
            local_first_seen_at: 5000,
            local_last_seen_at: 8000,
        })

        // 后续 online 写入不能回退“曾经本地存在”。
        upsertPixivWork(db, makeDetail(), 9000, 'online')
        markPixivWorksLocal(db, ['123456'], 9500)
        row = db
            .prepare(
                `SELECT has_local_ever, local_first_seen_at, local_last_seen_at
                 FROM pixiv_illusts WHERE id = ?`,
            )
            .get('123456') as Record<string, unknown>
        expect(row).toEqual({
            has_local_ever: 1,
            local_first_seen_at: 5000,
            local_last_seen_at: 9500,
        })
    })
})
