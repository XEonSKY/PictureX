import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../../src/renderer/contracts'
import {
    createAlbumPackage,
    listAlbumDirectories,
    openAlbumPackage,
    reconnectAlbum,
    renameAlbumPackage,
} from '../../../../../src/main/engine/data/album/index.ts'

let workDir: string | undefined

/**
 * 创建临时工作目录。
 * @returns 目录路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-album-'))
    return workDir
}

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('相册包', () => {
    it('创建相册目录与清单', () => {
        const root = join(createWorkDir(), 'album-a')
        const created = createAlbumPackage(root, { name: '旅行', now: 1000 })

        expect(created.manifest.id).toMatch(/^[0-9a-f]{12}$/)
        expect(created.manifest.formatVersion).toBe(0)
        expect(created.manifest.name).toBe('旅行')
        expect(created.mediaRootPath).toBe(root)
        expect(created.dataDir).toBe(join(root, '.px'))
        // 同步子系统已移除：新建相册只写清单，不再预建任何运行期子目录。
        expect(listAlbumDirectories(created.dataDir)).toEqual([])
    })

    it('打开相册并保持清单一致', () => {
        const root = join(createWorkDir(), 'album-b')
        const created = createAlbumPackage(root, { name: '收藏' })

        const opened = openAlbumPackage(root)

        expect(opened.manifest).toEqual(created.manifest)
    })

    it('缺失必填字段不再补全，直接拒绝', () => {
        const root = join(createWorkDir(), 'album-c')
        createAlbumPackage(root, { name: '修复', id: '0a1b2c3d4e5f' })
        const manifestPath = join(root, '.px', 'album.json')
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        delete raw['id']
        writeFileSync(manifestPath, JSON.stringify(raw))

        expect(() => openAlbumPackage(root)).toThrow(AppError)
    })

    it('其它格式版本的相册直接拒绝', () => {
        const root = join(createWorkDir(), 'album-legacy')
        createAlbumPackage(root, { name: '旧相册' })
        const manifestPath = join(root, '.px', 'album.json')
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        raw['formatVersion'] = 2
        writeFileSync(manifestPath, JSON.stringify(raw))

        expect(() => openAlbumPackage(root)).toThrow(/不受支持/)
    })

    it('非法清单返回 BAD_REQUEST', () => {
        const root = join(createWorkDir(), 'album-d')
        createAlbumPackage(root, { name: '非法' })
        const manifestPath = join(root, '.px', 'album.json')
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        raw['id'] = 'bad'
        writeFileSync(manifestPath, JSON.stringify(raw))

        expect(() => openAlbumPackage(root)).toThrow(AppError)
    })

    it('主清单损坏时回退到 .bak 备份', () => {
        const root = join(createWorkDir(), 'album-bak')
        const created = createAlbumPackage(root, { name: '备份' })
        const manifestPath = join(root, '.px', 'album.json')
        // 制造一次合法覆盖写入，从而生成 .bak。
        renameAlbumPackage(root, '备份2')
        writeFileSync(manifestPath, '{ broken')

        const opened = openAlbumPackage(root)

        // 主文件坏掉后退回上一次的合法内容，而非直接报错。
        expect(opened.manifest.id).toBe(created.manifest.id)
        expect(opened.manifest.name).toBe('备份')
    })

    it('清单只保留设置，旧批量字段被忽略', () => {
        const root = join(createWorkDir(), 'album-legacy-fields')
        const created = createAlbumPackage(root, { name: '带旧字段' })
        const manifestPath = join(root, '.px', 'album.json')
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        raw['counts'] = { assets: 3, tags: 1, pixivLinks: 0 }
        raw['maxAssetSeq'] = 3
        raw['includedSegments'] = []
        raw['assets'] = [{ seq: 1, globalId: 'g', filename: 'a.jpg' }]
        writeFileSync(manifestPath, JSON.stringify(raw))

        const opened = openAlbumPackage(root)

        expect(opened.manifest).toEqual(created.manifest)
        expect(Object.keys(opened)).not.toContain('assets')
    })

    it('缺失清单返回 NOT_FOUND', () => {
        const root = join(createWorkDir(), 'album-e')
        expect(() => openAlbumPackage(root)).toThrow(AppError)
    })

    it('搬移后按相册 ID 重连', () => {
        const parent = createWorkDir()
        const original = join(parent, 'old-location')
        const created = createAlbumPackage(original, { name: '搬移' })

        const moved = join(parent, 'new-location')
        renameSync(original, moved)

        const found = reconnectAlbum(created.manifest.id, [original, moved])
        expect(found).toBe(join(moved, '.px'))
        expect(reconnectAlbum('ffffffffffff', [moved])).toBeNull()
    })

    it('重复创建返回 CONFLICT', () => {
        const root = join(createWorkDir(), 'album-f')
        createAlbumPackage(root, { name: '重复' })
        expect(() => createAlbumPackage(root, { name: '重复' })).toThrow(AppError)
    })
})
