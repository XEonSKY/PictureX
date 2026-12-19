import { describe, expect, it } from 'vitest'
import {
    fileAssociationExtensions,
    isPreviewableExtension,
    previewableImageExtensions,
    previewableMediaKind,
    previewableVideoExtensions,
} from '../../../src/renderer/contracts/media-capabilities.ts'

describe('媒体能力表', () => {
    it('只声明 Chromium 能直接渲染的格式', () => {
        // TIFF/RAW 需要转码管线，当前没有实现，因此不能出现在能力表里。
        for (const extension of ['tif', 'tiff', 'dng', 'cr2', 'nef', 'arw', 'raf', 'orf', 'rw2']) {
            expect(isPreviewableExtension(extension)).toBe(false)
        }
        // SVG/ICO 由 Chromium 原生渲染，之前被 pxfile 误拦。
        expect(isPreviewableExtension('svg')).toBe(true)
        expect(isPreviewableExtension('ico')).toBe(true)
        expect(isPreviewableExtension('apng')).toBe(true)
    })

    it('文件关联列表与可预览能力一致', () => {
        expect(new Set(fileAssociationExtensions)).toEqual(
            new Set([...previewableImageExtensions, ...previewableVideoExtensions]),
        )
    })

    it('扩展名判断大小写与前导点不敏感', () => {
        expect(previewableMediaKind('.JPG')).toBe('image')
        expect(previewableMediaKind('webp')).toBe('image')
        expect(previewableMediaKind('.MP4')).toBe('video')
        expect(previewableMediaKind('mkv')).toBe('video')
        expect(previewableMediaKind('.txt')).toBeNull()
        expect(previewableMediaKind('')).toBeNull()
    })
})
