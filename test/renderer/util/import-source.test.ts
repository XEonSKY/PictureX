import { describe, expect, it } from 'vitest'
import {
    collectDroppedSources,
    isImportableMediaPath,
    pathExtension,
} from '../../../src/renderer/util/import-source.ts'

/**
 * 构造拖拽文件桩。
 *
 * @param path 真实路径
 * @param options 文件类型与大小，用于区分文件与目录
 * @returns File 桩
 */
function dropFile(
    path: string,
    options: { type?: string; size?: number; name?: string } = {},
): File {
    return {
        name: options.name ?? path.split(/[\\/]/).pop() ?? path,
        type: options.type ?? '',
        size: options.size ?? 0,
        path,
    } as unknown as File
}

/**
 * 按文件桩上的 path 字段解析真实路径。
 *
 * @param file 拖拽文件桩
 * @returns 路径
 */
function resolveByPathField(file: File): string | undefined {
    return (file as unknown as { path?: string }).path
}

describe('导入源路径', () => {
    it('从 Windows 与 POSIX 路径取扩展名', () => {
        expect(pathExtension('C:\\photos\\a.JPG')).toBe('jpg')
        expect(pathExtension('/tmp/clip.mp4')).toBe('mp4')
        expect(pathExtension('C:\\folder')).toBe('')
    })

    it('只把引擎支持的媒体扩展名视为可导入媒体', () => {
        expect(isImportableMediaPath('C:\\a.heic')).toBe(true)
        expect(isImportableMediaPath('C:\\a.mkv')).toBe(true)
        expect(isImportableMediaPath('C:\\a.txt')).toBe(false)
        expect(isImportableMediaPath('C:\\a.svg')).toBe(false)
    })
})

describe('collectDroppedSources', () => {
    it('按媒体扩展名与文件大小区分文件源和目录源', () => {
        const result = collectDroppedSources(
            {
                files: [
                    dropFile('C:\\a.jpg', { type: 'image/jpeg', size: 10 }),
                    dropFile('C:\\Photos', { size: 0 }),
                    dropFile('C:\\note.txt', { size: 3 }),
                ],
            },
            resolveByPathField,
        )
        expect(result.sources).toEqual([
            { path: 'C:\\a.jpg', kind: 'file' },
            { path: 'C:\\Photos', kind: 'folder' },
            { path: 'C:\\note.txt', kind: 'file' },
        ])
        expect(result.missing).toBe(0)
    })

    it('重复路径只保留首次出现的位置', () => {
        const result = collectDroppedSources(
            {
                files: [
                    dropFile('C:\\a.jpg', { type: 'image/jpeg', size: 10 }),
                    dropFile('C:\\a.jpg', { type: 'image/jpeg', size: 10 }),
                ],
            },
            resolveByPathField,
        )
        expect(result.sources).toEqual([{ path: 'C:\\a.jpg', kind: 'file' }])
    })

    it('解析不到路径时计入 missing', () => {
        const result = collectDroppedSources({ files: [dropFile('C:\\a.jpg')] }, () => undefined)
        expect(result.sources).toEqual([])
        expect(result.missing).toBe(1)
    })
})
