import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AppDatabase } from '@picturex/core/db'

/** 快照生成参数。 */
export interface CreateSnapshotOptions {
    /** 相册 ID */
    albumId: string
    /** 设备 ID */
    deviceId: string
    /** 修订号 */
    revision: number
    /** 相册根目录 */
    root: string
    /** 当前时间 */
    now?: number
}

/** 快照结果。 */
export interface SnapshotResult {
    /** 快照绝对路径 */
    path: string
    /** 文件 SHA-256 */
    sha256: string
    /** 修订号 */
    revision: number
}

/** 快照元信息。 */
export interface SnapshotMeta {
    albumId: string
    formatVersion: number
    revision: number
    createdAt: number
    maxAssetSeq: number
}

/** 快照内表结构。 */
const snapshotSchema = `
CREATE TABLE meta (
    album_id TEXT PRIMARY KEY,
    format_version INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    max_asset_seq INTEGER NOT NULL
);
CREATE TABLE assets (
    album_id TEXT NOT NULL, seq INTEGER NOT NULL, seq_hex TEXT NOT NULL,
    origin_device TEXT NOT NULL, global_id TEXT NOT NULL, storage_key TEXT NOT NULL,
    filename TEXT NOT NULL, ext TEXT NOT NULL, mime TEXT NOT NULL, kind TEXT NOT NULL,
    size INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
    duration_ms INTEGER, sha256 TEXT, phash TEXT, taken_at INTEGER,
    added_at INTEGER NOT NULL, deleted_at INTEGER, favorite INTEGER NOT NULL,
    meta_json TEXT NOT NULL, legacy_id TEXT,
    PRIMARY KEY (album_id, seq)
);
CREATE TABLE tags (
    album_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL,
    display_name TEXT NOT NULL, display_names TEXT NOT NULL, origin TEXT NOT NULL,
    color TEXT, asset_count INTEGER NOT NULL, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY (album_id, id)
);
CREATE TABLE asset_tags (
    album_id TEXT NOT NULL, asset_seq INTEGER NOT NULL, tag_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY (album_id, asset_seq, tag_id)
);
`

/** 参与快照的表与列。 */
const tables: readonly { name: string; columns: readonly string[] }[] = [
    {
        name: 'assets',
        columns: [
            'album_id',
            'seq',
            'seq_hex',
            'origin_device',
            'global_id',
            'storage_key',
            'filename',
            'ext',
            'mime',
            'kind',
            'size',
            'width',
            'height',
            'duration_ms',
            'sha256',
            'phash',
            'taken_at',
            'added_at',
            'deleted_at',
            'favorite',
            'meta_json',
            'legacy_id',
        ],
    },
    {
        name: 'tags',
        columns: [
            'album_id',
            'id',
            'name',
            'name_key',
            'display_name',
            'display_names',
            'origin',
            'color',
            'asset_count',
            'created_at',
            'updated_at',
        ],
    },
    {
        name: 'asset_tags',
        columns: ['album_id', 'asset_seq', 'tag_id', 'created_at'],
    },
]

/**
 * 计算文件 SHA-256。
 *
 * @param path 文件路径
 * @returns 十六进制摘要
 */
export function fileSha256(path: string): string {
    // 分块读取：快照可能有数百 MB，整文件读入会直接把内存打满。
    const fd = openSync(path, 'r')
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    try {
        for (;;) {
            const read = readSync(fd, buffer, 0, buffer.length, null)
            if (read === 0) {
                break
            }
            hash.update(buffer.subarray(0, read))
        }
    } finally {
        closeSync(fd)
    }
    return hash.digest('hex')
}

/**
 * 从 `app.db` 生成相册快照。
 *
 * @param database 应用数据库
 * @param options 生成参数
 * @returns 快照结果
 */
export function createSnapshot(
    database: AppDatabase,
    options: CreateSnapshotOptions,
): SnapshotResult {
    const directory = join(options.root, '.px', 'metadata')
    mkdirSync(directory, { recursive: true })
    const name = `snapshot-${String(options.revision).padStart(8, '0')}-${options.deviceId}.db`
    const path = join(directory, name)
    // 先写临时文件再原子替换，避免中途失败留下半个快照。
    const temporary = `${path}.tmp`
    rmSync(temporary, { force: true })

    const snapshot = new DatabaseSync(temporary)
    snapshot.exec(snapshotSchema)

    const maxRow = database
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM assets WHERE album_id = ?')
        .get(options.albumId) as { max_seq: number }
    snapshot
        .prepare(
            `INSERT INTO meta (album_id, format_version, revision, created_at, max_asset_seq)
             VALUES (?, 2, ?, ?, ?)`,
        )
        .run(options.albumId, options.revision, options.now ?? Date.now(), maxRow.max_seq)

    for (const table of tables) {
        const rows = database
            .prepare(`SELECT ${table.columns.join(', ')} FROM ${table.name} WHERE album_id = ?`)
            .all(options.albumId) as Record<string, unknown>[]
        if (rows.length === 0) {
            continue
        }
        const placeholders = table.columns.map(() => '?').join(', ')
        const insert = snapshot.prepare(
            `INSERT INTO ${table.name} (${table.columns.join(', ')}) VALUES (${placeholders})`,
        )
        for (const row of rows) {
            insert.run(
                ...table.columns.map((column) => row[column] as string | number | bigint | null),
            )
        }
    }
    snapshot.close()
    renameSync(temporary, path)

    return { path, sha256: fileSha256(path), revision: options.revision }
}

/**
 * 校验快照文件 SHA-256。
 *
 * @param path 文件路径
 * @param expected 期望摘要
 * @returns 是否一致
 */
export function verifySnapshot(path: string, expected: string): boolean {
    return fileSha256(path) === expected
}

/**
 * 把快照载入 `app.db`。
 *
 * @param database 应用数据库
 * @param path 快照路径
 * @param expectedSha256 期望摘要，提供时先校验
 * @returns 快照元信息
 * @throws {Error} 摘要不一致或文件损坏时抛出
 */
export function loadSnapshot(
    database: AppDatabase,
    path: string,
    expectedSha256?: string,
): SnapshotMeta {
    if (expectedSha256 && !verifySnapshot(path, expectedSha256)) {
        throw new Error('快照 SHA-256 校验失败')
    }
    const snapshot = new DatabaseSync(path)
    try {
        const meta = snapshot.prepare('SELECT * FROM meta').get() as
            | {
                  album_id: string
                  format_version: number
                  revision: number
                  created_at: number
                  max_asset_seq: number
              }
            | undefined
        if (!meta) {
            throw new Error('快照缺少 meta')
        }

        database.transaction(() => {
            for (const table of tables) {
                const rows = snapshot.prepare(`SELECT * FROM ${table.name}`).all() as Record<
                    string,
                    unknown
                >[]
                const placeholders = table.columns.map(() => '?').join(', ')
                const insert = database.prepare(
                    `INSERT OR REPLACE INTO ${table.name}
                     (${table.columns.join(', ')}) VALUES (${placeholders})`,
                )
                for (const row of rows) {
                    insert.run(
                        ...table.columns.map(
                            (column) => row[column] as string | number | bigint | null,
                        ),
                    )
                }
            }
        })

        return {
            albumId: meta.album_id,
            formatVersion: meta.format_version,
            revision: meta.revision,
            createdAt: meta.created_at,
            maxAssetSeq: meta.max_asset_seq,
        }
    } finally {
        snapshot.close()
    }
}
