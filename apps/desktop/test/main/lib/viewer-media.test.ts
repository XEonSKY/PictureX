import { describe, expect, it } from 'vitest'
import {
    isSameViewerPath,
    resolveDropRoute,
    viewerPathKey,
} from '../../../../../packages/plugin-viewer/src/main/viewer-media'
import {
    createViewerMedia,
    isViewerMediaPath,
    parseMediaPaths,
    viewerMediaKindOf,
} from '../../../../../packages/plugin-viewer/src/main/viewer-media'

describe('viewerMediaKindOf', () => {
    it('识别图片与视频扩展名', () => {
        expect(viewerMediaKindOf('/a/b.JPG')).toBe('image')
        expect(viewerMediaKindOf('/a/b.heic')).toBe('image')
        expect(viewerMediaKindOf('/a/b.MP4')).toBe('video')
        expect(viewerMediaKindOf('/a/b.mkv')).toBe('video')
    })

    it('其它扩展名返回 null', () => {
        expect(viewerMediaKindOf('/a/b.txt')).toBeNull()
        expect(viewerMediaKindOf('/a/b')).toBeNull()
    })

    it('isViewerMediaPath 与类型判断一致', () => {
        expect(isViewerMediaPath('D:\\pic.png')).toBe(true)
        expect(isViewerMediaPath('D:\\pic.psd')).toBe(false)
    })
})

describe('parseMediaPaths', () => {
    it('取出全部媒体参数并忽略开关', () => {
        const argv = ['C:\\app\\picturex.exe', '--inspect', 'a.png', 'b.mp4', 'c.txt']
        expect(parseMediaPaths(argv)).toEqual(['a.png', 'b.mp4'])
    })

    it('按出现顺序去重', () => {
        expect(parseMediaPaths(['a.png', 'a.png', 'b.webp'])).toEqual(['a.png', 'b.webp'])
    })
})

describe('resolveDropRoute', () => {
    it('主窗口各开一窗，查看器窗口替换当前媒体', () => {
        expect(resolveDropRoute('main')).toBe('new-windows')
        expect(resolveDropRoute('viewer')).toBe('replace-current')
    })
})

describe('createViewerMedia', () => {
    it('补齐媒体类型与文件名', () => {
        const media = createViewerMedia({ path: '/pic/a.png', url: 'pxfile://x' })
        expect(media).toEqual({
            path: '/pic/a.png',
            url: 'pxfile://x',
            name: 'a.png',
            kind: 'image',
        })
    })

    it('非媒体扩展名返回 null', () => {
        expect(createViewerMedia({ path: '/pic/a.txt', url: 'pxfile://x' })).toBeNull()
    })
})

describe('路径去重键', () => {
    it('解析为绝对路径后比较', () => {
        const a = viewerPathKey('a.png')
        const b = viewerPathKey('./a.png')
        expect(a).toBe(b)
        expect(isSameViewerPath('a.png', './a.png')).toBe(true)
    })

    it('不同文件不相等', () => {
        expect(isSameViewerPath('/pic/a.png', '/pic/b.png')).toBe(false)
    })
})
