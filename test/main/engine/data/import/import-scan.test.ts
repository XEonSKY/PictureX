import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    collectMediaFiles,
    detectMedia,
    scanMediaFiles,
} from '../../../../../src/main/data/import/scanner.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('媒体扫描', () => {
    it('识别常见图片与视频扩展名', () => {
        expect(detectMedia('JPG')).toEqual({ mime: 'image/jpeg', kind: 'image' })
        expect(detectMedia('.mp4')).toEqual({ mime: 'video/mp4', kind: 'video' })
        expect(detectMedia('txt')).toBeNull()
    })

    it('递归扫描并过滤隐藏、临时与不支持文件', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-scan-'))
        mkdirSync(join(workDir, 'sub'), { recursive: true })
        mkdirSync(join(workDir, '.px'), { recursive: true })
        writeFileSync(join(workDir, 'a.jpg'), 'a')
        writeFileSync(join(workDir, 'sub', 'b.png'), 'b')
        writeFileSync(join(workDir, '.hidden.jpg'), 'h')
        writeFileSync(join(workDir, '.px', 'cache.jpg'), 'cache')
        writeFileSync(join(workDir, 'c.jpg.part'), 'c')
        writeFileSync(join(workDir, 'note.txt'), 't')

        const files = await collectMediaFiles(workDir)
        expect(files.map((file) => file.relativePath).sort()).toEqual(
            [join('sub', 'b.png'), 'a.jpg'].sort(),
        )
        expect(files.find((file) => file.relativePath === 'a.jpg')).toMatchObject({
            mime: 'image/jpeg',
            kind: 'image',
            size: 1,
        })
    })

    it('支持最大数量与取消信号', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-scan-'))
        writeFileSync(join(workDir, 'a.jpg'), 'a')
        writeFileSync(join(workDir, 'b.jpg'), 'b')

        const limited = await collectMediaFiles(workDir, { maxFiles: 1 })
        expect(limited).toHaveLength(1)

        const controller = new AbortController()
        controller.abort()
        const collected: string[] = []
        for await (const file of scanMediaFiles(workDir, { signal: controller.signal })) {
            collected.push(file.path)
        }
        expect(collected).toHaveLength(0)
    })

    it('单个文件也可以作为扫描源', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-scan-'))
        const file = join(workDir, 'only.jpg')
        writeFileSync(file, 'x')

        const files = await collectMediaFiles(file)
        expect(files).toHaveLength(1)
        expect(files[0]).toMatchObject({ path: file, relativePath: 'only.jpg', size: 1 })
    })

    it('非媒体文件或隐藏文件作为源时不产出', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-scan-'))
        const text = join(workDir, 'note.txt')
        const hidden = join(workDir, '.secret.jpg')
        writeFileSync(text, 'x')
        writeFileSync(hidden, 'x')

        expect(await collectMediaFiles(text)).toEqual([])
        expect(await collectMediaFiles(hidden)).toEqual([])
    })

    it('不存在的源静默返回空结果', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-scan-'))
        expect(await collectMediaFiles(join(workDir, '缺失'))).toEqual([])
    })
})
