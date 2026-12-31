import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError, looseAlbumRootPath } from '../../../../../src/renderer/contracts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../../src/main/data/album/album-store'
import { readAlbumMeta, writeAlbumMeta } from '../../../../../src/main/data/album/album-meta'
import { convertAlbumKind } from '../../../../../src/main/data/album/convert'
import { createAlbumPackage } from '../../../../../src/main/data/album/manifest'
import { getAlbumRecord, insertAlbumRecord } from '../../../../../src/main/data/album/registry'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database'
import { openSqliteDatabase } from '../../../../../src/main/data/database/sqlite'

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

/**
 * 创建测试用应用数据库。
 *
 * @param dir 临时目录
 * @returns 应用数据库
 */
function openTestDatabase(dir: string): AppDatabase {
    const database = openAppDatabase(join(dir, 'app.db'))
    databases.push(database)
    return database
}

/**
 * 建立带收藏、标签与扩展元数据的关联相册。
 *
 * @param database 应用数据库
 * @param root 相册目录
 * @returns 相册 ID
 */
function seedLinkedAlbum(database: AppDatabase, root: string): number {
    mkdirSync(root, { recursive: true })
    const albumId = insertAlbumRecord(database, { path: root, type: 'link', name: 'Linked' })
    const store = openAlbumStore(database, albumId)
    store.transaction(() => {
        store.insertFile({
            file_id: 1,
            storage_key: 'a.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 100,
            added_at: 100,
            favorite: 1,
            width: 800,
            height: 600,
            phash: 'hash-a',
        })
        store.insertFile({
            file_id: 2,
            storage_key: 'sub/b.mp4',
            mime: 'video/mp4',
            kind: 'video',
            size: 200,
            added_at: 200,
            width: 1920,
            height: 1080,
            duration_ms: 3000,
        })
        const tagId = store.insertTag({
            name: '旅行',
            name_key: '旅行',
            display_name: '旅行',
            created_at: 1,
            updated_at: 1,
        })
        store.attachTag(1, tagId, 5)
    })
    writeAlbumMeta(database, albumId, { pixivMode: true, coverFileId: 2 })
    return albumId
}

/**
 * 建立带收藏、标签与扩展元数据的内置相册。
 *
 * @param database 应用数据库
 * @param root 相册目录
 * @returns 相册 ID
 */
function seedOwnedAlbum(database: AppDatabase, root: string): number {
    const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: 'Owned' })
    createAlbumPackage(root, { name: 'Owned', albumId })
    const store = openAlbumStore(database, albumId)
    store.transaction(() => {
        store.insertFile({
            file_id: 1,
            storage_key: 'a.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 100,
            added_at: 100,
            favorite: 1,
            width: 800,
            height: 600,
            phash: 'hash-a',
        })
        store.insertFile({
            file_id: 2,
            storage_key: 'sub/b.mp4',
            mime: 'video/mp4',
            kind: 'video',
            size: 200,
            added_at: 200,
            width: 1920,
            height: 1080,
            duration_ms: 3000,
        })
        const tagId = store.insertTag({
            name: '旅行',
            name_key: '旅行',
            display_name: '旅行',
            created_at: 1,
            updated_at: 1,
        })
        store.attachTag(1, tagId, 5)
    })
    writeAlbumMeta(database, albumId, { pixivMode: true, coverFileId: 2 })
    return albumId
}

describe('相册形态转换', () => {
    it('关联相册转内置相册后在目录内生成 .px 并完整迁移索引', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-convert-'))
        dirs.push(dir)
        const database = openTestDatabase(dir)
        const root = join(dir, 'media')
        const albumId = seedLinkedAlbum(database, root)

        const result = await convertAlbumKind(database, albumId, 'owned')

        expect(result).toEqual({ changed: true, from: 'link', to: 'normal', assets: 2 })
        expect(getAlbumRecord(database, albumId)?.type).toBe('normal')
        expect(existsSync(join(root, '.px', 'index.json'))).toBe(true)
        expect(existsSync(join(root, '.px', 'index.db'))).toBe(true)

        const meta = readAlbumMeta(database, albumId)
        expect(meta?.pixivMode).toBe(true)
        expect(meta?.coverFileId).toBe(2)
        expect(meta?.counts).toEqual({ files: 2, tags: 1 })
        expect(meta?.maxFileId).toBe(2)
        expect(meta?.sequence.next).toBe(3)

        const store = openAlbumStore(database, albumId)
        expect(store.type).toBe('normal')
        const files = store.listFiles()
        expect(files.map((file) => file.storage_key)).toEqual(['a.jpg', 'sub/b.mp4'])
        expect(files[0]).toMatchObject({
            favorite: 1,
            width: 800,
            height: 600,
            phash: 'hash-a',
        })
        expect(files[1]).toMatchObject({ duration_ms: 3000, width: 1920, height: 1080 })
        const tags = store.listTags()
        expect(tags).toHaveLength(1)
        expect(tags[0]?.name).toBe('旅行')
        expect(store.listFileTagIds(1)).toEqual([tags[0]?.tag_id])

        const linkDb = openSqliteDatabase(join(dir, 'link.db'), { readOnly: true })
        try {
            const remaining = linkDb
                .prepare('SELECT COUNT(*) AS c FROM main.files WHERE album_id = ?')
                .get(albumId) as { c: number }
            expect(remaining.c).toBe(0)
            const metaRow = linkDb
                .prepare('SELECT COUNT(*) AS c FROM main.album_meta WHERE album_id = ?')
                .get(albumId) as { c: number }
            expect(metaRow.c).toBe(0)
        } finally {
            linkDb.close()
        }
    })

    it('关联相册转内置相册时把已有 .px 备份改名而不是覆盖', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-convert-'))
        dirs.push(dir)
        const database = openTestDatabase(dir)
        const root = join(dir, 'media')
        const albumId = seedLinkedAlbum(database, root)
        mkdirSync(join(root, '.px'))
        writeFileSync(join(root, '.px', 'old.txt'), 'legacy')

        await convertAlbumKind(database, albumId, 'owned')

        const backup = readdirSync(root).find((name) => name.startsWith('.px.backup-'))
        expect(backup).toBeDefined()
        expect(existsSync(join(root, backup ?? '', 'old.txt'))).toBe(true)
        expect(openAlbumStore(database, albumId).listFiles()).toHaveLength(2)
    })

    it('内置相册转关联相册后移除 .px 并保留资产、标签与元数据', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-convert-'))
        dirs.push(dir)
        const database = openTestDatabase(dir)
        const root = join(dir, 'owned')
        mkdirSync(root, { recursive: true })
        const albumId = seedOwnedAlbum(database, root)

        const result = await convertAlbumKind(database, albumId, 'linked')

        expect(result).toEqual({ changed: true, from: 'normal', to: 'link', assets: 2 })
        expect(getAlbumRecord(database, albumId)?.type).toBe('link')
        expect(existsSync(join(root, '.px'))).toBe(false)

        const meta = readAlbumMeta(database, albumId)
        expect(meta?.pixivMode).toBe(true)
        expect(meta?.coverFileId).toBe(2)
        expect(meta?.counts).toEqual({ files: 2, tags: 1 })

        const store = openAlbumStore(database, albumId)
        expect(store.type).toBe('link')
        const files = store.listFiles()
        expect(files.map((file) => file.storage_key)).toEqual(['a.jpg', 'sub/b.mp4'])
        expect(files[0]).toMatchObject({
            favorite: 1,
            width: 800,
            height: 600,
            phash: 'hash-a',
        })
        const tags = store.listTags()
        expect(tags).toHaveLength(1)
        expect(store.listFileTagIds(1)).toEqual([tags[0]?.tag_id])
    })

    it('回收站仍有内容时拒绝转为关联相册且保留原相册', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-convert-'))
        dirs.push(dir)
        const database = openTestDatabase(dir)
        const root = join(dir, 'owned')
        mkdirSync(root, { recursive: true })
        const albumId = seedOwnedAlbum(database, root)
        openAlbumStore(database, albumId).updateFile(2, { deleted_at: 999 })

        await expect(convertAlbumKind(database, albumId, 'linked')).rejects.toThrow(AppError)
        await expect(convertAlbumKind(database, albumId, 'linked')).rejects.toThrow(/回收站/)

        expect(getAlbumRecord(database, albumId)?.type).toBe('normal')
        expect(existsSync(join(root, '.px', 'index.db'))).toBe(true)
        expect(openAlbumStore(database, albumId).listFiles({ includeDeleted: true })).toHaveLength(
            2,
        )
    })

    it('全局相册不能转换形态，重复目标形态直接返回未变化', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-convert-'))
        dirs.push(dir)
        const database = openTestDatabase(dir)
        const looseId = insertAlbumRecord(database, {
            path: looseAlbumRootPath,
            type: 'link',
            name: '全局相册',
        })
        await expect(convertAlbumKind(database, looseId, 'owned')).rejects.toMatchObject({
            code: 'BAD_REQUEST',
        })

        const root = join(dir, 'media')
        const albumId = seedLinkedAlbum(database, root)
        await expect(convertAlbumKind(database, albumId, 'linked')).resolves.toEqual({
            changed: false,
            from: 'link',
            to: 'link',
            assets: 0,
        })
    })
})
