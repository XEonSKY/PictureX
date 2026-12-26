import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { albumScratchDir } from '../../../../../src/main/data/album/layout.ts'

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
    it('运行期附属目录全部落在 backup 下', () => {
        const dataDir = join(createWorkDir(), 'album', '.px')
        const posix = (target: string): string => relative(dataDir, target).replaceAll('\\', '/')
        expect(posix(albumScratchDir(dataDir))).toBe('backup/tmp')
    })
})
