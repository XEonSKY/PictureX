import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    compareMediaNames,
    siblingMediaPaths,
} from '../../../../../packages/plugin-viewer/src/main/viewer-media'

let dir: string | undefined

afterEach(() => {
    if (dir) {
        rmSync(dir, { recursive: true, force: true })
        dir = undefined
    }
})

describe('兄弟媒体列表', () => {
    it('按自然序返回同类型媒体，过滤其它扩展名', () => {
        dir = mkdtempSync(join(tmpdir(), 'picturex-siblings-'))
        for (const name of ['10.png', '2.png', 'cover.jpg', 'clip.mp4', 'notes.txt']) {
            writeFileSync(join(dir, name), '')
        }
        const siblings = siblingMediaPaths(join(dir, '2.png')).map((path) =>
            path.split(/[\\/]/).at(-1),
        )
        expect(siblings).toEqual(['2.png', '10.png', 'cover.jpg'])
    })

    it('目录读取失败时退化为当前文件', () => {
        dir = mkdtempSync(join(tmpdir(), 'picturex-siblings-'))
        const missing = join(dir, 'gone', 'a.png')
        // 目录不可读时仍能浏览当前这一张。
        expect(siblingMediaPaths(missing)).toEqual([missing])
    })

    it('非媒体扩展名没有兄弟列表', () => {
        expect(siblingMediaPaths('/tmp/readme.md')).toEqual([])
    })

    it('数字文件名按数值排序', () => {
        expect(compareMediaNames('2.png', '10.png')).toBeLessThan(0)
    })
})
