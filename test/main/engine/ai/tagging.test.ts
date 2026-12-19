import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppError } from '../../../../src/renderer/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/engine/data/database'
import { applyAssetTags, getAssetTags } from '../../../../src/main/engine/data/tags'
import {
    captionsToTags,
    createGenerativeClassifier,
    createZeroShotClassifier,
    tagAlbumAssets,
    type GenerativeClassifier,
    type TagClassifier,
} from '../../../../src/main/engine/ai/tagging.ts'

const albumId = '0a1b2c3d4e5f'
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

/**
 * 创建带最小相册与资产数据的临时数据库。
 *
 * @returns 数据库与相册根目录
 */
function createAlbumDatabase(): { db: AppDatabase; root: string } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-tagging-'))
    const root = join(workDir, 'album')
    mkdirSync(root, { recursive: true })

    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version)
             VALUES (?, ?, ?, ?)`,
        )
        .run(albumId, root, '测试相册', 2)
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id,
                storage_key, filename, ext, mime, kind, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            albumId,
            1,
            '00000001',
            '00000001',
            '00000001-0a1b2c3d4e5f-1',
            '0001/00000001.jpg',
            '00000001.jpg',
            'jpg',
            'image/jpeg',
            'image',
            1,
        )
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id,
                storage_key, filename, ext, mime, kind, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            albumId,
            2,
            '00000002',
            '00000001',
            '00000001-0a1b2c3d4e5f-2',
            '0001/00000002.jpg',
            '00000002.jpg',
            'jpg',
            'image/jpeg',
            'image',
            1,
        )

    return { db: database, root }
}

describe('零样本打标', () => {
    it('写入过滤低分标签并统计结果', async () => {
        const { db } = createAlbumDatabase()
        const paths: string[] = []
        const classifier: TagClassifier = async (imagePath) => {
            paths.push(imagePath)
            if (imagePath.endsWith('00000001.jpg')) {
                return [
                    { label: 'landscape', score: 0.9 },
                    { label: 'portrait', score: 0.1 },
                ]
            }
            return [{ label: 'portrait', score: 0.1 }]
        }

        const result = await tagAlbumAssets({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            classifier,
        })

        expect(result).toEqual({ tagged: 1, skipped: 1, failed: 0 })
        expect(paths[0]).toBe(join(workDir as string, 'album', '0001', '00000001.jpg'))
        expect(getAssetTags(db, albumId, 1).map((tag) => tag.name)).toEqual(['landscape'])
        expect(getAssetTags(db, albumId, 2)).toEqual([])
    })

    it('AI 打标只补充标签，保留用户手打标签', async () => {
        const { db } = createAlbumDatabase()
        applyAssetTags(db, albumId, 1, ['自定义'])
        const classifier: TagClassifier = async () => [{ label: 'landscape', score: 0.9 }]

        const result = await tagAlbumAssets({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            classifier,
        })

        expect(result).toEqual({ tagged: 2, skipped: 0, failed: 0 })
        expect(
            getAssetTags(db, albumId, 1)
                .map((tag) => tag.name)
                .sort(),
        ).toEqual(['landscape', '自定义'].sort())
    })

    it('模型目录缺失时抛出 CONFLICT', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-tagging-'))
        const missing = join(workDir, 'models', 'zero-shot')

        expect(() => createZeroShotClassifier(missing)).toThrow(AppError)
        try {
            createZeroShotClassifier(missing)
        } catch (error) {
            expect((error as AppError).code).toBe('CONFLICT')
        }
    })
})

describe('生成式打标', () => {
    it('把描述切分为去停用词且去重的标签', () => {
        const tags = captionsToTags('A brown dog running on the beach with people, a people')

        expect(tags).toEqual(['brown', 'dog', 'running', 'beach', 'people'])
    })

    it('写入生成式描述标签并统计跳过结果', async () => {
        const { db } = createAlbumDatabase()
        const classifier: GenerativeClassifier = async (imagePath) => ({
            text: imagePath.endsWith('00000001.jpg')
                ? 'A brown dog running on the beach with people'
                : 'A photo of the image',
        })

        const result = await tagAlbumAssets({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            mode: 'generative',
            classifier,
        })

        expect(result).toEqual({ tagged: 1, skipped: 1, failed: 0 })
        expect(
            getAssetTags(db, albumId, 1)
                .map((tag) => tag.name)
                .sort(),
        ).toEqual(['beach', 'brown', 'dog', 'people', 'running'])
        expect(getAssetTags(db, albumId, 2)).toEqual([])
    })

    it('生成式模型目录缺失时抛出 CONFLICT', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-tagging-'))
        const missing = join(workDir, 'models', 'generative')

        expect(() => createGenerativeClassifier(missing)).toThrow(AppError)
        try {
            createGenerativeClassifier(missing)
        } catch (error) {
            expect((error as AppError).code).toBe('CONFLICT')
        }
    })
})
