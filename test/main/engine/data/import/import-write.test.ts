import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    closeAllAlbumDatabases,
    createAlbumPackage,
} from '../../../../../src/main/engine/data/album/index.ts'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/engine/data/database'
import { probeImageSize } from '../../../../../src/main/engine/data/import/probe.ts'
import { writeAsset } from '../../../../../src/main/engine/data/import/writer.ts'

/** 1×1 透明 PNG。 */
const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const deviceId = '7a3f91c2'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    closeAllAlbumDatabases()
    closeAllAlbumDatabases()
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('写入新格式', () => {
    it('探测 PNG 尺寸', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-write-'))
        const path = join(workDir, 'a.png')
        writeFileSync(path, Buffer.from(pngBase64, 'base64'))
        expect(await probeImageSize(path)).toEqual({ width: 1, height: 1 })
    })

    it('按分区命名落盘并登记资产', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-write-'))
        const root = join(workDir, 'album')
        const album = createAlbumPackage(root, { name: '旅行' })
        database = openAppDatabase(join(workDir, 'app.db'))
        database
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                    status, last_opened_at, last_synced_at)
                 VALUES (?, ?, '旅行', 2, 0, '{}', 'online', 1, 1)`,
            )
            .run(album.manifest.id, root)
        const source = join(workDir, 'source.png')
        writeFileSync(source, Buffer.from(pngBase64, 'base64'))

        const written = await writeAsset({
            database,
            albumId: album.manifest.id,
            dataDir: album.dataDir,
            mediaRoot: album.mediaRootPath,
            sourcePath: source,
            filename: '旅行 照片.png',
            ext: 'png',
            mime: 'image/png',
            kind: 'image',
            size: 68,
            sha256: 'a'.repeat(64),
            originDevice: deviceId,
            now: 1000,
        })

        expect(written.seq).toBe(1)
        expect(written.seqHex).toBe('00000001')
        expect(written.storageKey).toBe('media/01/旅行 照片.png')
        expect(existsSync(written.targetPath)).toBe(true)

        const row = database
            .prepare('SELECT * FROM assets WHERE album_id = ? AND seq = 1')
            .get(album.manifest.id) as Record<string, unknown>
        expect(row).toMatchObject({
            global_id: `${deviceId}-${album.manifest.id}-00000001`,
            width: 1,
            height: 1,
            sha256: 'a'.repeat(64),
            // 原始文件名优先；重名时才在扩展名前追加相册内序号。
            filename: '旅行 照片.png',
            storage_key: 'media/01/旅行 照片.png',
        })
    })

    it('传入 seq 时直接按预分配序号落盘', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-write-'))
        const root = join(workDir, 'album')
        const album = createAlbumPackage(root, { name: '预分配' })
        database = openAppDatabase(join(workDir, 'app.db'))
        database
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                    status, last_opened_at, last_synced_at)
                 VALUES (?, ?, '预分配', 2, 0, '{}', 'online', 1, 1)`,
            )
            .run(album.manifest.id, root)
        const source = join(workDir, 'source.png')
        writeFileSync(source, Buffer.from(pngBase64, 'base64'))

        const written = await writeAsset({
            database,
            albumId: album.manifest.id,
            dataDir: album.dataDir,
            mediaRoot: album.mediaRootPath,
            sourcePath: source,
            filename: 'source.png',
            ext: 'png',
            mime: 'image/png',
            kind: 'image',
            size: 68,
            sha256: 'b'.repeat(64),
            originDevice: deviceId,
            seq: 42,
            now: 1000,
        })

        // 42 → 0x2a；磁盘沿用原始文件名，序号只用于资产标识。
        expect(written.seq).toBe(42)
        expect(written.seqHex).toBe('0000002a')
        expect(written.storageKey).toBe('media/2a/source.png')
        expect(existsSync(written.targetPath)).toBe(true)
    })

    it('预复制文件只做改名，不重复复制', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-write-'))
        const root = join(workDir, 'album')
        const album = createAlbumPackage(root, { name: '预复制' })
        database = openAppDatabase(join(workDir, 'app.db'))
        database
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                    status, last_opened_at, last_synced_at)
                 VALUES (?, ?, '预复制', 2, 0, '{}', 'online', 1, 1)`,
            )
            .run(album.manifest.id, root)
        // 源路径故意不存在：若实现仍去复制源文件就会失败。
        const prepared = join(workDir, 'prepared.bin')
        writeFileSync(prepared, Buffer.from(pngBase64, 'base64'))

        const written = await writeAsset({
            database,
            albumId: album.manifest.id,
            dataDir: album.dataDir,
            mediaRoot: album.mediaRootPath,
            sourcePath: join(workDir, 'missing.png'),
            preparedPath: prepared,
            filename: 'prepared.png',
            ext: 'png',
            mime: 'image/png',
            kind: 'image',
            size: 68,
            width: 1,
            height: 1,
            sha256: 'c'.repeat(64),
            originDevice: deviceId,
            seq: 7,
            now: 1000,
        })

        expect(existsSync(written.targetPath)).toBe(true)
        expect(existsSync(prepared)).toBe(false)
        // 已传入宽高时跳过解码探测，行内记录直接采用给定值。
        const row = database
            .prepare('SELECT width, height FROM assets WHERE album_id = ? AND seq = 7')
            .get(album.manifest.id) as { width: number; height: number }
        expect(row).toMatchObject({ width: 1, height: 1 })
    })
})
