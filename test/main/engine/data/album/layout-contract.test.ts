import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    albumPackageBackupEntries,
    albumPackageTopLevelEntries,
    albumProbeDir,
    albumScratchDir,
    albumStateDir,
    detectLegacyAlbumPackage,
    legacyAlbumTopLevelMarkers,
} from '../../../../../src/main/data/album/layout.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建临时工作目录。
 *
 * @returns 目录绝对路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-layout-'))
    return workDir
}

describe('相册包 .px 布局契约', () => {
    it('顶层与 backup 只允许固定条目', () => {
        expect([...albumPackageTopLevelEntries]).toEqual([
            'index.db',
            'album.json',
            'lock',
            'trash',
            'backup',
        ])
        expect([...albumPackageBackupEntries]).toEqual([
            'state',
            'thumbs',
            'tmp',
            'legacy',
            'probe',
        ])
        expect([...legacyAlbumTopLevelMarkers]).toEqual([
            'album.db',
            'sync.db',
            'metadata',
            'state',
            'thumbs',
            'tmp',
            'vectors',
        ])
    })

    it('运行期附属目录全部落在 backup 下', () => {
        const dataDir = join(createWorkDir(), 'album', '.px')
        const posix = (target: string): string => relative(dataDir, target).replaceAll('\\', '/')
        expect(posix(albumStateDir(dataDir))).toBe('backup/state')
        expect(posix(albumScratchDir(dataDir))).toBe('backup/tmp')
        expect(posix(albumProbeDir(dataDir))).toBe('backup/probe')
    })

    it('合法顶层条目不会被误判为 0.1.0 旧包', () => {
        const pxDir = join(createWorkDir(), '.px')
        mkdirSync(join(pxDir, 'trash'), { recursive: true })
        mkdirSync(join(pxDir, 'backup'), { recursive: true })
        writeFileSync(join(pxDir, 'index.db'), '')
        writeFileSync(join(pxDir, 'album.json'), '{}')
        writeFileSync(join(pxDir, 'lock'), '')
        expect(detectLegacyAlbumPackage(pxDir)).toBe(false)
    })

    it('顶层出现任一 0.1.0 特征即判为旧包', () => {
        for (const marker of legacyAlbumTopLevelMarkers) {
            const pxDir = join(createWorkDir(), marker)
            mkdirSync(pxDir, { recursive: true })
            writeFileSync(join(pxDir, marker), '')
            expect(detectLegacyAlbumPackage(pxDir), marker).toBe(true)
        }
    })
})
