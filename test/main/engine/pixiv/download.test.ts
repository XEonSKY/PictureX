import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openSqliteDatabase } from '../../../../src/main/data/database/sqlite.ts'
import {
    pixivDatabaseSchemaSql,
    pixivDatabaseSchemaVersion,
} from '../../../../src/main/data/database/pixiv-schema.ts'
import type { AppDatabase } from '../../../../src/main/data/database/index.ts'
import type { PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import type { PixivImageCache } from '../../../../src/main/domain/pixiv/image-cache.ts'
import {
    downloadPixivWorks,
    type PixivDownloadClient,
} from '../../../../src/main/domain/pixiv/download.ts'

const dirs: string[] = []

afterEach(() => {
    vi.restoreAllMocks()
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/**
 * 创建临时数据目录。
 *
 * @returns 数据目录绝对路径
 */
function createDataDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-download-'))
    dirs.push(dir)
    return dir
}

/**
 * 打开仅含 Pixiv 表的测试数据库。
 *
 * @param dataDir 数据目录
 * @returns 应用数据库包装与关闭函数
 */
function openPixivDatabase(dataDir: string): { database: AppDatabase; close: () => void } {
    const path = join(dataDir, 'pixiv.db')
    const sqlite = openSqliteDatabase(path, {
        schema: pixivDatabaseSchemaSql,
        schemaVersion: pixivDatabaseSchemaVersion,
        foreignKeys: false,
    })
    // 生产环境的 Pixiv 连接通过临时视图读取核心相册表；测试里给一个空视图。
    sqlite.handle.exec(
        `CREATE TEMP VIEW albums AS
         SELECT 1 AS album_id, '' AS path, 'normal' AS type, '' AS name, 0 AS created_at, 0 AS updated_at
         WHERE 0`,
    )
    const database = {
        handle: sqlite.handle,
        path,
        prepare: (sql: string) => sqlite.prepare(sql),
        transaction: sqlite.transaction,
        close: () => sqlite.close(),
    } as unknown as AppDatabase
    return { database, close: () => sqlite.close() }
}

/**
 * 构造测试用作品详情。
 *
 * @param id 作品 ID
 * @param pages 页数
 * @returns 作品详情
 */
function detailOf(id: string, pages: number): PixivIllustDetail {
    return {
        id,
        title: `作品 ${id}`,
        userName: '画师',
        userId: '42',
        authorAvatarUrl: null,
        pageCount: pages,
        urls: Array.from({ length: pages }, (_, index) => `https://img/${id}/${index}.jpg`),
        thumbUrl: `https://img/${id}/thumb.jpg`,
        tags: ['风景', '海边'],
        translatedTags: ['landscape'],
        isUgoira: false,
    }
}

/**
 * 构造只返回固定字节的图片缓存替身。
 *
 * @returns 图片缓存替身
 */
function createImageCache(): PixivImageCache {
    return {
        ensure: async (request: { url: string }) => ({ key: request.url, ext: 'jpg' }),
        read: async () => Buffer.from(`bytes:${Date.now().toString()}`),
    } as unknown as PixivImageCache
}

describe('Pixiv 批量下载到文件夹', () => {
    it('按作品分页落盘并返回统计，收藏与进度回调按预期触发', async () => {
        const dataDir = createDataDir()
        const targetDir = join(dataDir, 'out')
        const { database, close } = openPixivDatabase(dataDir)
        try {
            const details = new Map([
                ['123456', detailOf('123456', 2)],
                ['654321', detailOf('654321', 1)],
            ])
            const bookmark = vi.fn().mockResolvedValue(undefined)
            const client: PixivDownloadClient = {
                illustDetail: async (id) => {
                    const detail = details.get(id)
                    if (!detail) {
                        throw new Error(`missing ${id}`)
                    }
                    return detail
                },
                setBookmark: bookmark,
            }
            const progress: [number, number][] = []
            const ingested = vi.fn()
            const result = await downloadPixivWorks({
                database,
                dataDir,
                client,
                imageCache: createImageCache(),
                illustIds: ['123456', '654321'],
                target: { kind: 'folder', dir: targetDir },
                ugoiraToGif: true,
                bookmarkAfter: true,
                onProgress: (done, total) => progress.push([done, total]),
                onWorkIngested: ingested,
            })
            expect(result).toMatchObject({
                works: 2,
                pages: 3,
                failed: 0,
                failedIllustIds: [],
                bookmarked: 2,
                albumId: null,
                dir: targetDir,
                partial: false,
                missingPages: 0,
            })
            expect(progress).toEqual([
                [1, 2],
                [2, 2],
            ])
            expect(ingested).toHaveBeenCalledTimes(2)
            expect(bookmark).toHaveBeenCalledTimes(2)
            expect(readdirSync(targetDir).sort()).toEqual([
                '123456_p0.jpg',
                '123456_p1.jpg',
                '654321_p0.jpg',
            ])
        } finally {
            close()
        }
    })

    it('已存在的同名文件不覆盖也不计入新增文件数', async () => {
        const dataDir = createDataDir()
        const targetDir = join(dataDir, 'out')
        mkdirSync(targetDir, { recursive: true })
        writeFileSync(join(targetDir, '123456_p0.jpg'), 'existing')
        const { database, close } = openPixivDatabase(dataDir)
        try {
            const client: PixivDownloadClient = {
                illustDetail: async () => detailOf('123456', 2),
            }
            const result = await downloadPixivWorks({
                database,
                dataDir,
                client,
                imageCache: createImageCache(),
                illustIds: ['123456'],
                target: { kind: 'folder', dir: targetDir },
                ugoiraToGif: true,
                bookmarkAfter: false,
            })
            expect(result).toMatchObject({ works: 1, pages: 1, failed: 0, partial: false })
            expect(readdirSync(targetDir).sort()).toEqual(['123456_p0.jpg', '123456_p1.jpg'])
        } finally {
            close()
        }
    })

    it('单个作品失败只记入失败列表，不影响其余作品', async () => {
        const dataDir = createDataDir()
        const targetDir = join(dataDir, 'out')
        const { database, close } = openPixivDatabase(dataDir)
        try {
            const client: PixivDownloadClient = {
                illustDetail: async (id) => {
                    if (id === '000001') {
                        throw new Error('上游不可用')
                    }
                    return detailOf(id, 1)
                },
            }
            const result = await downloadPixivWorks({
                database,
                dataDir,
                client,
                imageCache: createImageCache(),
                illustIds: ['000001', '123456'],
                target: { kind: 'folder', dir: targetDir },
                ugoiraToGif: true,
                bookmarkAfter: false,
            })
            expect(result).toMatchObject({
                works: 1,
                pages: 1,
                failed: 1,
                failedIllustIds: ['000001'],
            })
        } finally {
            close()
        }
    })

    it('目标相册不存在时在开始前抛出 NOT_FOUND', async () => {
        const dataDir = createDataDir()
        const { database, close } = openPixivDatabase(dataDir)
        try {
            const client: PixivDownloadClient = {
                illustDetail: async () => detailOf('123456', 1),
            }
            await expect(
                downloadPixivWorks({
                    database,
                    dataDir,
                    client,
                    imageCache: createImageCache(),
                    illustIds: ['123456'],
                    target: { kind: 'album', albumId: 999 },
                    ugoiraToGif: true,
                    bookmarkAfter: false,
                }),
            ).rejects.toMatchObject({ code: 'NOT_FOUND' })
        } finally {
            close()
        }
    })
})
