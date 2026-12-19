import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/engine/data/database'
import { createAlbumPackage } from '../../../../../src/main/engine/data/album/manifest.ts'
import {
    probeAlbumCapabilities,
    readAlbumStatus,
    refreshAlbumState,
    resolveAlbumStatus,
    saveAlbumStatus,
} from '../../../../../src/main/engine/data/album/status.ts'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('相册能力探测', () => {
    it('本地可写目录探测为可写且支持追加与重命名', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-status-'))
        const root = join(workDir, 'album')
        createAlbumPackage(root, { name: '旅行' })

        const capabilities = probeAlbumCapabilities(root)
        expect(capabilities.writable).toBe(true)
        expect(capabilities.appendable).toBe(true)
        expect(capabilities.atomicRename).toBe(true)
        expect(capabilities.ioProfile).toBe('local-ssd')
        expect(resolveAlbumStatus(capabilities, true)).toBe('online')
    })

    it('不可达目录返回离线与只读能力', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-status-'))
        const capabilities = probeAlbumCapabilities(join(workDir, 'missing'))

        expect(capabilities.writable).toBe(false)
        expect(capabilities.ioProfile).toBe('readonly')
        expect(resolveAlbumStatus(capabilities, false)).toBe('offline')
        expect(resolveAlbumStatus(capabilities, true)).toBe('readonly')
    })

    it('刷新状态写入本地索引', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-status-'))
        const root = join(workDir, 'album')
        const album = createAlbumPackage(root, { name: '旅行' })
        database = openAppDatabase(join(workDir, 'app.db'))
        database
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision,
                    capabilities_json, status, last_opened_at, last_synced_at)
                 VALUES (?, ?, '旅行', 2, 0, '{}', 'online', 1, 1)`,
            )
            .run(album.manifest.id, root)

        const result = refreshAlbumState(database, album.manifest.id, root)
        expect(result.status).toBe('online')
        expect(readAlbumStatus(database, album.manifest.id)).toBe('online')

        const row = database
            .prepare('SELECT capabilities_json FROM albums WHERE id = ?')
            .get(album.manifest.id) as { capabilities_json: string }
        expect(JSON.parse(row.capabilities_json)).toMatchObject({ writable: true })

        expect(saveAlbumStatus(database, album.manifest.id, 'readonly')).toBe(true)
        expect(readAlbumStatus(database, album.manifest.id)).toBe('readonly')
        expect(readAlbumStatus(database, 'ffffffffffff')).toBeNull()
    })
})
