import { describe, expect, it } from 'vitest'
import { nextTick, ref } from 'vue'
import { decodeImageElement, useStableImage } from '../../../src/renderer/util/image-cache'

describe('useStableImage', () => {
    it('支持 decode 的图片等待解码；不支持或失败按回退处理', async () => {
        let calls = 0
        expect(
            await decodeImageElement({
                decode: async () => {
                    calls += 1
                },
            }),
        ).toBe(true)
        expect(calls).toBe(1)
        expect(await decodeImageElement({})).toBe(true)
        expect(await decodeImageElement(null)).toBe(true)
        expect(
            await decodeImageElement({
                decode: async () => {
                    throw new Error('decode failed')
                },
            }),
        ).toBe(false)
    })

    it('换档时保留旧图，新图解码完成后再顶替', async () => {
        const src = ref<string | null>('a')
        const image = useStableImage(() => src.value)
        expect(image.current.value).toBe('a')
        src.value = 'b'
        await nextTick()
        // 旧图还在屏上，新图只进预加载层。
        expect(image.current.value).toBe('a')
        expect(image.pending.value).toBe('b')
        expect(image.waiting.value).toBe(true)
        image.onLoad('b')
        expect(image.current.value).toBe('b')
        expect(image.pending.value).toBeNull()
        expect(image.waiting.value).toBe(false)
        // 首次解码的地址标记为需要播放进入动画。
        expect(image.revealed.value).toBe(true)
        image.acknowledgeReveal()
        expect(image.revealed.value).toBe(false)
    })

    it('已解码地址再次出现时直接上屏，不再淡入', async () => {
        const src = ref<string | null>('t2-x')
        const image = useStableImage(() => src.value)
        image.onLoad('t2-x')
        src.value = 't2-y'
        await nextTick()
        expect(image.pending.value).toBe('t2-y')
        src.value = 't2-x'
        await nextTick()
        expect(image.current.value).toBe('t2-x')
        expect(image.pending.value).toBeNull()
        expect(image.loaded.value).toBe(true)
    })

    it('预加载失败保留旧图，当前图失败才进入错误态', async () => {
        const src = ref<string | null>('t3-a')
        const image = useStableImage(() => src.value)
        src.value = 't3-b'
        await nextTick()
        image.onError('t3-b')
        expect(image.current.value).toBe('t3-a')
        expect(image.pending.value).toBeNull()
        expect(image.failed.value).toBe(false)
        image.onError('t3-a')
        expect(image.failed.value).toBe(true)
    })

    it('地址清空时回到等待态', async () => {
        const src = ref<string | null>('a')
        const image = useStableImage(() => src.value)
        src.value = null
        await nextTick()
        expect(image.current.value).toBeNull()
        expect(image.waiting.value).toBe(true)
    })

    it('瞬时失败后可 retry 重置错误与解码态，重新等待同一地址', () => {
        const src = ref<string | null>('t4-a')
        const image = useStableImage(() => src.value)
        image.onError('t4-a')
        expect(image.failed.value).toBe(true)

        image.retry()
        expect(image.failed.value).toBe(false)
        expect(image.loaded.value).toBe(false)
        expect(image.waiting.value).toBe(true)
        expect(image.current.value).toBe('t4-a')
    })
})
