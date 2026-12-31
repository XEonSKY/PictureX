import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    compareMediaNames,
    createViewerMedia,
    isSameViewerPath,
    isViewerMediaPath,
    parseMediaPaths,
    resolveDropRoute,
    shouldStartWithViewerOnly,
    siblingMediaPaths,
    siblingMediaPathsAsync,
    viewerMediaKindOf,
    viewerPathKey,
} from '../../../src/main/viewer/viewer-media'

/** 用例独占临时目录。 */
let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('媒体路径识别', () => {
    it('按扩展名识别媒体类型', () => {
        expect(viewerMediaKindOf('a.png')).toBe('image')
        expect(viewerMediaKindOf('b.MP4')).toBe('video')
        expect(viewerMediaKindOf('c.gif')).toBe('image')
        expect(viewerMediaKindOf('/a/b.heic')).toBe('image')
        expect(viewerMediaKindOf('d.txt')).toBeNull()
        expect(viewerMediaKindOf('noext')).toBeNull()
        expect(isViewerMediaPath('x.jpg')).toBe(true)
        expect(isViewerMediaPath('x.ps1')).toBe(false)
    })

    it('路径键大小写不敏感且支持盘符差异', () => {
        expect(viewerPathKey('C:\\Media\\A.PNG')).toBe(viewerPathKey('c:\\media\\a.png'))
        expect(isSameViewerPath('D:\\x\\a.jpg', 'd:\\X\\A.jpg')).toBe(true)
        expect(isSameViewerPath('D:\\x\\a.jpg', 'D:\\x\\b.jpg')).toBe(false)
        // 相对路径先解析为绝对路径再比较：a.png 与 ./a.png 指向同一文件。
        expect(viewerPathKey('a.png')).toBe(viewerPathKey('./a.png'))
    })
})

describe('命令行媒体参数', () => {
    it('过滤开关、非媒体与重复项，按出现顺序保留', () => {
        const paths = parseMediaPaths(['--flag', 'a.png', 'notes.txt', 'b.mp4', 'a.png', '-x'])
        expect(paths).toEqual(['a.png', 'b.mp4'])
    })

    it('带媒体路径冷启动时只开查看器窗口，冒烟模式与常规启动仍建主窗口', () => {
        expect(shouldStartWithViewerOnly(['a.png'], false)).toBe(true)
        expect(shouldStartWithViewerOnly(['a.png', 'b.mp4'], false)).toBe(true)
        expect(shouldStartWithViewerOnly([], false)).toBe(false)
        expect(shouldStartWithViewerOnly(['a.png'], true)).toBe(false)
    })
})

describe('拖拽路由', () => {
    it('主窗口各开新窗，查看器窗口替换当前', () => {
        expect(resolveDropRoute('main')).toBe('new-windows')
        expect(resolveDropRoute('viewer')).toBe('replace-current')
    })
})

describe('窗口媒体构造', () => {
    it('媒体扩展名返回完整媒体；其它返回 null', () => {
        expect(createViewerMedia({ path: 'p\\a.png', url: 'u://1' })).toEqual({
            path: 'p\\a.png',
            url: 'u://1',
            name: 'a.png',
            kind: 'image',
        })
        expect(createViewerMedia({ path: 'p\\a.exe', url: 'u://1' })).toBeNull()
    })
})

describe('兄弟媒体列表', () => {
    it('同目录同类型按自然序排列，含当前文件', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-viewer-media-'))
        const dir = join(workDir, 'media')
        mkdirSync(dir)
        for (const name of ['10.png', '2.png', 'note.txt', 'a.png']) {
            writeFileSync(join(dir, name), 'x')
        }
        const siblings = siblingMediaPaths(join(dir, '2.png'))
        // 自然序与资源管理器一致：2 排在 10 前。
        expect(siblings.map((path) => path.split(/[\\/]/).at(-1))).toEqual([
            '2.png',
            '10.png',
            'a.png',
        ])
        expect(siblings).toContain(join(dir, '2.png'))
    })

    it('目录不可读时退化为当前文件单张浏览', () => {
        const missing = join(tmpdir(), 'picturex-viewer-media-missing-dir', 'a.png')
        expect(siblingMediaPaths(missing)).toEqual([missing])
    })

    it('异步版与同步版返回一致，目录不可读时同样退化为当前文件', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-viewer-siblings-async-'))
        const dir = join(workDir, 'media')
        mkdirSync(dir)
        for (const name of ['10.png', '2.png', 'cover.jpg', 'clip.mp4', 'notes.txt']) {
            writeFileSync(join(dir, name), 'x')
        }
        const names = (paths: string[]): Array<string | undefined> =>
            paths.map((value) => value.split(/[\\/]/).at(-1))
        const current = join(dir, '2.png')
        expect(names(await siblingMediaPathsAsync(current))).toEqual([
            '2.png',
            '10.png',
            'cover.jpg',
        ])
        const missing = join(workDir, 'gone', 'a.png')
        expect(await siblingMediaPathsAsync(missing)).toEqual([missing])
    })
})

describe('媒体名自然序比较', () => {
    it('数字按数值比较且大小写不敏感', () => {
        expect(compareMediaNames('2.png', '10.png')).toBeLessThan(0)
        expect(compareMediaNames('a.jpg', 'B.jpg')).toBeLessThan(0)
        expect(compareMediaNames('a.png', 'a.png')).toBe(0)
    })
})
