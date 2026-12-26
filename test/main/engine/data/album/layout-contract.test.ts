import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { albumImportTempPath } from '../../../../../src/main/data/album/layout.ts'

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
    it('导入临时文件是相册根目录下的隐藏文件', () => {
        const root = join(createWorkDir(), 'album')
        const tempPath = albumImportTempPath(root, 'token', 'jpg')
        expect(relative(root, tempPath).replaceAll('\\', '/')).toBe('.px-import-token.jpg')
    })
})
