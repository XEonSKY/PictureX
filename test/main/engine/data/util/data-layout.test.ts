import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    cleanupLegacyDataLayout,
    DATA_LAYOUT_DIRS,
    LEGACY_DATA_ENTRIES,
} from '../../../../../src/main/engine/data/util/data-layout.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('运行时数据目录旧版清理', () => {
    it('删除 plugin-data 套娃目录与旧 Pixiv 缓存残留，保留规范目录与根文件', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-data-layout-'))
        // 旧版残留：plugin-data/pixiv/cache.db、旧 cache/pixiv、旧 pixiv.json、pixiv/cache。
        mkdirSync(join(workDir, 'plugin-data', 'pixiv'), { recursive: true })
        writeFileSync(join(workDir, 'plugin-data', 'pixiv', 'cache.db'), 'legacy')
        mkdirSync(join(workDir, 'cache', 'pixiv', 'thumb'), { recursive: true })
        writeFileSync(join(workDir, 'cache', 'pixiv-online-cache.json'), '{}')
        mkdirSync(join(workDir, 'pixiv', 'cache', 'thumb'), { recursive: true })
        writeFileSync(join(workDir, 'pixiv.json'), '{}')
        // 规范内容：数据库、缩略图缓存、pixiv pack 目录、日志、关联相册。
        writeFileSync(join(workDir, 'app.db'), 'db')
        writeFileSync(join(workDir, 'thumbs.db'), 'thumbs')
        mkdirSync(join(workDir, 'cache', 'video-frame'), { recursive: true })
        writeFileSync(join(workDir, 'cache', 'video-frame', 'a.jpg'), 'frame')
        mkdirSync(join(workDir, 'pixiv', 'profile'), { recursive: true })
        writeFileSync(join(workDir, 'pixiv', 'cache.db'), 'pixiv')
        mkdirSync(join(workDir, 'logs'), { recursive: true })
        mkdirSync(join(workDir, 'link', 'album'), { recursive: true })

        cleanupLegacyDataLayout(workDir)

        for (const legacy of LEGACY_DATA_ENTRIES) {
            expect(existsSync(join(workDir, legacy))).toBe(false)
        }
        expect(existsSync(join(workDir, 'plugin-data'))).toBe(false)
        expect(existsSync(join(workDir, 'app.db'))).toBe(true)
        expect(existsSync(join(workDir, 'thumbs.db'))).toBe(true)
        expect(existsSync(join(workDir, 'cache', 'video-frame', 'a.jpg'))).toBe(true)
        expect(existsSync(join(workDir, 'pixiv', 'profile'))).toBe(true)
        expect(existsSync(join(workDir, 'pixiv', 'cache.db'))).toBe(true)
        expect(existsSync(join(workDir, 'logs'))).toBe(true)
        expect(existsSync(join(workDir, 'link', 'album'))).toBe(true)
    })

    it('规范子目录名集中定义，重复清理幂等', () => {
        expect(DATA_LAYOUT_DIRS).toMatchObject({
            cache: 'cache',
            logs: 'logs',
            link: 'link',
            models: 'models',
            albums: 'albums',
            exports: 'exports',
            pixiv: 'pixiv',
        })
        const dir = mkdtempSync(join(tmpdir(), 'picturex-data-layout-'))
        workDir = dir
        expect(() => cleanupLegacyDataLayout(dir)).not.toThrow()
        expect(() => cleanupLegacyDataLayout(dir)).not.toThrow()
    })
})
