import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../src/database/index.ts'
import {
    createLqip,
    createLqipFromFile,
    readJpegThumbnail,
    saveLqip,
} from '../../src/media/index.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时数据库与相册行。
 *
 * @returns 数据库
 */
function setup(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-lqip-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, '', '相册', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(albumId)
    return database
}

/**
 * 直接查询 LQIP 落库行，避免依赖尚未接线的读取接口。
 *
 * @param db 数据库
 * @param seq 资产序号
 * @returns 落库行；不存在返回 undefined
 */
function readRow(
    db: AppDatabase,
    seq: number,
): { hash: string; color: string; width: number; height: number; updated_at: number } | undefined {
    return db
        .prepare(
            `SELECT hash, color, width, height, updated_at FROM asset_lqip
             WHERE album_id = ? AND asset_seq = ?`,
        )
        .get(albumId, seq) as
        | { hash: string; color: string; width: number; height: number; updated_at: number }
        | undefined
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('LQIP', () => {
    it('写入并按主键覆盖记录', () => {
        const db = setup()
        saveLqip(
            db,
            albumId,
            1,
            { hash: 'aGVsbG8=', color: '#123456', width: 100, height: 80 },
            2000,
        )
        expect(readRow(db, 1)).toEqual({
            hash: 'aGVsbG8=',
            color: '#123456',
            width: 100,
            height: 80,
            updated_at: 2000,
        })
        expect(readRow(db, 2)).toBeUndefined()

        saveLqip(db, albumId, 1, { hash: 'd29ybGQ=', color: '#654321', width: 10, height: 8 }, 3000)
        expect(readRow(db, 1)).toMatchObject({
            hash: 'd29ybGQ=',
            color: '#654321',
            updated_at: 3000,
        })
    })

    it('非 JPEG 文件退化为纯色占位', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-lqip-'))
        const path = join(workDir, 'a.png')
        writeFileSync(path, Buffer.from('not-an-image'))
        expect(readJpegThumbnail(path)).toBeNull()
        expect(createLqipFromFile(path, 10, 20)).toEqual({
            hash: '',
            color: '#808080',
            width: 10,
            height: 20,
        })
    })

    it('为资产生成并保存 LQIP', () => {
        const db = setup()
        const path = join(workDir as string, 'a.png')
        writeFileSync(path, Buffer.from('x'))
        const record = createLqip({
            database: db,
            albumId,
            assetSeq: 7,
            path,
            width: 32,
            height: 48,
        })
        expect(readRow(db, 7)).toMatchObject(record)
        expect(record.width).toBe(32)
    })
})
