import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
    closeAlbumDatabase,
    openAlbumDatabase,
} from '../../../../../src/main/data/album/album-db.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 写入一个旧版 album.json 与旧版 index.db。
 *
 * @returns 相册数据目录
 */
function createLegacyAlbum(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-album-migration-'))
    const dataDir = join(workDir, '.px')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
        join(dataDir, 'album.json'),
        JSON.stringify({
            id: '0a1b2c3d4e5f',
            name: '旧相册',
            formatVersion: 0,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_100_000,
        }),
    )
    const db = new DatabaseSync(join(dataDir, 'index.db'))
    db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE assets (
            seq INTEGER PRIMARY KEY, seq_hex TEXT, origin_device TEXT, global_id TEXT,
            storage_key TEXT, filename TEXT, ext TEXT, mime TEXT, kind TEXT, size INTEGER,
            width INTEGER, height INTEGER, duration_ms INTEGER, sha256 TEXT, phash TEXT,
            taken_at INTEGER, added_at INTEGER, deleted_at INTEGER, favorite INTEGER,
            meta_json TEXT
        );
        CREATE TABLE tags (
            id TEXT PRIMARY KEY, name TEXT, name_key TEXT, display_name TEXT,
            display_names TEXT, origin TEXT, color TEXT, asset_count INTEGER,
            created_at INTEGER, updated_at INTEGER
        );
        CREATE TABLE asset_tags (
            asset_seq INTEGER, tag_id TEXT, created_at INTEGER,
            PRIMARY KEY (asset_seq, tag_id)
        );
    `)
    db.prepare(
        `INSERT INTO meta (key, value) VALUES
            ('album_id', '0a1b2c3d4e5f'), ('name', '旧相册'), ('revision', '3'),
            ('max_asset_seq', '1'), ('counts', '{"assets":1,"tags":1}'),
            ('sequence_next', '5'), ('sequence_block_size', '256'),
            ('updated_at', '1700000100000')`,
    ).run()
    db.prepare(
        `INSERT INTO assets VALUES
            (1, '00000001', '00000001', 'g', 'a.jpg', 'a.jpg', 'jpg', 'image/jpeg', 'image',
             3, 10, 20, NULL, 'sha', 'ph', 1700000000000, 1700000000000, NULL, 0, '{}')`,
    ).run()
    db.prepare(
        `INSERT INTO tags VALUES
            ('t1', '旅行', '旅行', '旅行', '{}', 'local', NULL, 1, 1700000000000, 1700000000000)`,
    ).run()
    db.prepare('INSERT INTO asset_tags VALUES (1, ? , 1700000000000)').run('t1')
    db.close()
    return dataDir
}

describe('旧相册包迁移', () => {
    it('album.json 与旧 index.db 自动转换并保留备份', () => {
        const dataDir = createLegacyAlbum()
        const db = openAlbumDatabase(dataDir)
        try {
            expect(existsSync(join(dataDir, 'index.json'))).toBe(true)
            expect(existsSync(join(dataDir, 'album.json'))).toBe(false)
            expect(existsSync(join(dataDir, 'backup', 'legacy', 'album.json'))).toBe(true)
            expect(existsSync(join(dataDir, 'backup', 'legacy', 'index-v0.db'))).toBe(true)
            const index = JSON.parse(readFileSync(join(dataDir, 'index.json'), 'utf8')) as {
                id: string
                revision: number
                counts: { files: number; tags: number }
                sequence: { next: number }
                createdAt: number
                updatedAt: number
            }
            expect(index).toMatchObject({
                id: '0a1b2c3d4e5f',
                revision: 3,
                counts: { files: 1, tags: 1 },
                sequence: { next: 5 },
                createdAt: 1_700_000_000,
                updatedAt: 1_700_000_100,
            })
            const file = db.prepare('SELECT file_id, filename, added_at FROM files').get() as {
                file_id: number
                filename: string
                added_at: number
            }
            expect(file).toEqual({ file_id: 1, filename: 'a.jpg', added_at: 1_700_000_000 })
            const ext = db
                .prepare('SELECT taken_at, width FROM file_exts WHERE file_id = 1')
                .get() as { taken_at: number; width: number }
            expect(ext).toEqual({ taken_at: 1_700_000_000, width: 10 })
            const tag = db.prepare('SELECT tag_id, name FROM tags').get() as {
                tag_id: number
                name: string
            }
            expect(tag.tag_id).toBeGreaterThan(0)
            expect(tag.name).toBe('旅行')
            expect(db.prepare('SELECT file_id, tag_id FROM file_tags').get()).toEqual({
                file_id: 1,
                tag_id: tag.tag_id,
            })
        } finally {
            closeAlbumDatabase(dataDir)
        }
    })
})
