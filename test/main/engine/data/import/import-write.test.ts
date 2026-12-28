import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../../src/main/data/album/registry.ts'
import {
    closeAllAlbumStores,
    openAlbumStore,
} from '../../../../../src/main/data/album/album-store.ts'
import { runImport } from '../../../../../src/main/data/import/service.ts'
import { copyFileAndHash } from '../../../../../src/main/data/import/hash.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllAlbumStores()
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
)

describe('导入落盘', () => {
    it('文件落到相册根目录并登记，临时目录不残留', async () => {
        const work = mkdtempSync(join(tmpdir(), 'picturex-import-write-'))
        dirs.push(work)
        const engineDataDir = join(work, 'data')
        mkdirSync(engineDataDir, { recursive: true })
        const database = openAppDatabase(join(engineDataDir, 'app.db'))
        databases.push(database)
        const root = join(work, 'album')
        const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: '测试' })
        createAlbumPackage(root, { name: '测试', albumId })
        const source = join(work, 'source')
        mkdirSync(source, { recursive: true })
        const count = 40
        for (let index = 0; index < count; index += 1) {
            writeFileSync(
                join(source, `photo-${String(index)}.png`),
                Buffer.concat([png, Buffer.from([index])]),
            )
        }

        const destinations: string[] = []
        const summary = await runImport(
            {
                database,
                dataDir: join(root, '.px'),
                mediaRoot: root,
                albumId,
                deviceId: 'test-device',
                copyAndHash: (sourcePath, destinationPath, signal) => {
                    destinations.push(destinationPath)
                    return copyFileAndHash(sourcePath, destinationPath, signal)
                },
            },
            { sourceRoot: source },
        )

        expect(summary).toMatchObject({
            total: count,
            imported: count,
            failed: 0,
            cancelled: false,
        })
        const landed = readdirSync(root).filter((name) => name.endsWith('.png'))
        expect(landed).toHaveLength(count)
        const rows = openAlbumStore(database, albumId).listFiles()
        expect(rows).toHaveLength(count)
        expect(rows.every((row) => existsSync(join(root, row.storage_key)))).toBe(true)
        // 复制写入直接发生在相册根目录的隐藏临时文件，不经 .px 中转。
        expect(destinations).toHaveLength(count)
        expect(
            destinations.every(
                (path) => dirname(path) === root && basename(path).startsWith('.px-import-'),
            ),
        ).toBe(true)
        const scratch = join(root, '.px', 'backup', 'tmp')
        expect(existsSync(scratch) ? readdirSync(scratch) : []).toEqual([])
        expect(readdirSync(root).filter((name) => name.startsWith('.px-import-'))).toEqual([])
    })

    it('已有同名资产时再次导入仍落盘在相册根目录', async () => {
        const work = mkdtempSync(join(tmpdir(), 'picturex-import-overwrite-'))
        dirs.push(work)
        const engineDataDir = join(work, 'data')
        mkdirSync(engineDataDir, { recursive: true })
        const database = openAppDatabase(join(engineDataDir, 'app.db'))
        databases.push(database)
        const root = join(work, 'album')
        const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: '测试' })
        createAlbumPackage(root, { name: '测试', albumId })
        const first = join(work, 'first')
        const second = join(work, 'second')
        mkdirSync(first, { recursive: true })
        mkdirSync(second, { recursive: true })
        writeFileSync(join(first, 'same.png'), Buffer.concat([png, Buffer.from('old')]))
        writeFileSync(join(second, 'same.png'), Buffer.concat([png, Buffer.from('new')]))
        const base = {
            database,
            dataDir: join(root, '.px'),
            mediaRoot: root,
            albumId,
            deviceId: 'test-device',
        }

        expect((await runImport(base, { sourceRoot: first })).imported).toBe(1)
        const secondSummary = await runImport(base, { sourceRoot: second })

        expect(secondSummary.imported).toBe(1)
        const rows = openAlbumStore(database, albumId).listFiles()
        expect(rows).toHaveLength(2)
        expect(rows.every((row) => existsSync(join(root, row.storage_key)))).toBe(true)
        const scratch = join(root, '.px', 'backup', 'tmp')
        expect(existsSync(scratch) ? readdirSync(scratch) : []).toEqual([])
    })

    it('overwrite 覆盖同名文件后沿用原文件名，旧文件进入回收站', async () => {
        const work = mkdtempSync(join(tmpdir(), 'picturex-import-overwrite-mode-'))
        dirs.push(work)
        const engineDataDir = join(work, 'data')
        mkdirSync(engineDataDir, { recursive: true })
        const database = openAppDatabase(join(engineDataDir, 'app.db'))
        databases.push(database)
        const root = join(work, 'album')
        const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: '测试' })
        createAlbumPackage(root, { name: '测试', albumId })
        const first = join(work, 'first')
        const second = join(work, 'second')
        mkdirSync(first, { recursive: true })
        mkdirSync(second, { recursive: true })
        writeFileSync(join(first, 'same.png'), Buffer.concat([png, Buffer.from('old')]))
        writeFileSync(join(second, 'same.png'), Buffer.concat([png, Buffer.from('new')]))
        const base = {
            database,
            dataDir: join(root, '.px'),
            mediaRoot: root,
            albumId,
            deviceId: 'test-device',
        }

        await runImport(base, { sourceRoot: first })
        const summary = await runImport(base, { sourceRoot: second, onDuplicate: 'overwrite' })

        expect(summary.imported).toBe(1)
        const rows = openAlbumStore(database, albumId).listFiles()
        expect(rows).toHaveLength(1)
        expect(rows[0]?.storage_key).toBe('same.png')
        expect(existsSync(join(root, 'same.png'))).toBe(true)
        const trashDir = join(root, '.px', 'trash')
        expect(readdirSync(trashDir).some((name) => name.endsWith('-same.png'))).toBe(true)
    })
})

describe('导入源设备离线中止', () => {
    it('源设备不可用时中止整批队列而不是逐文件耗尽超时', async () => {
        const work = mkdtempSync(join(tmpdir(), 'picturex-import-offline-'))
        dirs.push(work)
        const engineDataDir = join(work, 'data')
        mkdirSync(engineDataDir, { recursive: true })
        const database = openAppDatabase(join(engineDataDir, 'app.db'))
        databases.push(database)
        const root = join(work, 'album')
        const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: '测试' })
        createAlbumPackage(root, { name: '测试', albumId })
        const source = join(work, 'source')
        mkdirSync(source, { recursive: true })
        for (let index = 0; index < 8; index += 1) {
            writeFileSync(join(source, `photo-${String(index)}.png`), png)
        }
        let copyCalls = 0
        await expect(
            runImport(
                {
                    database,
                    dataDir: join(root, '.px'),
                    mediaRoot: root,
                    albumId,
                    deviceId: 'test-device',
                    copyAndHash: async () => {
                        copyCalls += 1
                        throw Object.assign(new Error('ENODEV: device removed'), { code: 'ENODEV' })
                    },
                },
                { sourceRoot: source },
            ),
        ).rejects.toThrow(/设备不可用/)
        expect(copyCalls).toBeLessThan(8)
        expect(openAlbumStore(database, albumId).listFiles()).toHaveLength(0)
    })
})
