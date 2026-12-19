import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { usePixivSelection } from '../../../../src/renderer/pixiv/lib/pixiv-selection'

describe('usePixivSelection', () => {
    it('点选切换选中状态', () => {
        const items = ref([{ illustId: '1' }, { illustId: '2' }])
        const selection = usePixivSelection(() => items.value)

        selection.toggleSelect({ illustId: '1' })
        expect(selection.selected.value).toEqual(['1'])
        selection.toggleSelect({ illustId: '1' })
        expect(selection.selected.value).toEqual([])
    })

    it('Shift 在锚点与当前项之间连选', () => {
        const items = ref([
            { illustId: '1' },
            { illustId: '2' },
            { illustId: '3' },
            { illustId: '4' },
        ])
        const selection = usePixivSelection(() => items.value)

        selection.toggleSelect({ illustId: '2' })
        selection.toggleSelect({ illustId: '4' }, true)
        expect(selection.selected.value.sort()).toEqual(['2', '3', '4'])
    })

    it('列表重载后丢弃已不存在的作品号', async () => {
        const items = ref([{ illustId: '1' }, { illustId: '2' }])
        const selection = usePixivSelection(() => items.value)

        selection.toggleSelect({ illustId: '2' })
        items.value = [{ illustId: '3' }]
        await Promise.resolve()
        expect(selection.selected.value).toEqual([])
    })

    it('全选与清空', () => {
        const items = ref([{ illustId: '1' }, { illustId: '2' }])
        const selection = usePixivSelection(() => items.value)

        selection.selectAll()
        expect(selection.selected.value).toEqual(['1', '2'])
        selection.clear()
        expect(selection.selected.value).toEqual([])
    })
})
