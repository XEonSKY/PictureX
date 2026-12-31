import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
    createAutoWatchScanGate,
    isSelfWrittenPath,
    startAlbumAutoWatch,
    type AlbumDirectoryWatcher,
} from '../../../../src/main/data/album/auto-watch.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []
const disposers: Array<() => void> = []

afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose()
    closeAllAlbumStores()
    for (const database of databases.splice(0)) database.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * 等待条件成立。
 *
 * @param predicate 条件
 * @param timeoutMs 超时
 * @returns 条件成立时 resolve
 */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const started = Date.now()
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error('等待自动监听同步超时')
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
}

describe('相册自动监听增量同步', () => {
    it('扫描门在扫描中收到重复触发时只留下一个待重扫标记', () => {
        const gate = createAutoWatchScanGate()
        expect(gate.tryStart(1)).toBe(true)
        expect(gate.tryStart(1)).toBe(false)
        expect(gate.tryStart(1)).toBe(false)
        expect(gate.isScanning(1)).toBe(true)
        expect(gate.finish(1)).toBe(true)
        expect(gate.isScanning(1)).toBe(false)
        expect(gate.finish(1)).toBe(false)
    })

    it('忽略自身写入路径', () => {
        expect(isSelfWrittenPath('.px/cache.db')).toBe(true)
        expect(isSelfWrittenPath('sub/.px-import-123.jpg')).toBe(true)
        expect(isSelfWrittenPath('photo.tmp')).toBe(true)
        expect(isSelfWrittenPath('photo.jpg')).toBe(false)
        expect(isSelfWrittenPath(null)).toBe(false)
    })

    it('监听回调按文件名增量登记并忽略自身写入', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-watch-'))
        dirs.push(dir)
        const root = join(dir, 'media')
        mkdirSync(root)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumId = insertAlbumRecord(database, { path: root, type: 'link', name: 'Watch' })
        let listener: ((eventType: string, filename: string | Buffer | null) => void) | null = null
        const watcher: AlbumDirectoryWatcher = { close: () => undefined, on: () => undefined }
        disposers.push(
            startAlbumAutoWatch({
                database,
                logger: { info: () => undefined, warn: () => undefined },
                debounceMs: 5,
                watchDirectory: (_root, callback) => {
                    listener = callback
                    return watcher
                },
            }),
        )
        expect(listener).not.toBeNull()
        const emit = listener as unknown as (
            eventType: string,
            filename: string | Buffer | null,
        ) => void

        writeFileSync(join(root, 'incremental.png'), 'not-an-image')
        emit('rename', 'incremental.png')
        await waitFor(() =>
            openAlbumStore(database, albumId)
                .listFiles()
                .some((file) => file.storage_key === 'incremental.png'),
        )
        expect(openAlbumStore(database, albumId).listFiles()).toHaveLength(1)

        writeFileSync(join(root, 'self-written.png'), 'not-an-image')
        emit('rename', '.px-import-self-written.png')
        emit('change', '.px\\self-written.png')
        await new Promise<void>((resolve) => setTimeout(resolve, 80))
        expect(openAlbumStore(database, albumId).listFiles()).toHaveLength(1)
    })

    it('索引版本不兼容重建为空库后自动全量重扫，恢复相册资产', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-watch-rebuild-'))
        dirs.push(dir)
        const root = join(dir, 'media')
        mkdirSync(join(root, '.px'), { recursive: true })
        writeFileSync(join(root, 'recovered.png'), 'not-an-image')
        const legacy = new DatabaseSync(join(root, '.px', 'index.db'))
        legacy.exec('PRAGMA user_version = 3; CREATE TABLE legacy_files (id INTEGER PRIMARY KEY)')
        legacy.close()

        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumId = insertAlbumRecord(database, {
            path: root,
            type: 'normal',
            name: 'Owned',
        })
        disposers.push(
            startAlbumAutoWatch({
                database,
                logger: { info: () => undefined, warn: () => undefined },
                debounceMs: 5,
                watchDirectory: () => ({ close: () => undefined, on: () => undefined }),
            }),
        )

        await waitFor(() =>
            openAlbumStore(database, albumId)
                .listFiles()
                .some((file) => file.storage_key === 'recovered.png'),
        )
        expect(openAlbumStore(database, albumId).listFiles()).toHaveLength(1)
        expect(
            readdirSync(join(root, '.px')).filter((name) =>
                name.startsWith('index.db.incompatible-'),
            ),
        ).toHaveLength(1)
    })
})

describe('相册自动监听离线退避与恢复', () => {
    it('根目录暂时不可见时按退避重试，恢复后自动补扫', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-watch-offline-'))
        dirs.push(dir)
        const root = join(dir, 'removable')
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumId = insertAlbumRecord(database, { path: root, type: 'link', name: 'Removable' })
        disposers.push(
            startAlbumAutoWatch({
                database,
                logger: { info: () => undefined, warn: () => undefined },
                debounceMs: 5,
                offlineRetryBaseMs: 20,
                offlineRetryMaxMs: 40,
                watchDirectory: () => ({ close: () => undefined, on: () => undefined }),
            }),
        )
        await new Promise<void>((resolve) => setTimeout(resolve, 60))
        mkdirSync(root, { recursive: true })
        writeFileSync(join(root, 'recovered.png'), 'not-an-image')
        await waitFor(() =>
            openAlbumStore(database, albumId)
                .listFiles()
                .some((file) => file.storage_key === 'recovered.png'),
        )
        expect(openAlbumStore(database, albumId).listFiles()).toHaveLength(1)
    })
})
