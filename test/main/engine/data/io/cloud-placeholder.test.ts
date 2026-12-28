import { describe, expect, it } from 'vitest'
import {
    FILE_ATTRIBUTE_OFFLINE,
    FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
    FILE_ATTRIBUTE_RECALL_ON_OPEN,
    createCloudPlaceholderFilter,
    isCloudPlaceholderAttributes,
} from '../../../../../src/main/data/io/cloud-placeholder.ts'

describe('云盘占位文件识别', () => {
    it('按 Win32 属性位识别离线/召回占位', () => {
        expect(isCloudPlaceholderAttributes(FILE_ATTRIBUTE_OFFLINE)).toBe(true)
        expect(isCloudPlaceholderAttributes(FILE_ATTRIBUTE_RECALL_ON_OPEN)).toBe(true)
        expect(isCloudPlaceholderAttributes(FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)).toBe(true)
        // 普通文件（ARCHIVE 0x20 | NORMAL）与非法输入不误判。
        expect(isCloudPlaceholderAttributes(0x20)).toBe(false)
        expect(isCloudPlaceholderAttributes(0)).toBe(false)
        expect(isCloudPlaceholderAttributes(Number.NaN)).toBe(false)
    })

    it('默认无探测器时保守判定为非占位', async () => {
        const filter = createCloudPlaceholderFilter()
        expect(await filter.isCloudPlaceholder('C:/Users/me/OneDrive/photo.jpg')).toBe(false)
    })

    it('注入的探测器属性决定结果，未知返回 null 视为非占位', async () => {
        const attributes = new Map<string, number | null>([
            ['cloud.jpg', FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS],
            ['local.jpg', 0x20],
            ['unknown.jpg', null],
        ])
        const filter = createCloudPlaceholderFilter({
            detector: (path) => attributes.get(path) ?? null,
        })
        expect(await filter.isCloudPlaceholder('cloud.jpg')).toBe(true)
        expect(await filter.isCloudPlaceholder('local.jpg')).toBe(false)
        expect(await filter.isCloudPlaceholder('unknown.jpg')).toBe(false)
    })

    it('探测器异常向上抛出，不吞错', async () => {
        const filter = createCloudPlaceholderFilter({
            detector: () => {
                throw new Error('属性读取失败')
            },
        })
        await expect(filter.isCloudPlaceholder('any.jpg')).rejects.toThrow('属性读取失败')
    })
})
