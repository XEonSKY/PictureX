import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readWindowBounds, saveWindowBounds } from '../../../src/main/util/window-bounds.ts'

let dir: string | undefined

/**
 * 创建临时目录。
 *
 * @returns 目录路径
 */
function workDir(): string {
    dir = mkdtempSync(join(tmpdir(), 'picturex-window-bounds-'))
    return dir
}

afterEach(() => {
    if (dir) {
        rmSync(dir, { recursive: true, force: true })
        dir = undefined
    }
})

describe('窗口位置记忆', () => {
    it('主窗口与查看器各自保存，互不覆盖', () => {
        const file = join(workDir(), 'window-bounds.json')
        saveWindowBounds(file, 'main', { x: 10, y: 20, width: 1200, height: 800 })
        saveWindowBounds(file, 'viewer', { x: 30, y: 40, width: 900, height: 700 })

        expect(readWindowBounds(file, 'main')).toEqual({ x: 10, y: 20, width: 1200, height: 800 })
        expect(readWindowBounds(file, 'viewer')).toEqual({ x: 30, y: 40, width: 900, height: 700 })
    })

    it('文件缺失或损坏时返回 null', () => {
        const file = join(workDir(), 'window-bounds.json')
        expect(readWindowBounds(file, 'main')).toBeNull()
        writeFileSync(file, '{ broken')
        expect(readWindowBounds(file, 'viewer')).toBeNull()
    })

    it('尺寸非法的记录被忽略', () => {
        const file = join(workDir(), 'window-bounds.json')
        writeFileSync(file, JSON.stringify({ main: { x: 0, y: 0, width: 0, height: 800 } }))
        expect(readWindowBounds(file, 'main')).toBeNull()
    })
})
