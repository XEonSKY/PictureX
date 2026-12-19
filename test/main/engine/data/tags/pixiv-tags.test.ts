import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import {
    createOrGetTag,
    listTags,
    setTagDisplayName,
} from '../../../../../src/main/engine/data/tags/index.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时标签数据库。
 *
 * @returns 数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-tags-'))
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

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('Pixiv 标签统一', () => {
    it('原文与译名共用一条标签', () => {
        const db = createDatabase()
        const first = createOrGetTag(db, {
            albumId,
            name: '風景',
            displayName: '风景',
            origin: 'pixiv',
        })
        const second = createOrGetTag(db, {
            albumId,
            name: '风景',
            displayName: '风景',
            origin: 'pixiv',
        })

        expect(second.id).toBe(first.id)
        expect(listTags(db, albumId)).toHaveLength(1)
        expect(second.displayName).toBe('风景')
    })

    it('多语言显示名可写入与读取', () => {
        const db = createDatabase()
        const tag = createOrGetTag(db, {
            albumId,
            name: '風景',
            displayName: '风景',
            displayNames: { 'zh-CN': '风景' },
        })
        const updated = setTagDisplayName(db, tag.id, 'en-US', 'Scenery')
        expect(updated?.displayNames).toEqual({ 'zh-CN': '风景', 'en-US': 'Scenery' })
        expect(listTags(db, albumId)[0]?.displayNames).toEqual({
            'zh-CN': '风景',
            'en-US': 'Scenery',
        })
        expect(setTagDisplayName(db, 'missing', 'en-US', 'x')).toBeNull()
    })
})
