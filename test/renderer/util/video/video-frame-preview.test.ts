import { nextTick, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import type { VideoSprite } from '../../../../src/renderer/contracts'
import { useVideoFramePreview } from '../../../../src/renderer/util/video/use-video-frame-preview.ts'

/** 雪碧图元数据：24 帧、6 列 4 行、单帧 160×90。 */
const sprite: VideoSprite = {
    url: 'pxfile://local/file?path=sprite.jpg',
    frameWidth: 160,
    frameHeight: 90,
    columns: 6,
    rows: 4,
    frameCount: 24,
    intervalMs: 1000,
    durationMs: 24_000,
}

describe('useVideoFramePreview 时间轴雪碧图', () => {
    it('雪碧图就绪后按悬停比例裁切对应行列，不再逐帧请求', async () => {
        const requestFrame = vi.fn(async () => '/frame.jpg')
        const preview = useVideoFramePreview({
            albumId: ref('aaaaaaaaaaaa'),
            seq: ref(1),
            directUrl: ref(null),
            durationMs: ref(24_000),
            requestFrame,
            requestSprite: async () => sprite,
        })
        await nextTick()
        await Promise.resolve()
        expect(preview.sprite.value).toEqual(sprite)
        preview.schedule(0.5)
        // floor(0.5×24)=12 → 列 0、行 2；y=2/(4-1)=66.666…%。
        expect(preview.spriteStyle.value).toMatchObject({
            backgroundImage: 'url("pxfile://local/file?path=sprite.jpg")',
            backgroundSize: '600% 400%',
            backgroundPosition: '0% 66.66666666666666%',
            aspectRatio: '160 / 90',
        })
        expect(requestFrame).not.toHaveBeenCalled()
        preview.schedule(1)
        // 最右一帧索引 23 → 列 5、行 3。
        expect(preview.spriteStyle.value?.backgroundPosition).toBe('100% 100%')
        preview.schedule(null)
        expect(preview.spriteStyle.value).toBeNull()
        preview.clear()
    })

    it('雪碧图失败时回退逐帧取帧', async () => {
        const requestFrame = vi.fn(async () => '/frame.jpg')
        const preview = useVideoFramePreview({
            albumId: ref('aaaaaaaaaaaa'),
            seq: ref(1),
            directUrl: ref(null),
            durationMs: ref(24_000),
            delayMs: 0,
            requestFrame,
            requestSprite: async () => {
                throw new Error('sprites unavailable')
            },
        })
        await Promise.resolve()
        expect(preview.sprite.value).toBeNull()
        preview.schedule(0.25)
        await new Promise((resolve) => {
            setTimeout(resolve, 10)
        })
        await Promise.resolve()
        expect(requestFrame).toHaveBeenCalledTimes(1)
        expect(preview.frameUrl.value).toBe('/frame.jpg')
        preview.clear()
    })
})
