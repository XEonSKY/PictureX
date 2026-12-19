import { describe, expect, it, vi, beforeEach } from 'vitest'
import { ref } from 'vue'
import type { PixivComment } from '../../../../../src/renderer/contracts'
import { registerMessages } from '../../../../../src/renderer/util/i18n'
import { pixivMessages } from '../../../../../src/renderer/pixiv/lib/messages'
import {
    formatCommentTime,
    useWorkComments,
} from '../../../../../src/renderer/pixiv/lib/pixiv-viewer/use-work-comments'
import { addPixivComment, listPixivComments } from '../../../../../src/renderer/pixiv/api/pixiv'

// 单元测试里没有模块装载流程，手动注册模块语言包，让错误兜底文案可用。
registerMessages('test-pixiv-viewer', pixivMessages)

vi.mock('../../../../../src/renderer/pixiv/api/pixiv', () => ({
    listPixivComments: vi.fn(),
    addPixivComment: vi.fn(),
}))

const listPixivCommentsMock = vi.mocked(listPixivComments)
const addPixivCommentMock = vi.mocked(addPixivComment)

/**
 * 造一条评论。
 *
 * @param id 评论 ID
 * @param content 评论正文
 * @returns 评论对象
 */
function comment(id: string, content = '内容'): PixivComment {
    return {
        id,
        content,
        userId: '42',
        userName: '测试用户',
        avatarUrl: null,
        parentCommentId: null,
        created: '2025-01-02T03:04:05+09:00',
        hasReplies: false,
    }
}

/**
 * 建一组可调的作品号与离线开关。
 *
 * @returns 组合式函数与两个信号
 */
function mountComments(): {
    state: ReturnType<typeof useWorkComments>
    illustId: ReturnType<typeof ref<string>>
    offline: ReturnType<typeof ref<boolean>>
} {
    const illustId = ref('100')
    const offline = ref(false)
    const state = useWorkComments({ illustId, offline })
    return { state, illustId, offline }
}

beforeEach(() => {
    vi.clearAllMocks()
})

describe('作品评论加载与分页', () => {
    it('首屏加载后写入列表与下一页游标，同一作品不重复请求', async () => {
        listPixivCommentsMock.mockResolvedValue({
            items: [comment('1'), comment('2')],
            nextCursor: 'cursor-2',
        })
        const { state } = mountComments()

        await state.load('100')
        expect(listPixivCommentsMock).toHaveBeenCalledTimes(1)
        expect(listPixivCommentsMock).toHaveBeenCalledWith('100', { limit: 20 })
        expect(state.comments.value.map((item) => item.id)).toEqual(['1', '2'])
        expect(state.cursor.value).toBe('cursor-2')
        expect(state.loading.value).toBe(false)

        await state.load('100')
        expect(listPixivCommentsMock).toHaveBeenCalledTimes(1)
    })

    it('翻页携带游标并追加到已有列表', async () => {
        listPixivCommentsMock
            .mockResolvedValueOnce({ items: [comment('1')], nextCursor: 'next-1' })
            .mockResolvedValueOnce({ items: [comment('2')], nextCursor: null })
        const { state } = mountComments()

        await state.load('100')
        await state.load('100', true)

        expect(listPixivCommentsMock).toHaveBeenLastCalledWith('100', {
            limit: 20,
            cursor: 'next-1',
        })
        expect(state.comments.value.map((item) => item.id)).toEqual(['1', '2'])
        expect(state.cursor.value).toBeNull()
        expect(state.more.value).toBe(false)

        await state.load('100', true)
        expect(listPixivCommentsMock).toHaveBeenCalledTimes(2)
    })

    it('加载失败时透出可读原因并复位加载态', async () => {
        listPixivCommentsMock.mockRejectedValue(new Error('Pixiv 请求失败'))
        const { state } = mountComments()

        await state.load('100')

        expect(state.error.value).toBe('Pixiv 请求失败')
        expect(state.loading.value).toBe(false)
        expect(state.comments.value).toEqual([])
    })

    it('切换作品后丢弃旧作品的迟到结果', async () => {
        let resolveFirst: (value: {
            items: PixivComment[]
            nextCursor: string | null
        }) => void = () => undefined
        listPixivCommentsMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve
                }),
        )
        const { state, illustId } = mountComments()

        const pending = state.load('100')
        illustId.value = '200'
        resolveFirst({ items: [comment('old')], nextCursor: 'old-next' })
        await pending

        expect(state.comments.value).toEqual([])
        expect(state.cursor.value).toBeNull()
    })

    it('本地模式不请求评论', async () => {
        const { state, offline } = mountComments()
        offline.value = true

        await state.load('100')

        expect(listPixivCommentsMock).not.toHaveBeenCalled()
    })

    it('发表评论成功后清空草稿并重读第一页', async () => {
        listPixivCommentsMock
            .mockResolvedValueOnce({ items: [comment('1')], nextCursor: null })
            .mockResolvedValueOnce({ items: [comment('1'), comment('2')], nextCursor: null })
        addPixivCommentMock.mockResolvedValue({ id: '900', created: '2025-01-02T03:04:05Z' })
        const { state } = mountComments()

        await state.load('100')
        state.draft.value = '  新评论  '
        await state.post()

        expect(addPixivCommentMock).toHaveBeenCalledWith('100', '新评论')
        expect(state.draft.value).toBe('')
        expect(listPixivCommentsMock).toHaveBeenCalledTimes(2)
        expect(state.comments.value).toHaveLength(2)
    })

    it('发表评论失败时保留草稿并显示错误', async () => {
        addPixivCommentMock.mockRejectedValue(new Error('评论发送失败'))
        const { state } = mountComments()
        state.draft.value = '保留我'

        await state.post()

        expect(state.draft.value).toBe('保留我')
        expect(state.error.value).toBe('评论发送失败')
        expect(state.posting.value).toBe(false)
    })
})

describe('评论时间格式化', () => {
    it('可解析时间交给格式化函数', () => {
        expect(formatCommentTime('2025-01-02T03:04:05Z', () => '已格式化')).toBe('已格式化')
    })

    it('无法解析时原样返回', () => {
        expect(formatCommentTime('不是时间')).toBe('不是时间')
    })
})
