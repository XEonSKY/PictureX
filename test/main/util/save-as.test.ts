import { describe, expect, it } from 'vitest'
import {
    ensureExtension,
    parseFilters,
    parseSaveBytesRequest,
    parseSaveMediaRequest,
    sanitizeFileName,
} from '../../../src/main/util/save-as.ts'

describe('sanitizeFileName', () => {
    it('去掉路径分隔符与非法字符', () => {
        expect(sanitizeFileName('a/b\\c:d*.png')).toBe('a_b_c_d_.png')
    })

    it('空名走兜底', () => {
        expect(sanitizeFileName('   ')).toBe('picturex')
        expect(sanitizeFileName('', 'untitled')).toBe('untitled')
    })
})

describe('parseFilters', () => {
    it('丢弃非法项并规范化扩展名', () => {
        expect(
            parseFilters([
                { name: 'PNG', extensions: ['.PNG'] },
                { name: '', extensions: ['png'] },
                { name: 'bad', extensions: ['p!g'] },
                'nope',
            ]),
        ).toEqual([{ name: 'PNG', extensions: ['png'] }])
    })

    it('非数组返回空', () => {
        expect(parseFilters(undefined)).toEqual([])
    })
})

describe('parseSaveMediaRequest', () => {
    it('接受签名地址并清洗文件名', () => {
        const result = parseSaveMediaRequest({
            sourceUrl: 'pxasset://media/a.jpg?sig=1',
            suggestedName: 'x:y.jpg',
            filters: [{ name: 'JPEG', extensions: ['jpg'] }],
        })
        expect(result?.sourceUrl).toBe('pxasset://media/a.jpg?sig=1')
        expect(result?.suggestedName).toBe('x_y.jpg')
    })

    it('拒绝普通 http 地址', () => {
        expect(parseSaveMediaRequest({ sourceUrl: 'https://example.com/a.jpg' })).toBeNull()
    })
})

describe('parseSaveBytesRequest', () => {
    it('接受非空字节，且结果不含目标路径', () => {
        const bytes = new Uint8Array([1, 2, 3])
        const result = parseSaveBytesRequest({
            bytes,
            suggestedName: 'edit.png',
        })
        expect(result?.bytes).toBe(bytes)
        expect(result?.suggestedName).toBe('edit.png')
    })

    it('忽略渲染层传入的 targetPath', () => {
        const result = parseSaveBytesRequest({
            bytes: new Uint8Array([1]),
            targetPath: 'C:/x',
        })
        expect(result).not.toBeNull()
        expect(result).not.toHaveProperty('targetPath')
    })

    it('拒绝空字节与超大缓冲', () => {
        expect(parseSaveBytesRequest({ bytes: new Uint8Array(0) })).toBeNull()
        expect(parseSaveBytesRequest({ bytes: new Uint8Array(513 * 1024 * 1024) })).toBeNull()
    })
})

describe('ensureExtension', () => {
    it('缺扩展名时补上，已有则保留', () => {
        expect(ensureExtension('photo', 'png')).toBe('photo.png')
        expect(ensureExtension('photo.PNG', 'png')).toBe('photo.PNG')
    })
})
