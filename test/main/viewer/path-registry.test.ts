import { describe, expect, it } from 'vitest'
import {
    clearViewerPathRegistry,
    isKnownViewerPath,
    rememberViewerPaths,
} from '../../../src/main/viewer/path-registry.ts'

describe('查看器路径来源登记', () => {
    it('登记过的路径可识别，未登记的不可识别', () => {
        clearViewerPathRegistry()
        rememberViewerPaths(['C:\\media\\a.jpg'])
        // Windows 下路径大小写不敏感，登记表按同一个键比对。
        expect(isKnownViewerPath('c:\\MEDIA\\a.jpg')).toBe(true)
        expect(isKnownViewerPath('C:\\media\\b.jpg')).toBe(false)
    })

    it('过期后不再视为合法来源', () => {
        clearViewerPathRegistry()
        rememberViewerPaths(['C:\\media\\a.jpg'], -1)
        expect(isKnownViewerPath('C:\\media\\a.jpg')).toBe(false)
    })

    it('重复登记会刷新有效期', () => {
        clearViewerPathRegistry()
        rememberViewerPaths(['C:\\media\\a.jpg'], -1)
        rememberViewerPaths(['C:\\media\\a.jpg'], 60_000)
        expect(isKnownViewerPath('C:\\media\\a.jpg')).toBe(true)
    })
})
