import { describe, expect, it } from 'vitest'
import { nextTick, ref } from 'vue'
import { useStableImage } from '../../../src/renderer/util/image-cache.ts'

describe('useStableImage', () => {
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
})
