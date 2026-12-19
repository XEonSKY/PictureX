import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时数据目录与数据库。
 *
 * @returns 应用数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-indexes-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    return database
}

/**
 * 读取表上的索引名集合。
 *
 * @param db 应用数据库
 * @param table 表名
 * @returns 索引名数组
 */
function indexNames(db: AppDatabase, table: string): string[] {
    const rows = db.handle.prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]
    return rows.map((row) => row.name)
}

/**
 * 读取索引覆盖的列名。
 *
 * @param db 应用数据库
 * @param index 索引名
 * @returns 列名数组，按索引中的顺序
 */
function indexColumns(db: AppDatabase, index: string): string[] {
    const rows = db.handle.prepare(`PRAGMA index_info(${index})`).all() as { name: string }[]
    return rows.map((row) => row.name)
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('Pixiv 查询索引', () => {
    it('建立作品统计与排序所需的索引', () => {
        const db = createDatabase()
        expect(indexNames(db, 'pixiv_links')).toContain('pixiv_links_illust_page_idx')
        expect(indexColumns(db, 'pixiv_links_illust_page_idx')).toEqual(['illust_id', 'page_index'])
        expect(indexNames(db, 'pixiv_illusts')).toContain('pixiv_illusts_fetched_idx')
        expect(indexColumns(db, 'pixiv_illusts_fetched_idx')).toEqual(['fetched_at', 'id'])
        // 历史数据里大量行 user_id 为空，只有部分索引对作者筛选有效。
        expect(indexNames(db, 'pixiv_illusts')).toContain('pixiv_illusts_user_present_idx')
        expect(indexColumns(db, 'pixiv_illusts_user_present_idx')).toEqual(['user_id'])
        // 同步队列按相册 + 未删除 + added_at DESC, seq DESC 单向下行，filename 一并覆盖。
        expect(indexNames(db, 'assets')).toContain('pixiv_assets_sync_idx')
        expect(indexColumns(db, 'pixiv_assets_sync_idx')).toEqual([
            'album_id',
            'deleted_at',
            'added_at',
            'seq',
            'filename',
        ])
    })

    it('重复执行建表语句仍然幂等', () => {
        const db = createDatabase()
        db.handle.exec('DROP INDEX pixiv_links_illust_page_idx')
        db.handle.exec('DROP INDEX pixiv_illusts_fetched_idx')
        db.handle.exec('DROP INDEX pixiv_illusts_user_present_idx')
        db.handle.exec('DROP INDEX pixiv_assets_sync_idx')
        db.close()
        database = undefined
        const reopened = openAppDatabase(join(workDir as string, 'app.db'))
        database = reopened
        expect(indexNames(reopened, 'pixiv_links')).toContain('pixiv_links_illust_page_idx')
        expect(indexNames(reopened, 'pixiv_illusts')).toContain('pixiv_illusts_fetched_idx')
        expect(indexNames(reopened, 'pixiv_illusts')).toContain('pixiv_illusts_user_present_idx')
        expect(indexNames(reopened, 'assets')).toContain('pixiv_assets_sync_idx')
        // 再打开一次不应因为索引已存在而失败。
        reopened.close()
        database = undefined
        const third = openAppDatabase(join(workDir as string, 'app.db'))
        database = third
        expect(indexNames(third, 'pixiv_links')).toContain('pixiv_links_illust_page_idx')
    })
})
