import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { albumIndexDatabasePath, closeAllAlbumDatabases } from '../../src/album/album-db.ts'
import {
    legacyIndexDatabasePath,
    legacyMetadataDir,
    migrateAlbumPackage,
} from '../../src/album/migrate.ts'
import {
    getAlbumMeta,
    putAlbumMeta,
    readAlbumSyncState,
    readSequenceState,
} from '../../src/album/sync-state.ts'
import { openAlbumData } from '../../src/album/manifest.ts'
import { albumTrashDir, albumTrashFileName } from '../../src/media/trash.ts'

let workDir: string | undefined

/**
 * 创建临时目录。
 *
 * @returns 目录绝对路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-album-migrate-'))
    return workDir
}

afterEach(() => {
    closeAllAlbumDatabases()
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        workDir = undefined
    }
})

/**
 * 写入一个 0.1.0 布局的相册数据目录与媒体文件。
 *
 * @param options 构造参数
 * @returns 相册根与数据目录
 */
function createLegacyAlbum(options: {
    /** 已删除资产序号；省略时不写入已删除资产 */
    deletedSeq?: number
    /** 序号状态；省略时不写 sequence.json */
    sequence?: { next: number; blockSize: number }
    /** 是否写陈旧导入锁 */
    staleLock?: boolean
    /** 压缩租约；省略时不写 compaction.json */
    compaction?: { deviceId: string; acquiredAt: number; expiresAt: number }
}): { root: string; dataDir: string; storageKey: string } {
    const root = join(createWorkDir(), 'album')
    const dataDir = join(root, '.px')
    mkdirSync(join(legacyMetadataDir(dataDir), 'journal'), { recursive: true })
    const storageKey = '0001/00000001.jpg'
    const mediaPath = join(root, storageKey)
    mkdirSync(join(root, '0001'), { recursive: true })
    writeFileSync(mediaPath, 'legacy-media')

    const db = new DatabaseSync(legacyIndexDatabasePath(dataDir))
    db.exec(`
        CREATE TABLE assets (
            seq INTEGER PRIMARY KEY,
            seq_hex TEXT NOT NULL,
            origin_device TEXT NOT NULL,
            global_id TEXT NOT NULL,
            storage_key TEXT NOT NULL,
            filename TEXT NOT NULL,
            ext TEXT NOT NULL,
            mime TEXT NOT NULL,
            kind TEXT NOT NULL,
            size INTEGER NOT NULL DEFAULT 0,
            width INTEGER NOT NULL DEFAULT 0,
            height INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER,
            sha256 TEXT,
            phash TEXT,
            taken_at INTEGER,
            added_at INTEGER NOT NULL,
            deleted_at INTEGER,
            favorite INTEGER NOT NULL DEFAULT 0,
            meta_json TEXT NOT NULL DEFAULT '{}'
        );
    `)
    db.prepare(
        `INSERT INTO assets (seq, seq_hex, origin_device, global_id, storage_key, filename,
            ext, mime, kind, added_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', ?, ?)`,
    ).run(
        1,
        '00000001',
        '00000001',
        '00000001-0a1b2c3d4e5f-00000001',
        storageKey,
        'a.jpg',
        1000,
        options.deletedSeq === 1 ? 5000 : null,
    )
    db.close()

    if (options.sequence) {
        writeFileSync(
            join(legacyMetadataDir(dataDir), 'sequence.json'),
            `${JSON.stringify({ ...options.sequence, updatedAt: 1234 })}\n`,
        )
    }
    if (options.compaction) {
        writeFileSync(
            join(legacyMetadataDir(dataDir), 'compaction.json'),
            `${JSON.stringify(options.compaction)}\n`,
        )
    }
    if (options.staleLock) {
        writeFileSync(
            join(legacyMetadataDir(dataDir), 'import.lock'),
            `${JSON.stringify({ pid: 2147483647, hostname: 'other-host', startedAt: 1 })}\n`,
        )
    }
    return { root, dataDir, storageKey }
}

describe('0.1.0 相册包迁移', () => {
    it('album.db 升级为 index.db，序号落位 index.db.meta', () => {
        const { root, dataDir } = createLegacyAlbum({
            sequence: { next: 12, blockSize: 256 },
            compaction: { deviceId: '7a3f91c2', acquiredAt: 100, expiresAt: 200 },
            staleLock: true,
        })

        const result = migrateAlbumPackage({ dataDir, mediaRoot: root, now: 9000 })

        expect(result).toMatchObject({ migrated: true, indexDatabase: true, sequence: true })
        expect(existsSync(legacyIndexDatabasePath(dataDir))).toBe(false)
        expect(existsSync(albumIndexDatabasePath(dataDir))).toBe(true)
        expect(existsSync(join(legacyMetadataDir(dataDir), 'import.lock'))).toBe(false)
        expect(result.removedLocks).toBe(1)

        expect(readSequenceState(dataDir)).toMatchObject({ next: 12, blockSize: 256 })
        // 同步子系统已移除：旧租约文件只清理，不再落库。
        expect(existsSync(join(legacyMetadataDir(dataDir), 'compaction.json'))).toBe(false)
        expect(getAlbumMeta(dataDir, 'sequence_next')).toBe('12')

        // 索引库内容随改名保留。
        const index = new DatabaseSync(albumIndexDatabasePath(dataDir))
        try {
            const row = index.prepare('SELECT seq FROM assets').get() as { seq: number }
            expect(row.seq).toBe(1)
        } finally {
            index.close()
        }
    })

    it('已删除资产的文件移入回收站，重复迁移不再执行', () => {
        const { root, dataDir, storageKey } = createLegacyAlbum({ deletedSeq: 1 })

        const first = migrateAlbumPackage({ dataDir, mediaRoot: root })
        expect(first.trashedFiles).toBe(1)
        expect(existsSync(join(root, storageKey))).toBe(false)
        expect(existsSync(join(albumTrashDir(dataDir), albumTrashFileName(1, storageKey)))).toBe(
            true,
        )

        const second = migrateAlbumPackage({ dataDir, mediaRoot: root })
        expect(second.migrated).toBe(false)
        expect(second.trashedFiles).toBe(0)
    })

    it('关联相册不移动媒体文件，只升级数据目录', () => {
        const { root, dataDir, storageKey } = createLegacyAlbum({ deletedSeq: 1 })

        const result = migrateAlbumPackage({ dataDir })

        expect(result.migrated).toBe(true)
        expect(result.trashedFiles).toBe(0)
        expect(existsSync(join(root, storageKey))).toBe(true)
    })

    it('两库并存时合并旧库并删除旧库（不留备份）', () => {
        const { root, dataDir, storageKey } = createLegacyAlbum({})
        // 新代码已先建好 index.db 并写入另一条资产，模拟两库并存。
        const index = new DatabaseSync(albumIndexDatabasePath(dataDir))
        index.exec(
            'CREATE TABLE assets (seq INTEGER PRIMARY KEY, storage_key TEXT NOT NULL, added_at INTEGER NOT NULL, deleted_at INTEGER)',
        )
        index
            .prepare('INSERT INTO assets (seq, storage_key, added_at) VALUES (2, ?, 2000)')
            .run(storageKey)
        index.close()

        const result = migrateAlbumPackage({ dataDir, mediaRoot: root })

        expect(result.migrated).toBe(true)
        const merged = new DatabaseSync(albumIndexDatabasePath(dataDir))
        try {
            expect(merged.prepare('SELECT COUNT(*) AS total FROM assets').get()).toEqual({
                total: 2,
            })
        } finally {
            merged.close()
        }
        expect(existsSync(legacyIndexDatabasePath(dataDir))).toBe(false)
        expect(existsSync(join(dataDir, 'backup'))).toBe(false)
    })

    it('扁平化 .px：顶层只留库与 trash，旧目录直接清理', () => {
        const { root, dataDir, storageKey } = createLegacyAlbum({
            deletedSeq: 1,
            sequence: { next: 5, blockSize: 256 },
        })
        mkdirSync(join(dataDir, 'thumbs'), { recursive: true })
        writeFileSync(join(dataDir, 'thumbs', 'tiny.pack'), 'PXTHUMB1')
        mkdirSync(join(dataDir, 'tmp'), { recursive: true })
        writeFileSync(join(dataDir, 'tmp', 'scratch.bin'), 'x')
        writeFileSync(join(dataDir, 'album.json.bak-1'), '{}')
        // 早期迁移留下的顶层 legacy-backup 也要收进 backup/。
        mkdirSync(join(dataDir, 'legacy-backup'), { recursive: true })
        writeFileSync(join(dataDir, 'legacy-backup', 'old.db'), 'x')

        const result = migrateAlbumPackage({ dataDir, mediaRoot: root, now: 42 })

        expect(result.flattened).toBe(true)
        expect(readdirSync(dataDir).sort()).toEqual(['index.db', 'trash'])
        // 序号已进 index.db.meta，旧 JSON 与临时文件都被清理。
        expect(readSequenceState(dataDir).next).toBe(5)
        expect(existsSync(join(dataDir, 'tmp'))).toBe(false)
        expect(existsSync(join(dataDir, 'backup'))).toBe(false)
        expect(existsSync(join(dataDir, 'album.json.bak-1'))).toBe(false)
        expect(existsSync(join(dataDir, storageKey))).toBe(false)
    })

    it('把 album.json 收敛为纯设置，同步状态转存 index.db.meta', () => {
        const { dataDir } = createLegacyAlbum({})
        writeFileSync(
            join(dataDir, 'album.json'),
            JSON.stringify({
                id: '0a1b2c3d4e5f',
                name: '旧相册',
                formatVersion: 0,
                revision: 3,
                snapshot: 'backup/state/snapshot-00000003-7a3f91c2.db',
                snapshotSha256: 'a'.repeat(64),
                includedSegments: [
                    { device: '7a3f91c2', file: 'seg-1.log', sha256: 'b'.repeat(64) },
                ],
                counts: { assets: 2, tags: 1, pixivLinks: 0 },
                maxAssetSeq: 2,
                assets: [{ seq: 1, globalId: 'g', filename: 'a.jpg' }],
                createdAt: 1,
                updatedAt: 2,
            }),
        )

        const result = migrateAlbumPackage({ dataDir, now: 9 })

        expect(result.slimmedManifest).toBe(true)
        const raw = JSON.parse(readFileSync(join(dataDir, 'album.json'), 'utf8')) as Record<
            string,
            unknown
        >
        expect(Object.keys(raw).sort()).toEqual([
            'createdAt',
            'formatVersion',
            'id',
            'name',
            'updatedAt',
        ])
        const state = readAlbumSyncState(dataDir)
        expect(state.revision).toBe(3)
        expect(state.snapshot).toBe('backup/state/snapshot-00000003-7a3f91c2.db')
        expect(state.includedSegments).toHaveLength(1)
        expect(state.counts.assets).toBe(2)
        expect(state.maxAssetSeq).toBe(2)
    })

    it('已是当前布局时仍会收拢顶层残留目录', () => {
        const { dataDir } = createLegacyAlbum({})
        migrateAlbumPackage({ dataDir, now: 1 })
        // 模拟早期版本把旧库放在顶层 legacy-backup/。
        mkdirSync(join(dataDir, 'legacy-backup'), { recursive: true })
        writeFileSync(join(dataDir, 'legacy-backup', 'album.db'), 'x')

        const second = migrateAlbumPackage({ dataDir, now: 2 })

        expect(second.flattened).toBe(true)
        expect(existsSync(join(dataDir, 'legacy-backup'))).toBe(false)
        expect(existsSync(join(dataDir, 'backup'))).toBe(false)
    })

    it('仅残留 sync.db 时也识别为旧布局并清理', () => {
        const { dataDir } = createLegacyAlbum({})
        migrateAlbumPackage({ dataDir, now: 1 })
        // 旧版把标记写在已被删除的 sync.db 里；这里模拟只剩库文件的场景。
        writeFileSync(join(dataDir, 'sync.db'), 'legacy')
        putAlbumMeta(dataDir, 'layout_version', '0')

        const result = migrateAlbumPackage({ dataDir, now: 2 })

        expect(result.migrated).toBe(true)
        expect(existsSync(join(dataDir, 'sync.db'))).toBe(false)
        expect(getAlbumMeta(dataDir, 'layout_version')).toBe('flat-1')
    })

    it('目录已扁平但清单仍是旧字段时继续收敛', () => {
        const { dataDir } = createLegacyAlbum({})
        // 先完成一次迁移，得到当前布局与标记。
        migrateAlbumPackage({ dataDir, now: 1 })
        writeFileSync(
            join(dataDir, 'album.json'),
            JSON.stringify({
                id: '0a1b2c3d4e5f',
                name: '旧清单',
                formatVersion: 0,
                counts: { assets: 1, tags: 0, pixivLinks: 0 },
                maxAssetSeq: 1,
                assets: [],
                createdAt: 1,
                updatedAt: 1,
            }),
        )

        const second = migrateAlbumPackage({ dataDir, now: 2 })

        expect(second.slimmedManifest).toBe(true)
        const raw = JSON.parse(readFileSync(join(dataDir, 'album.json'), 'utf8')) as Record<
            string,
            unknown
        >
        expect(Object.keys(raw).sort()).toEqual([
            'createdAt',
            'formatVersion',
            'id',
            'name',
            'updatedAt',
        ])
    })

    it('旧清单的非 0 格式版本在迁移后归零并可打开', () => {
        const { dataDir } = createLegacyAlbum({})
        writeFileSync(
            join(dataDir, 'album.json'),
            JSON.stringify({
                id: '0a1b2c3d4e5f',
                name: '待升级相册',
                formatVersion: 3,
                createdAt: 1,
                updatedAt: 2,
            }),
        )

        migrateAlbumPackage({ dataDir, now: 9 })

        const raw = JSON.parse(readFileSync(join(dataDir, 'album.json'), 'utf8')) as {
            formatVersion: number
        }
        expect(raw.formatVersion).toBe(0)
        expect(openAlbumData(dataDir).manifest.formatVersion).toBe(0)
    })

    it('未登记的基线版本跳过迁移', () => {
        const { dataDir } = createLegacyAlbum({})
        putAlbumMeta(dataDir, 'legacy_migrated_at', '0.0.9@1')

        const result = migrateAlbumPackage({ dataDir })

        expect(result.migrated).toBe(false)
        expect(existsSync(join(dataDir, 'backup'))).toBe(false)
    })

    it('旧库处于 WAL 模式时先合并日志再改名', () => {
        const root = join(createWorkDir(), 'wal-album')
        const dataDir = join(root, '.px')
        mkdirSync(dataDir, { recursive: true })
        const db = new DatabaseSync(legacyIndexDatabasePath(dataDir))
        db.exec('PRAGMA journal_mode = WAL')
        db.exec(
            `CREATE TABLE assets (seq INTEGER PRIMARY KEY, storage_key TEXT NOT NULL,
                seq_hex TEXT NOT NULL DEFAULT '', origin_device TEXT NOT NULL DEFAULT '',
                global_id TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL DEFAULT '',
                ext TEXT NOT NULL DEFAULT 'jpg', mime TEXT NOT NULL DEFAULT 'image/jpeg',
                kind TEXT NOT NULL DEFAULT 'image', size INTEGER NOT NULL DEFAULT 0,
                width INTEGER NOT NULL DEFAULT 0, height INTEGER NOT NULL DEFAULT 0,
                added_at INTEGER NOT NULL DEFAULT 0, favorite INTEGER NOT NULL DEFAULT 0,
                meta_json TEXT NOT NULL DEFAULT '{}', duration_ms INTEGER, sha256 TEXT,
                phash TEXT, taken_at INTEGER, deleted_at INTEGER)`,
        )
        db.prepare('INSERT INTO assets (seq, storage_key, added_at) VALUES (1, ?1, 1000)').run(
            'a.jpg',
        )
        db.close()

        migrateAlbumPackage({ dataDir })

        const index = new DatabaseSync(albumIndexDatabasePath(dataDir))
        try {
            expect(index.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' })
            expect(index.prepare('SELECT COUNT(*) AS total FROM assets').get()).toEqual({
                total: 1,
            })
        } finally {
            index.close()
        }
    })
})
