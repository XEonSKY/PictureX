import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { exportPixivData } from '../../../../src/main/engine/pixiv/export.ts'
import { importPixivData } from '../../../../src/main/engine/pixiv/import.ts'

/** 测试相册 ID。 */
const albumId = '0123456789ab'

let firstDir: string | undefined
let secondDir: string | undefined
let source: AppDatabase | undefined
let target: AppDatabase | undefined

/**
 * 创建带示例数据的临时库。
 *
 * @param prefix 临时目录前缀
 * @returns 目录与应用数据库
 */
function createFixture(prefix: string): { dir: string; database: AppDatabase } {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    const database = openAppDatabase(join(dir, 'app.db'))
    database.handle
        .prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, 1, '00000001', '00000001', ?, 'media/a.jpg', '1_p0.jpg', 'jpg',
                      'image/jpeg', 'image', 1)`,
        )
        .run(albumId, `00000001-${albumId}-00000001`)
    database.handle
        .prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, tags_json, fetched_at, updated_at,
                has_local_ever, origin, local_first_seen_at, local_last_seen_at
            ) VALUES ('101', '备份作品', '画师', '9', 1, '["風景"]', 10, 10, 1, 'local', 11, 12)`,
        )
        .run()
    database.handle
        .prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, 1, '101', 0)`,
        )
        .run(albumId)
    database.handle
        .prepare(
            `INSERT INTO pixiv_marks (album_id, illust_id, status, checked_at)
             VALUES (?, '101', 'missing', 20)`,
        )
        .run(albumId)
    database.handle
        .prepare(
            `INSERT INTO pixiv_custom_tags (illust_id, tag_key, display_name, created_at)
             VALUES ('101', 'custom', '自定义', 30)`,
        )
        .run()
    database.handle
        .prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, account, following, total_works)
             VALUES ('9', '画师', 'painter', 1, 1)`,
        )
        .run()
    database.handle
        .prepare("INSERT INTO pixiv_tags (tag, translated_name) VALUES ('風景', '风景')")
        .run()
    return { dir, database }
}

afterEach(() => {
    source?.close()
    target?.close()
    source = undefined
    target = undefined
    for (const dir of [firstDir, secondDir]) {
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true })
        }
    }
    firstDir = undefined
    secondDir = undefined
})

describe('Pixiv .pixdb 导出与导入', () => {
    it('全量导出自有表并可原样导入', async () => {
        const fixture = createFixture('picturex-pixdb-source-')
        firstDir = fixture.dir
        source = fixture.database

        const result = await exportPixivData(source, fixture.dir)
        expect(result.path.endsWith('.pixdb')).toBe(true)
        expect(result).toMatchObject({
            works: 1,
            authors: 1,
            tags: 1,
            links: 1,
            marks: 1,
            customTags: 1,
        })
        expect(readFileSync(result.path).subarray(0, 6).toString('utf8')).toBe('SQLite')

        const destination = createFixture('picturex-pixdb-target-')
        secondDir = destination.dir
        target = destination.database
        // 目标库先写一条会被保留的本地映射。
        const imported = importPixivData(target, destination.dir, result.path)
        expect(imported.path).toBe(result.path)
        expect(imported.backupPath.endsWith('.db')).toBe(true)
        expect(imported.counts).toMatchObject({
            pixiv_illusts: 1,
            pixiv_links: 1,
            pixiv_marks: 1,
            pixiv_custom_tags: 1,
            pixiv_authors: 1,
            pixiv_tags: 1,
        })

        const work = target.handle
            .prepare('SELECT title, origin, has_local_ever FROM pixiv_illusts WHERE id = ?')
            .get('101') as { title: string; origin: string; has_local_ever: number }
        expect(work).toEqual({ title: '备份作品', origin: 'local', has_local_ever: 1 })
        const mark = target.handle
            .prepare('SELECT status FROM pixiv_marks WHERE illust_id = ?')
            .get('101') as { status: string }
        expect(mark.status).toBe('missing')
        const link = target.handle
            .prepare('SELECT album_id, asset_seq FROM pixiv_links WHERE illust_id = ?')
            .get('101') as { album_id: string; asset_seq: number }
        expect(link).toEqual({ album_id: albumId, asset_seq: 1 })
    })

    it('拒绝旧版 .pxp 与不支持的版本', () => {
        const fixture = createFixture('picturex-pixdb-reject-')
        firstDir = fixture.dir
        source = fixture.database
        const legacy = join(fixture.dir, 'old.pxp')
        writeFileSync(legacy, 'not a pixdb')
        expect(() => importPixivData(source!, fixture.dir, legacy)).toThrow(AppError)
        expect(() => importPixivData(source!, fixture.dir, legacy)).toThrow('不再支持')

        const fake = join(fixture.dir, 'fake.pixdb')
        const handle = new DatabaseSync(fake)
        try {
            handle.exec(`
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO meta (key, value) VALUES
                    ('format', 'picturex-pixiv-db'), ('version', '1');
            `)
        } finally {
            handle.close()
        }
        expect(() => importPixivData(source!, fixture.dir, fake)).toThrow('不支持的 .pixdb 版本')
    })

    it('中止信号取消导出并清理临时文件', async () => {
        const fixture = createFixture('picturex-pixdb-abort-')
        firstDir = fixture.dir
        source = fixture.database
        const controller = new AbortController()
        controller.abort()
        const target = join(fixture.dir, 'aborted.pixdb')
        await expect(
            exportPixivData(source, fixture.dir, {
                targetPath: target,
                signal: controller.signal,
            }),
        ).rejects.toThrow('已取消')
        expect(existsSync(target)).toBe(false)
        expect(existsSync(`${target}.tmp`)).toBe(false)
    })

    it('导出过程按行上报进度', async () => {
        const fixture = createFixture('picturex-pixdb-progress-')
        firstDir = fixture.dir
        source = fixture.database
        const seen: [number, number][] = []
        await exportPixivData(source, fixture.dir, {
            onProgress: (done, total) => {
                seen.push([done, total])
            },
        })
        expect(seen.length).toBeGreaterThan(0)
        const last = seen.at(-1)!
        expect(last[0]).toBe(last[1])
        expect(last[1]).toBeGreaterThan(0)
    })

    it('导出路径扩展名与绝对路径受到限制', async () => {
        const fixture = createFixture('picturex-pixdb-path-')
        firstDir = fixture.dir
        source = fixture.database
        await expect(
            exportPixivData(source!, fixture.dir, { targetPath: 'relative.pixdb' }),
        ).rejects.toThrow('绝对路径')
        await expect(
            exportPixivData(source!, fixture.dir, {
                targetPath: join(fixture.dir, 'file.zip'),
            }),
        ).rejects.toThrow('.pixdb')
    })
})
