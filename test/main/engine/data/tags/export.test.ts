import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError, tagExportSchema } from '../../../../../src/renderer/contracts'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import { createOrGetTag, listGlobalTags } from '../../../../../src/main/engine/data/tags/tags.ts'
import {
    buildTagExport,
    importTagsFromFile,
    readTagExportFile,
    writeTagExport,
} from '../../../../../src/main/engine/data/tags/export.ts'

const albumId = '0a1b2c3d4e5f'
let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时目录与临时数据库。
 *
 * @returns 已迁移的应用数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-tags-io-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    return database
}

/**
 * 取当前工作目录，缺省时抛错。
 *
 * @returns 临时目录
 */
function currentDir(): string {
    if (!workDir) {
        throw new Error('临时目录尚未创建')
    }
    return workDir
}

/**
 * 在临时目录写出导入用的 JSON 文件。
 *
 * @param name 文件名
 * @param content 文件内容
 * @returns 文件绝对路径
 */
function writeFixture(name: string, content: unknown): string {
    const path = join(currentDir(), name)
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
    return path
}

/**
 * 捕获函数抛出的业务错误码。
 *
 * @param fn 被测函数
 * @returns 错误码；未抛错返回空字符串
 */
function errorCode(fn: () => unknown): string {
    try {
        fn()
        return ''
    } catch (error) {
        return error instanceof AppError ? error.code : 'NOT_APP_ERROR'
    }
}

/**
 * 写入活动资产行：标签计数只统计库内活动资产，绑定前必须先有资产。
 *
 * @param db 数据库
 * @param seqs 资产序号
 * @returns 无
 */
function insertAssets(db: AppDatabase, seqs: readonly number[]): void {
    const insert = db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, added_at)
         VALUES (?, ?, ?, '00000001', ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1024, 1600, 1200, 1)`,
    )
    for (const seq of seqs) {
        const hex = seq.toString(16).padStart(8, '0')
        insert.run(albumId, seq, hex, `00000001-${albumId}-${hex}`, `${hex}.jpg`, `${hex}.jpg`)
    }
}

/**
 * 统计资产标签绑定数。
 *
 * @param db 数据库
 * @returns 绑定行数
 */
function countBindings(db: AppDatabase): number {
    const row = db.prepare('SELECT COUNT(*) AS total FROM asset_tags').get() as { total: number }
    return row.total
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('标签导出', () => {
    it('导出内容保留颜色、多语言显示名与资产数', () => {
        const db = createDatabase()
        const landscape = createOrGetTag(db, {
            name: 'Landscape',
            displayName: '风景',
            displayNames: { en: 'Landscape', ja: '風景' },
            color: '#ff8800',
            now: 1000,
        })
        createOrGetTag(db, { name: 'city', displayName: '城市', now: 2000 })
        insertAssets(db, [1, 2])
        for (const seq of [1, 2]) {
            db.prepare(
                'INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, ?, ?)',
            ).run(albumId, seq, landscape.id, 3000)
        }

        const document = buildTagExport(db, 1_700_000_000_000)

        expect(document.version).toBe(1)
        expect(document.exportedAt).toBe(1_700_000_000_000)
        expect(document.items).toHaveLength(2)
        expect(tagExportSchema.safeParse(document).success).toBe(true)

        const scenic = document.items.find((item) => item.name === 'Landscape')
        expect(scenic).toMatchObject({
            displayName: '风景',
            displayNames: { en: 'Landscape', ja: '風景' },
            color: '#ff8800',
            assetCount: 2,
        })
        const city = document.items.find((item) => item.name === 'city')
        expect(city).toMatchObject({
            displayName: '城市',
            displayNames: {},
            color: null,
            assetCount: 0,
        })
    })

    it('写入目标目录并返回绝对路径与条目数', () => {
        const db = createDatabase()
        createOrGetTag(db, { name: 'landscape', displayName: '风景', now: 1000 })
        const targetDir = join(currentDir(), 'nested', 'export')
        const now = new Date(2026, 10, 28, 9, 5, 7).getTime()

        const result = writeTagExport(db, targetDir, now)

        expect(result.count).toBe(1)
        expect(isAbsolute(result.path)).toBe(true)
        expect(basename(result.path)).toBe('picturex-tags-20261128-090507.json')
        const raw = readFileSync(result.path, 'utf8')
        expect(raw).toContain('\n  "version": 1')
        expect(JSON.parse(raw)).toEqual(buildTagExport(db, now))
    })
})

describe('标签导入', () => {
    it('merge 按同名键更新已有标签并新建缺失标签', () => {
        const db = createDatabase()
        createOrGetTag(db, {
            name: 'landscape',
            displayName: '风景',
            color: '#111111',
            now: 1000,
        })
        const path = writeFixture('merge.json', {
            version: 1,
            exportedAt: 1,
            items: [
                {
                    name: 'Landscape',
                    displayName: '风光',
                    displayNames: { en: 'Landscape' },
                    color: '#22cc44',
                    assetCount: 0,
                },
                { name: 'city', displayName: '城市', displayNames: {}, color: null, assetCount: 0 },
            ],
        })

        const result = importTagsFromFile(db, { path, mode: 'merge' }, 5000)

        expect(result).toEqual({ created: 1, updated: 1, removed: 0, skipped: 0 })
        const tags = listGlobalTags(db)
        expect(tags).toHaveLength(2)
        const landscape = tags.find((tag) => tag.nameKey === 'landscape')
        expect(landscape).toMatchObject({
            displayName: '风光',
            displayNames: { en: 'Landscape' },
            color: '#22cc44',
            updatedAt: 5000,
        })
    })

    it('replace 清空标签与资产绑定后重建', () => {
        const db = createDatabase()
        const first = createOrGetTag(db, { name: 'landscape', now: 1000 })
        createOrGetTag(db, { name: 'city', now: 1000 })
        db.prepare(
            'INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, first.id, 1000)
        const path = writeFixture('replace.json', {
            version: 1,
            exportedAt: 1,
            items: [
                {
                    name: 'portrait',
                    displayName: '人像',
                    displayNames: {},
                    color: null,
                    assetCount: 0,
                },
            ],
        })

        const result = importTagsFromFile(db, { path, mode: 'replace' }, 6000)

        expect(result).toEqual({ created: 1, updated: 0, removed: 2, skipped: 0 })
        const tags = listGlobalTags(db)
        expect(tags).toHaveLength(1)
        expect(tags[0]?.nameKey).toBe('portrait')
        expect(countBindings(db)).toBe(0)
        const cache = db.prepare('SELECT COUNT(*) AS total FROM tags').get() as { total: number }
        expect(cache.total).toBe(0)
    })

    it('文件格式非法抛 BAD_REQUEST，缺失抛 NOT_FOUND', () => {
        const db = createDatabase()
        const broken = writeFixture('broken.json', '{ not json')
        const invalid = writeFixture('invalid.json', { version: 1, items: [] })

        expect(errorCode(() => readTagExportFile(broken))).toBe('BAD_REQUEST')
        expect(errorCode(() => readTagExportFile(invalid))).toBe('BAD_REQUEST')
        expect(errorCode(() => readTagExportFile(join(currentDir(), 'missing.json')))).toBe(
            'NOT_FOUND',
        )
        expect(errorCode(() => importTagsFromFile(db, { path: broken, mode: 'merge' }))).toBe(
            'BAD_REQUEST',
        )
    })

    it('同一文件内同名条目只导入一次并以后者为准', () => {
        const db = createDatabase()
        const path = writeFixture('duplicates.json', {
            version: 1,
            exportedAt: 1,
            items: [
                {
                    name: 'Dup',
                    displayName: '旧名',
                    displayNames: {},
                    color: '#111111',
                    assetCount: 0,
                },
                {
                    name: ' dup ',
                    displayName: '新名',
                    displayNames: { en: 'Dup' },
                    color: '#0000ff',
                    assetCount: 0,
                },
            ],
        })

        const result = importTagsFromFile(db, { path, mode: 'merge' }, 7000)

        expect(result).toEqual({ created: 1, updated: 0, removed: 0, skipped: 0 })
        const tags = listGlobalTags(db)
        expect(tags).toHaveLength(1)
        expect(tags[0]).toMatchObject({
            nameKey: 'dup',
            displayName: '新名',
            displayNames: { en: 'Dup' },
            color: '#0000ff',
        })
    })
})
