import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/app-db.ts'
import {
    deleteAlbumData,
    deleteAlbumDataAsync,
} from '../../../../../src/main/data/database/album-data.ts'

const cleanup: { db?: AppDatabase; dir?: string } = {}

afterEach(() => {
    cleanup.db?.close()
    cleanup.db = undefined
    if (cleanup.dir) {
        rmSync(cleanup.dir, { recursive: true, force: true })
        cleanup.dir = undefined
    }
})

/**
 * 创建带两个相册、全局标签与搜索索引的测试库。
 *
 * @returns 数据库连接
 */
function createFixture(): AppDatabase {
    const dir = mkdtempSync(join(tmpdir(), 'px-album-delete-'))
    cleanup.dir = dir
    const db = openAppDatabase(join(dir, 'app.db'))
    cleanup.db = db
    const now = 1_700_000_000
    const insertAlbum = db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, ?, 2, 0, '{}', 'online', ?, ?)`,
    )
    insertAlbum.run('aaaaaaaaaaaa', join(dir, 'a'), '目标相册', now, now)
    insertAlbum.run('bbbbbbbbbbbb', join(dir, 'b'), '保留相册', now, now)
    db.prepare(
        `INSERT INTO global_tags (id, name, name_key, display_name, display_names, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, '{}', 'local', ?, ?)`,
    ).run('tag-shared', '共享', '共享', '共享', now, now)
    db.prepare(
        `INSERT INTO global_tags (id, name, name_key, display_name, display_names, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, '{}', 'local', ?, ?)`,
    ).run('tag-only', '仅目标', '仅目标', '仅目标', now, now)
    return db
}

/**
 * 写入一个资产并按需挂上标签。
 *
 * @param db 数据库连接
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param filename 文件名
 * @param tags 标签 ID 列表
 * @param deletedAt 软删除时间
 * @returns 无
 */
function insertAsset(
    db: AppDatabase,
    albumId: string,
    seq: number,
    filename: string,
    tags: readonly string[],
    deletedAt: number | null = null,
): void {
    const hex = seq.toString(16).padStart(8, '0')
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, taken_at, added_at, deleted_at)
         VALUES (?, ?, ?, '00000001', ?, ?, ?, 'jpg', 'image/jpeg', 'image', 10, 10, 10, 1, 1, ?)`,
    ).run(albumId, seq, hex, `${albumId}-${hex}`, `${hex}.jpg`, filename, deletedAt)
    for (const tagId of tags) {
        db.prepare(
            'INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, ?, 1)',
        ).run(albumId, seq, tagId)
    }
}

describe('相册删除', () => {
    it('大相册走批量重建路径并保持标签计数、搜索索引与触发器一致', async () => {
        const db = createFixture()
        db.transaction(() => {
            for (let seq = 1; seq <= 2000; seq += 1) {
                insertAsset(db, 'aaaaaaaaaaaa', seq, `gone-${String(seq)}.jpg`, [
                    'tag-shared',
                    'tag-only',
                ])
            }
            // 回收站里的资产在删除相册时不应再次扣减全局标签计数。
            insertAsset(db, 'aaaaaaaaaaaa', 2001, 'trashed.jpg', ['tag-shared'], 123)
            for (let seq = 1; seq <= 5; seq += 1) {
                insertAsset(db, 'bbbbbbbbbbbb', seq, `keep-${String(seq)}.jpg`, ['tag-shared'])
            }
        })
        expect(
            (
                db.prepare('SELECT assets FROM tag_counts WHERE tag_id = ?').get('tag-shared') as {
                    assets: number
                }
            ).assets,
        ).toBe(2005)

        await deleteAlbumDataAsync(db, 'aaaaaaaaaaaa')

        expect(
            db.prepare('SELECT COUNT(*) AS n FROM albums WHERE id = ?').get('aaaaaaaaaaaa'),
        ).toEqual({ n: 0 })
        expect(
            db.prepare('SELECT COUNT(*) AS n FROM assets WHERE album_id = ?').get('aaaaaaaaaaaa'),
        ).toEqual({ n: 0 })
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM asset_tags WHERE album_id = ?')
                .get('aaaaaaaaaaaa'),
        ).toEqual({ n: 0 })
        expect(
            db.prepare('SELECT COUNT(*) AS n FROM assets WHERE album_id = ?').get('bbbbbbbbbbbb'),
        ).toEqual({ n: 5 })
        const shared = db
            .prepare('SELECT assets FROM tag_counts WHERE tag_id = ?')
            .get('tag-shared') as { assets: number }
        expect(shared.assets).toBe(5)
        const only = db
            .prepare('SELECT assets FROM tag_counts WHERE tag_id = ?')
            .get('tag-only') as { assets: number }
        expect(only.assets).toBe(0)
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM asset_tag_search WHERE album_id = ?')
                .get('aaaaaaaaaaaa'),
        ).toEqual({ n: 0 })
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM asset_tag_search WHERE album_id = ?')
                .get('bbbbbbbbbbbb'),
        ).toEqual({ n: 5 })
        expect(
            db
                .prepare(
                    'SELECT COUNT(*) AS n FROM asset_filename_fts WHERE asset_filename_fts MATCH ?',
                )
                .get('"gone-1"'),
        ).toEqual({ n: 0 })
        expect(
            db
                .prepare(
                    'SELECT COUNT(*) AS n FROM asset_filename_fts WHERE asset_filename_fts MATCH ?',
                )
                .get('"keep-1"'),
        ).toEqual({ n: 1 })

        // 删除后触发器应完整恢复：新增资产能继续更新计数与搜索索引。
        db.transaction(() => {
            insertAsset(db, 'bbbbbbbbbbbb', 6, 'after-delete.jpg', ['tag-shared'])
        })
        expect(
            (
                db.prepare('SELECT assets FROM tag_counts WHERE tag_id = ?').get('tag-shared') as {
                    assets: number
                }
            ).assets,
        ).toBe(6)
        expect(
            db
                .prepare(
                    'SELECT COUNT(*) AS n FROM asset_filename_fts WHERE asset_filename_fts MATCH ?',
                )
                .get('"after-delete"'),
        ).toEqual({ n: 1 })
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM asset_tag_search WHERE album_id = ?')
                .get('bbbbbbbbbbbb'),
        ).toEqual({ n: 6 })
    })

    it('小相册走增量清理路径并保留其它相册数据', () => {
        const db = createFixture()
        db.transaction(() => {
            insertAsset(db, 'aaaaaaaaaaaa', 1, 'remove-me.jpg', ['tag-shared', 'tag-only'])
            insertAsset(db, 'bbbbbbbbbbbb', 1, 'stay-here.jpg', ['tag-shared'])
        })
        deleteAlbumData(db, 'aaaaaaaaaaaa')
        expect(
            db.prepare('SELECT COUNT(*) AS n FROM assets WHERE album_id = ?').get('aaaaaaaaaaaa'),
        ).toEqual({ n: 0 })
        expect(
            db.prepare('SELECT COUNT(*) AS n FROM assets WHERE album_id = ?').get('bbbbbbbbbbbb'),
        ).toEqual({ n: 1 })
        const shared = db
            .prepare('SELECT assets FROM tag_counts WHERE tag_id = ?')
            .get('tag-shared') as { assets: number }
        expect(shared.assets).toBe(1)
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM asset_tag_search WHERE album_id = ?')
                .get('aaaaaaaaaaaa'),
        ).toEqual({ n: 0 })
        expect(
            db
                .prepare(
                    'SELECT COUNT(*) AS n FROM asset_filename_fts WHERE asset_filename_fts MATCH ?',
                )
                .get('"remove-me"'),
        ).toEqual({ n: 0 })
    })
})
