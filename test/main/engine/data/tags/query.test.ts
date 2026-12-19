import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import { attachTag, createOrGetTag } from '../../../../../src/main/engine/data/tags/tags.ts'
import { queryTags } from '../../../../../src/main/engine/data/tags/query.ts'

/** 测试相册 ID。 */
const ALBUM = 'a1b2c3d4e5f6'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 建一个带相册与若干资产的临时库。
 *
 * @param assets 资产数量
 * @returns 数据库
 */
function setup(assets: number): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-tag-query-'))
    const db = openAppDatabase(join(workDir, 'app.db'))
    db.prepare(
        "INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, 't', 2)",
    ).run(ALBUM, join(workDir as string, 'album'))
    const insert = db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at)
         VALUES (?, ?, ?, 'd1', ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1)`,
    )
    for (let seq = 1; seq <= assets; seq += 1) {
        const hex = seq.toString(16).padStart(8, '0')
        insert.run(ALBUM, seq, hex, 'd1-' + hex, 'media/' + seq + '.jpg', seq + '.jpg')
    }
    database = db
    return db
}

/**
 * 建标签并按资产数绑定。
 *
 * @param db 数据库
 * @param name 标签名
 * @param count 绑定资产数
 * @returns 标签 ID
 */
function tag(db: AppDatabase, name: string, count: number): string {
    const row = createOrGetTag(db, { albumId: ALBUM, name, origin: 'local' })
    for (let seq = 1; seq <= count; seq += 1) {
        attachTag(db, ALBUM, seq, row.id)
    }
    return row.id
}

describe('标签分页查询', () => {
    it('按资产数降序返回首页并给出总数', () => {
        const db = setup(10)
        tag(db, '多', 5)
        tag(db, '中', 3)
        tag(db, '少', 1)
        const page = queryTags(db, { limit: 2 })
        expect(page.items.map((item) => item.displayName)).toEqual(['多', '中'])
        // total 语义改为「已加载条数」：不再为分页做全表 COUNT。
        expect(page.total).toBe(2)
        expect(page.nextCursor).not.toBeNull()
    })

    it('游标翻页不重复也不丢条', () => {
        const db = setup(10)
        for (const [name, count] of [
            ['a', 5],
            ['b', 4],
            ['c', 3],
            ['d', 2],
        ] as const) {
            tag(db, name, count)
        }
        const first = queryTags(db, { limit: 2 })
        const second = queryTags(db, { limit: 2, cursor: first.nextCursor })
        expect([...first.items, ...second.items].map((item) => item.displayName)).toEqual([
            'a',
            'b',
            'c',
            'd',
        ])
        expect(second.nextCursor).toBeNull()
    })

    it('关键字同时匹配原名与显示名', () => {
        const db = setup(10)
        tag(db, 'cat', 1)
        tag(db, 'dog', 1)
        expect(queryTags(db, { search: 'ca' }).items.map((item) => item.displayName)).toEqual([
            'cat',
        ])
    })

    it('拼音与首字母也能命中中文标签', () => {
        const db = setup(10)
        tag(db, '原神', 2)
        tag(db, '崩坏', 1)
        expect(queryTags(db, { search: 'yuanshen' }).items.map((item) => item.displayName)).toEqual(
            ['原神'],
        )
        expect(queryTags(db, { search: 'ys' }).items.map((item) => item.displayName)).toEqual([
            '原神',
        ])
    })

    it('按名称排序时用名称做游标', () => {
        const db = setup(10)
        for (const name of ['c', 'a', 'b']) {
            tag(db, name, 1)
        }
        const first = queryTags(db, { sort: 'name', limit: 2 })
        expect(first.items.map((item) => item.displayName)).toEqual(['a', 'b'])
        const second = queryTags(db, { sort: 'name', limit: 2, cursor: first.nextCursor })
        expect(second.items.map((item) => item.displayName)).toEqual(['c'])
    })

    it('限定相册时只返回该相册有计量行的标签', () => {
        const db = setup(10)
        tag(db, 'inner', 2)
        createOrGetTag(db, { name: 'other', origin: 'local' })
        const page = queryTags(db, { albumId: ALBUM })
        expect(page.items.map((item) => item.displayName)).toContain('inner')
        expect(page.items.map((item) => item.displayName)).not.toContain('other')
    })

    it('单页上限 512，首屏可一次取回全部标签', () => {
        const db = setup(512)
        for (let index = 1; index <= 512; index += 1) {
            tag(db, 'tag-' + String(index), 1)
        }
        const page = queryTags(db, { limit: 512 })
        expect(page.items).toHaveLength(512)
        expect(page.nextCursor).toBeNull()
        // 超过上限的请求被夹到 512，不会整库回传。
        expect(queryTags(db, { limit: 9999 }).items).toHaveLength(512)
    }, 30_000)

    it('损坏游标抛出 RangeError', () => {
        const db = setup(2)
        tag(db, 'x', 1)
        expect(() => queryTags(db, { cursor: 'not-a-cursor' })).toThrow(RangeError)
    })
})
