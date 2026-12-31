import { createHash } from 'node:crypto'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../../src/main/data/album/registry.ts'
import {
    closeAllAlbumStores,
    openAlbumStore,
} from '../../../../../src/main/data/album/album-store.ts'
import { duplicateSha256Query, previewImport } from '../../../../../src/main/data/import/preview.ts'
import { runImport } from '../../../../../src/main/data/import/service.ts'
import { copyFileAndHash, hashFile } from '../../../../../src/main/data/import/hash.ts'
import {
    flushKnownSha256Cache,
    importSha256CachePath,
    lookupKnownSha256,
    rememberKnownSha256,
    resetKnownSha256CacheForTests,
} from '../../../../../src/main/data/import/sha-cache.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    resetKnownSha256CacheForTests()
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

/**
 * 计算字节内容的 SHA-256。
 *
 * @param data 文件字节
 * @returns 十六进制摘要
 */
function sha256Of(data: Buffer): string {
    return createHash('sha256').update(data).digest('hex')
}

/**
 * 建立带相册包、数据根与 app.db 的测试环境。
 *
 * @returns 路径、数据库与导入依赖
 */
function setupAlbum(): {
    work: string
    dataRoot: string
    database: AppDatabase
    root: string
    albumId: number
    base: {
        database: AppDatabase
        dataDir: string
        mediaRoot: string
        albumId: number
        deviceId: string
    }
} {
    const work = mkdtempSync(join(tmpdir(), 'picturex-import-hash-'))
    dirs.push(work)
    const dataRoot = join(work, 'data')
    mkdirSync(dataRoot, { recursive: true })
    const database = openAppDatabase(join(dataRoot, 'app.db'))
    databases.push(database)
    const root = join(work, 'album')
    const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: '测试' })
    createAlbumPackage(root, { name: '测试', albumId })
    return {
        work,
        dataRoot,
        database,
        root,
        albumId,
        base: {
            database,
            dataDir: join(root, '.px'),
            mediaRoot: root,
            albumId,
            deviceId: 'test-device',
        },
    }
}

describe('预览与正式导入共享哈希缓存', () => {
    it('预览后导入复用已知摘要、不重复哈希，且去重结果一致', async () => {
        const { work, dataRoot, database, albumId, base } = setupAlbum()
        const initial = join(work, 'initial')
        mkdirSync(initial, { recursive: true })
        const existingBytes = Buffer.concat([png, Buffer.from('existing')])
        writeFileSync(join(initial, 'orig.png'), existingBytes)
        const first = await runImport(base, { sourceRoot: initial })
        expect(first.imported).toBe(1)

        const source = join(work, 'source')
        mkdirSync(source, { recursive: true })
        const bytesA = Buffer.concat([png, Buffer.from('-a')])
        const bytesB = Buffer.concat([png, Buffer.from('-b')])
        writeFileSync(join(source, 'dup-existing.png'), existingBytes)
        writeFileSync(join(source, 'photo-a.png'), bytesA)
        writeFileSync(join(source, 'photo-b.png'), bytesB)
        // 同名语义（副本/copy）会触发 auto 模式的“原件接管副本”，这里用中性文件名锁定纯内容去重。
        writeFileSync(join(source, 'photo-a-dup.png'), bytesA)

        let previewHashCalls = 0
        const preview = await previewImport(database, albumId, source, [], {
            hashFile: (path, signal) => {
                previewHashCalls += 1
                return hashFile(path, signal)
            },
        })
        expect(preview).toEqual({
            total: 4,
            bytes: existingBytes.length + bytesA.length + bytesB.length + bytesA.length,
            duplicates: 2,
            hashed: 4,
        })
        expect(previewHashCalls).toBe(4)
        expect(existsSync(importSha256CachePath(dataRoot))).toBe(true)

        // 模拟进程重启：清掉内存态，导入只能从持久化文件恢复已知摘要。
        resetKnownSha256CacheForTests()
        let copyAndHashCalls = 0
        const summary = await runImport(
            {
                ...base,
                copyAndHash: (sourcePath, destinationPath, signal) => {
                    copyAndHashCalls += 1
                    return copyFileAndHash(sourcePath, destinationPath, signal)
                },
            },
            { sourceRoot: source },
        )
        expect(copyAndHashCalls).toBe(0)
        expect(summary).toMatchObject({
            total: preview.total,
            imported: 2,
            duplicated: preview.duplicates,
            failed: 0,
            cancelled: false,
        })
        const rows = openAlbumStore(database, albumId).listFiles()
        expect(rows).toHaveLength(3)
        expect(rows.find((row) => row.storage_key === 'orig.png')?.sha256).toBe(
            sha256Of(existingBytes),
        )
        const keptPhotoA = rows.filter(
            (row) => row.storage_key === 'photo-a.png' || row.storage_key === 'photo-a-dup.png',
        )
        expect(keptPhotoA).toHaveLength(1)
        expect(keptPhotoA[0]?.sha256).toBe(sha256Of(bytesA))
        expect(rows.find((row) => row.storage_key === 'photo-b.png')?.sha256).toBe(sha256Of(bytesB))
        expect(rows.find((row) => row.storage_key === 'dup-existing.png')).toBeUndefined()

        // 再次预览全部命中持久化缓存，不再读盘计算哈希，查重结果保持一致。
        resetKnownSha256CacheForTests()
        let secondPreviewHashCalls = 0
        const secondPreview = await previewImport(database, albumId, source, [], {
            hashFile: (path, signal) => {
                secondPreviewHashCalls += 1
                return hashFile(path, signal)
            },
        })
        expect(secondPreviewHashCalls).toBe(0)
        // 导入后 4 个源文件都能在相册活动资产里按哈希命中：已存在 1 + 上一步入库 3。
        expect(secondPreview.duplicates).toBe(4)
        expect(secondPreview.hashed).toBe(4)
    })

    it('源文件改写（大小相同但 mtime 变化）后缓存失效并重新计算', async () => {
        const { work, dataRoot, database, albumId, base } = setupAlbum()
        const source = join(work, 'source')
        mkdirSync(source, { recursive: true })
        const file = join(source, 'a.png')
        const past = new Date(Date.now() - 120_000)
        const version1 = Buffer.concat([png, Buffer.from('v1')])
        const version2 = Buffer.concat([png, Buffer.from('v2')])
        expect(version1.length).toBe(version2.length)
        writeFileSync(file, version1)
        utimesSync(file, past, past)

        const firstPreview = await previewImport(database, albumId, source)
        expect(firstPreview).toEqual({
            total: 1,
            bytes: version1.length,
            duplicates: 0,
            hashed: 1,
        })
        expect(lookupKnownSha256(dataRoot, file, version1.length, past.getTime())).not.toBeNull()

        writeFileSync(file, version2)
        const later = new Date(past.getTime() + 5000)
        utimesSync(file, later, later)

        let copyAndHashCalls = 0
        const summary = await runImport(
            {
                ...base,
                copyAndHash: (sourcePath, destinationPath, signal) => {
                    copyAndHashCalls += 1
                    return copyFileAndHash(sourcePath, destinationPath, signal)
                },
            },
            { sourceRoot: source },
        )
        expect(copyAndHashCalls).toBe(1)
        expect(summary.imported).toBe(1)
        const rows = openAlbumStore(database, albumId).listFiles()
        expect(rows).toHaveLength(1)
        expect(rows[0]?.sha256).toBe(sha256Of(version2))
        expect(rows[0]?.sha256).not.toBe(sha256Of(version1))
    })

    it('源文件大小变化后预览重新哈希', async () => {
        const { work, database, albumId } = setupAlbum()
        const source = join(work, 'source')
        mkdirSync(source, { recursive: true })
        const file = join(source, 'b.png')
        writeFileSync(file, Buffer.concat([png, Buffer.from('1')]))

        let hashCalls = 0
        const countingHash = (path: string, signal?: AbortSignal): Promise<string> => {
            hashCalls += 1
            return hashFile(path, signal)
        }
        expect(
            (await previewImport(database, albumId, source, [], { hashFile: countingHash })).hashed,
        ).toBe(1)
        expect(hashCalls).toBe(1)

        writeFileSync(file, Buffer.concat([png, Buffer.from('12345')]))
        const second = await previewImport(database, albumId, source, [], {
            hashFile: countingHash,
        })
        expect(hashCalls).toBe(2)
        expect(second.bytes).toBe(png.length + 5)
    })
})

describe('导入查重走 sha256 索引', () => {
    it('按内容哈希查活动资产的查询计划命中 file_exts_sha256_idx', () => {
        const { database, albumId } = setupAlbum()
        const store = openAlbumStore(database, albumId)
        const rows = store
            .prepare(`EXPLAIN QUERY PLAN ${duplicateSha256Query(false)}`)
            .all('a'.repeat(64)) as { detail?: unknown }[]
        const detail = rows.map((row) => String(row.detail ?? '')).join('\n')
        expect(detail).toContain('file_exts_sha256_idx')
        expect(detail).not.toMatch(/SCAN album_file_exts/)
    })
})

describe('已知哈希缓存持久化', () => {
    it('缓存文件损坏时忽略旧内容并在落盘后恢复', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-hash-cache-corrupt-'))
        dirs.push(root)
        const file = importSha256CachePath(root)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, '{broken json')
        resetKnownSha256CacheForTests()

        expect(lookupKnownSha256(root, 'C:/photo.png', 10, 1000)).toBeNull()
        const digest = 'a'.repeat(64)
        rememberKnownSha256(root, 'C:/photo.png', 10, 1000, digest)
        expect(lookupKnownSha256(root, 'C:/photo.png', 10, 1000)).toBe(digest)
        await flushKnownSha256Cache(root)
        const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
            version: number
            entries: [string, string][]
        }
        expect(persisted.version).toBe(1)
        expect(persisted.entries).toHaveLength(1)
        expect(persisted.entries[0]?.[1]).toBe(digest)
    })
})
