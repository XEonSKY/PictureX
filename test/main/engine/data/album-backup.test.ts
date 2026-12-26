import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    albumDataDirOf,
    backupAlbumPackageData,
    createAlbumPackage,
} from '../../../../src/main/data/album/manifest'

const dirs: string[] = []

afterEach(() => {
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('普通相册原地备份重建', () => {
    it('旧结构 .px 改名备份后可在原目录创建当前相册包', () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-album-backup-'))
        dirs.push(root)
        const dataDir = albumDataDirOf(root)
        mkdirSync(dataDir)
        writeFileSync(join(dataDir, 'index.json'), '{"formatVersion":999}')
        writeFileSync(join(dataDir, 'index.db'), 'legacy-index')

        const backup = backupAlbumPackageData(root, 'test')

        expect(backup).toBe(`${dataDir}.backup-test`)
        expect(existsSync(dataDir)).toBe(false)
        expect(readFileSync(join(backup!, 'index.db'), 'utf8')).toBe('legacy-index')
        expect(() => createAlbumPackage(root, { name: 'Pixiv', albumId: 1 })).not.toThrow()
        expect(existsSync(join(dataDir, 'index.json'))).toBe(true)
    })

    it('未登记的当前版本相册包也先原样备份，不直接覆盖', () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-album-current-'))
        dirs.push(root)
        createAlbumPackage(root, { name: '现有相册', albumId: 1 })

        const backup = backupAlbumPackageData(root, 'test')

        expect(backup).toBe(`${albumDataDirOf(root)}.backup-test`)
        expect(existsSync(join(albumDataDirOf(root), 'index.json'))).toBe(false)
        expect(existsSync(join(backup!, 'index.json'))).toBe(true)
    })
})
