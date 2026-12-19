import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import {
    listPixivWorkTags,
    setPixivWorkTags,
} from '../../../../src/main/engine/pixiv/custom-tags.ts'

/** 测试作品号。 */
const ILLUST_ID = '12345678'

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
 * 建一个带上游标签的临时库。
 *
 * @returns 数据库
 */
function setup(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-custom-tags-'))
    const db = openAppDatabase(join(workDir, 'app.db'))
    db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, thumb_url,
            tags_json, translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at)
         VALUES (?, 't', 'u', '1', 1, 'https://img/1.jpg', '["風景","空"]', '["风景","天空"]', '[]', 0, 1, 'ok', 1)`,
    ).run(ILLUST_ID)
    database = db
    return db
}

describe('Pixiv 作品自定义标签', () => {
    it('没有自定义标签时只返回上游标签', () => {
        const db = setup()
        expect(listPixivWorkTags(db, ILLUST_ID)).toEqual([
            { name: '風景', translatedName: '风景', source: 'upstream' },
            { name: '空', translatedName: '天空', source: 'upstream' },
        ])
    })

    it('追加自定义标签排在上游标签之后，并与上游去重', () => {
        const db = setup()
        const tags = setPixivWorkTags(db, ILLUST_ID, ['夜景', '風景', '夜景', '  '])
        expect(tags.map((tag) => [tag.name, tag.source])).toEqual([
            ['風景', 'upstream'],
            ['空', 'upstream'],
            ['夜景', 'custom'],
        ])
    })

    it('整份覆盖：第二次写入替换第一次的结果', () => {
        const db = setup()
        setPixivWorkTags(db, ILLUST_ID, ['夜景'])
        const tags = setPixivWorkTags(db, ILLUST_ID, ['人像'])
        expect(tags.filter((tag) => tag.source === 'custom').map((tag) => tag.name)).toEqual([
            '人像',
        ])
    })

    it('传空数组清空自定义标签且不影响上游标签', () => {
        const db = setup()
        setPixivWorkTags(db, ILLUST_ID, ['夜景'])
        const tags = setPixivWorkTags(db, ILLUST_ID, [])
        expect(tags.every((tag) => tag.source === 'upstream')).toBe(true)
        expect(tags).toHaveLength(2)
    })

    it('详情不存在时仍可写入自定义标签', () => {
        const db = setup()
        const tags = setPixivWorkTags(db, '99999999', ['夜景'])
        expect(tags).toEqual([{ name: '夜景', translatedName: '', source: 'custom' }])
    })
})
