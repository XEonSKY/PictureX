import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectLegacyAlbumPackage } from '../../../../../src/main/engine/data/album/layout.ts'

/** 用例独占临时目录。 */
let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 建立一个 `.px` 目录。
 *
 * @param entries 顶层条目（文件名或目录名）
 * @returns `.px` 绝对路径
 */
function createPackage(entries: readonly string[]): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-legacy-'))
    const pxDir = join(workDir, 'album.px')
    mkdirSync(pxDir)
    for (const entry of entries) {
        const target = join(pxDir, entry)
        if (entry.endsWith('.db')) {
            writeFileSync(target, 'placeholder')
        } else {
            mkdirSync(target)
        }
    }
    return pxDir
}

describe('0.1.0 旧包非破坏性检测（6-4）', () => {
    it.each([['album.db'], ['sync.db'], ['metadata'], ['state'], ['thumbs'], ['tmp'], ['vectors']])(
        '命中 0.1.0 特征 %s 判定为旧布局',
        (entry) => {
            expect(detectLegacyAlbumPackage(createPackage([entry]))).toBe(true)
        },
    )

    it('0.2.0 布局不误判：backup 下的旧名目录不算特征', () => {
        const pxDir = createPackage(['index.db', 'vectors.db', 'backup'])
        mkdirSync(join(pxDir, 'backup', 'thumbs'))
        mkdirSync(join(pxDir, 'backup', 'state'))
        expect(detectLegacyAlbumPackage(pxDir)).toBe(false)
    })

    it('空目录与非 .px 路径返回 false', () => {
        expect(detectLegacyAlbumPackage(createPackage([]))).toBe(false)
        expect(detectLegacyAlbumPackage('')).toBe(false)
    })

    it('探测零改动磁盘：不写 album.json、不建任何新文件', () => {
        const pxDir = createPackage(['album.db'])
        const before = existsSync(join(pxDir, 'album.json'))
        detectLegacyAlbumPackage(pxDir)
        expect(existsSync(join(pxDir, 'album.json'))).toBe(before)
        expect(existsSync(join(pxDir, 'backup'))).toBe(false)
    })
})
