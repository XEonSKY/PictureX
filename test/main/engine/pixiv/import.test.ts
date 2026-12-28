import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openSqliteDatabase } from '../../../../src/main/data/database/sqlite.ts'
import {
    pixivDatabaseSchemaSql,
    pixivDatabaseSchemaVersion,
} from '../../../../src/main/data/database/pixiv-schema.ts'
import { PIXDB_FORMAT, PIXDB_VERSION } from '../../../../src/main/domain/pixiv/export.ts'
import { importPixivData } from '../../../../src/main/domain/pixiv/import.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-import-'))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/** 写出一份与导出同构的 .pixdb：5 张资料表 + meta。 */
function writePixdb(path: string): void {
    const db = openSqliteDatabase(path, {
        schema: pixivDatabaseSchemaSql,
        schemaVersion: pixivDatabaseSchemaVersion,
        foreignKeys: false,
    })
    try {
        db.handle.exec(`
            INSERT INTO pixiv_tags (pixiv_tag_id, tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at, cover_source)
            VALUES (1, 'shared', '', 200, NULL, NULL, 300, '');
            INSERT INTO pixiv_tags (pixiv_tag_id, tag, translated_name, fetched_at, cover_fetched_at, cover_source)
            VALUES (2, 'only-source', '源译名', 200, 0, '');
            INSERT INTO pixiv_illusts (illust_id, title, user_name)
            VALUES ('200', '导入标题', '导入作者');
            INSERT INTO pixiv_illust_tags (illust_id, position, pixiv_tag_id)
            VALUES ('200', 0, 1), ('200', 1, 2);
            INSERT INTO pixiv_illust_pages (illust_id, page_index, url)
            VALUES ('200', 0, 'https://i.pximg.net/200_p0.jpg');
            INSERT INTO pixiv_authors (user_id, user_name)
            VALUES ('u2', '导入作者');
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        `)
        const insertMeta = db.handle.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
        insertMeta.run('format', PIXDB_FORMAT)
        insertMeta.run('version', String(PIXDB_VERSION))
    } finally {
        db.close()
    }
}

/** 目标 pixiv.db 预置一行同业务键标签与一件旧作品。 */
function seedTarget(path: string): void {
    const db = openSqliteDatabase(path, {
        schema: pixivDatabaseSchemaSql,
        schemaVersion: pixivDatabaseSchemaVersion,
        foreignKeys: false,
    })
    try {
        db.handle.exec(`
            INSERT INTO pixiv_tags (pixiv_tag_id, tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at, cover_source)
            VALUES (1, 'shared', '本地译名', 100, 'https://local/cover.jpg', 'local-key', 50, 'local');
            INSERT INTO pixiv_illusts (illust_id, title, user_name)
            VALUES ('100', '旧标题', '旧作者');
            INSERT INTO pixiv_illust_tags (illust_id, position, pixiv_tag_id)
            VALUES ('100', 0, 1);
            INSERT INTO pixiv_illust_pages (illust_id, page_index, url)
            VALUES ('100', 0, 'local-url');
            INSERT INTO pixiv_authors (user_id, user_name)
            VALUES ('u1', '旧作者');
        `)
    } finally {
        db.close()
    }
}

describe('Pixiv 数据导入', () => {
    it('合并标签并重映射标签关联，重复导入不产生重复行', () => {
        const dataDir = makeTempDir()
        const targetPath = join(dataDir, 'pixiv.db')
        const sourcePath = join(dataDir, 'source.pixdb')
        seedTarget(targetPath)
        writePixdb(sourcePath)
        const database = openSqliteDatabase(targetPath, { foreignKeys: false })
        try {
            const result = importPixivData(database, dataDir, sourcePath, {
                now: new Date('2026-12-26T08:00:00.000Z'),
            })
            expect(result.counts).toEqual({
                pixiv_illusts: 2,
                pixiv_illust_tags: 3,
                pixiv_illust_pages: 2,
                pixiv_authors: 2,
                pixiv_tags: 2,
            })

            const shared = database.handle
                .prepare(
                    `SELECT pixiv_tag_id, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at, cover_source
                     FROM pixiv_tags WHERE tag = 'shared'`,
                )
                .get() as Record<string, unknown>
            expect(shared).toEqual({
                pixiv_tag_id: 1,
                translated_name: '本地译名',
                fetched_at: 200,
                cover_url: 'https://local/cover.jpg',
                cover_local_key: 'local-key',
                cover_fetched_at: 300,
                cover_source: 'local',
            })

            const importedTag = database.handle
                .prepare(
                    "SELECT pixiv_tag_id, translated_name FROM pixiv_tags WHERE tag = 'only-source'",
                )
                .get() as { pixiv_tag_id: number; translated_name: string }
            expect(importedTag.translated_name).toBe('源译名')

            const links = database.handle
                .prepare(
                    `SELECT it.illust_id, it.position, t.tag
                     FROM pixiv_illust_tags it JOIN pixiv_tags t ON t.pixiv_tag_id = it.pixiv_tag_id
                     ORDER BY it.illust_id, it.position`,
                )
                .all()
            expect(links).toEqual([
                { illust_id: '100', position: 0, tag: 'shared' },
                { illust_id: '200', position: 0, tag: 'shared' },
                { illust_id: '200', position: 1, tag: 'only-source' },
            ])

            // 再次导入：标签走 ON CONFLICT 更新分支，行数不变。
            const second = importPixivData(database, dataDir, sourcePath)
            expect(second.counts).toEqual(result.counts)
            const sharedTagId = database.handle
                .prepare("SELECT pixiv_tag_id FROM pixiv_tags WHERE tag = 'shared'")
                .get() as { pixiv_tag_id: number }
            expect(sharedTagId.pixiv_tag_id).toBe(1)
        } finally {
            database.close()
        }
    })
})
