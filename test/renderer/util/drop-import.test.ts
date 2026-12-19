import { describe, expect, it } from 'vitest'
import { carriesFiles, collectDroppedPaths } from '../../../src/renderer/util/drop-import.ts'

/**
 * 构造拖拽文件桩。
 *
 * 单测只关心路径字符串，文件对象只携带一个可被解析函数读取的路径字段。
 *
 * @param paths 每个文件对应的路径；`null` 表示解析不到真实路径
 * @returns 拖拽数据中的文件列表
 */
function dropFiles(paths: Array<string | null>): ArrayLike<File> {
    return paths.map((path, index) => ({
        name: `photo-${String(index)}.jpg`,
        path,
    })) as unknown as File[]
}

/**
 * 按文件桩上的路径字段解析真实路径。
 *
 * @param file 拖拽文件桩
 * @returns 路径；`null` 时返回 undefined
 */
function resolveByPathField(file: File): string | undefined {
    const value = (file as unknown as { path: string | null }).path
    return value === null ? undefined : value
}

describe('collectDroppedPaths', () => {
    it('按拖拽顺序收集路径', () => {
        const result = collectDroppedPaths(
            { files: dropFiles(['C:\\\\a.jpg', 'C:\\\\b.mp4', 'D:\\\\目录']) },
            resolveByPathField,
        )
        expect(result.paths).toEqual(['C:\\\\a.jpg', 'C:\\\\b.mp4', 'D:\\\\目录'])
        expect(result.missing).toBe(0)
    })

    it('重复路径只保留首次出现的位置', () => {
        const result = collectDroppedPaths(
            { files: dropFiles(['C:\\\\a.jpg', 'C:\\\\b.jpg', 'C:\\\\a.jpg']) },
            resolveByPathField,
        )
        expect(result.paths).toEqual(['C:\\\\a.jpg', 'C:\\\\b.jpg'])
        expect(result.missing).toBe(0)
    })

    it('解析不到真实路径时计入 missing 且不打断顺序', () => {
        const result = collectDroppedPaths(
            { files: dropFiles(['C:\\\\a.jpg', null, 'C:\\\\b.jpg', null]) },
            resolveByPathField,
        )
        expect(result.paths).toEqual(['C:\\\\a.jpg', 'C:\\\\b.jpg'])
        expect(result.missing).toBe(2)
    })

    it('解析函数抛错同样按缺失处理', () => {
        const result = collectDroppedPaths({ files: dropFiles(['C:\\\\a.jpg']) }, () => {
            throw new Error('webUtils 不可用')
        })
        expect(result.paths).toEqual([])
        expect(result.missing).toBe(1)
    })

    it('空拖拽返回空列表', () => {
        const result = collectDroppedPaths({ files: [] }, resolveByPathField)
        expect(result.paths).toEqual([])
        expect(result.missing).toBe(0)
    })

    it('去重后顺序稳定，不因缺失项改变相对位置', () => {
        const result = collectDroppedPaths(
            {
                files: dropFiles(['D:\\\\x', 'D:\\\\y', null, 'D:\\\\x', 'D:\\\\z', 'D:\\\\y']),
            },
            resolveByPathField,
        )
        expect(result.paths).toEqual(['D:\\\\x', 'D:\\\\y', 'D:\\\\z'])
        expect(result.missing).toBe(1)
    })
})

describe('carriesFiles', () => {
    it('拖拽项包含 Files 时返回 true', () => {
        expect(carriesFiles({ types: ['Files'] })).toBe(true)
    })

    it('纯文本拖拽返回 false', () => {
        expect(carriesFiles({ types: ['text/plain'] })).toBe(false)
    })

    it('没有拖拽数据时返回 false', () => {
        expect(carriesFiles(null)).toBe(false)
        expect(carriesFiles(undefined)).toBe(false)
        expect(carriesFiles({})).toBe(false)
    })
})
