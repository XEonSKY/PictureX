import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '@picturex/contracts'
import {
    createAlbumPackage,
    listAlbumDirectories,
    openAlbumPackage,
    reconnectAlbum,
    renameAlbumPackage,
} from '../../src/album/index.ts'
import {
    manifestAssetsFromRows,
    readAlbumManifestAssets,
    writeAlbumManifestAssets,
} from '../../src/album/manifest.ts'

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
        expect(listAlbumDirectories(join(root, '.px', 'metadata'))).toContain(
            join(root, '.px', 'metadata', 'journal'),
        )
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
        delete raw['counts']
        delete raw['includedSegments']
        delete raw['maxAssetSeq']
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

    it('清单字段缺失时不做内存补齐', () => {
        const root = join(createWorkDir(), 'album-ro')
        createAlbumPackage(root, { name: '只读' })
        const manifestPath = join(root, '.px', 'album.json')
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        delete raw['counts']
        writeFileSync(manifestPath, JSON.stringify(raw))

        expect(() => openAlbumPackage(root)).toThrow(AppError)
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

    it('清单没有 assets 字段时正常打开，资产条目为 undefined', () => {
        const root = join(createWorkDir(), 'album-old-manifest')
        const created = createAlbumPackage(root, { name: '旧清单' })

        const opened = openAlbumPackage(root)

        expect(opened.assets).toBeUndefined()
        expect(opened.manifest).toEqual(created.manifest)
    })

    it('资产条目写入最小 Pixiv 元数据，版本不升且改名后保留', () => {
        const root = join(createWorkDir(), 'album-assets')
        createAlbumPackage(root, { name: '带元数据', now: 1000 })

        const document = writeAlbumManifestAssets(
            root,
            [
                {
                    seq: 1,
                    globalId: '00000001-0a1b2c3d4e5f-00000001',
                    filename: '12345678_p0.jpg',
                    pixiv: {
                        illustId: '12345678',
                        pageIndex: 0,
                        title: '作品标题',
                        userName: '画师',
                        tags: ['風景', '空'],
                        xRestrict: 1,
                        seriesId: '900',
                    },
                },
            ],
            2000,
        )

        // 只加可选字段：格式版本保持 0，更新时间刷新。
        expect(document.formatVersion).toBe(0)
        expect(document.updatedAt).toBe(2000)
        const opened = openAlbumPackage(root)
        expect(opened.assets?.[0]).toMatchObject({
            seq: 1,
            filename: '12345678_p0.jpg',
            pixiv: { illustId: '12345678', pageIndex: 0, xRestrict: 1, seriesId: '900' },
        })
        expect(readAlbumManifestAssets(root)?.[0]?.pixiv?.title).toBe('作品标题')

        // 改名沿用同一份 manifest，资产条目不能丢。
        renameAlbumPackage(root, '改名后')
        expect(readAlbumManifestAssets(root)?.[0]?.pixiv?.illustId).toBe('12345678')

        // 清空时写空数组，旧读取方仍按「没有该字段」处理。
        writeAlbumManifestAssets(root, [])
        expect(readAlbumManifestAssets(root)).toEqual([])
    })

    it('数据库行映射成清单条目：普通资产不带 pixiv，坏标签退化为空数组', () => {
        const rows = [
            {
                seq: 1,
                globalId: 'g1',
                filename: 'a.jpg',
                illustId: null,
                pageIndex: null,
                title: null,
                userName: null,
                tagsJson: null,
                xRestrict: null,
                seriesId: null,
            },
            {
                seq: 2,
                globalId: 'g2',
                filename: '123_p0.jpg',
                illustId: '123',
                pageIndex: 0,
                title: '标题',
                userName: '画师',
                tagsJson: '["风景","天空"]',
                xRestrict: 2,
                seriesId: null,
            },
            {
                seq: 3,
                globalId: 'g3',
                filename: '456_p1.jpg',
                illustId: '456',
                pageIndex: 1,
                title: null,
                userName: null,
                tagsJson: '{bad json',
                xRestrict: 9,
                seriesId: '900',
            },
        ]
        const assets = manifestAssetsFromRows(rows)
        expect(assets[0]).toEqual({ seq: 1, globalId: 'g1', filename: 'a.jpg' })
        expect(assets[1]?.pixiv).toEqual({
            illustId: '123',
            pageIndex: 0,
            title: '标题',
            userName: '画师',
            tags: ['风景', '天空'],
            xRestrict: 2,
            seriesId: null,
        })
        // 坏标签 JSON 退化为空数组，越界分级收敛到 0。
        expect(assets[2]?.pixiv?.tags).toEqual([])
        expect(assets[2]?.pixiv?.xRestrict).toBe(0)
        expect(assets[2]?.pixiv?.pageIndex).toBe(1)
    })

    it('损坏的资产条目被忽略而不是让相册打不开', () => {
        const root = join(createWorkDir(), 'album-bad-assets')
        createAlbumPackage(root, { name: '坏条目' })
        const manifestPath = join(root, '.px', 'album.json')
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        raw['assets'] = [{ seq: 'bad' }]
        writeFileSync(manifestPath, JSON.stringify(raw))

        const opened = openAlbumPackage(root)
        expect(opened.assets).toBeUndefined()
        expect(opened.manifest.name).toBe('坏条目')
    })

    it('重复创建返回 CONFLICT', () => {
        const root = join(createWorkDir(), 'album-f')
        createAlbumPackage(root, { name: '重复' })
        expect(() => createAlbumPackage(root, { name: '重复' })).toThrow(AppError)
    })
})
