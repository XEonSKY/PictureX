import { ref, type Ref } from 'vue'
import type { PixivComment } from '@picturex/contracts'
import { t } from '@picturex/renderer/lib/i18n'
import { formatDateTime } from '@picturex/renderer/lib/format'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { addPixivComment, listPixivComments } from '../../api/pixiv'

/** 评论首屏与翻页的每页条数。 */
export const WORK_COMMENT_PAGE_SIZE = 20

/** 评论组合式函数的注入依赖。 */
export interface UseWorkCommentsOptions {
    /** 当前作品号 */
    illustId: Ref<string>
    /** 是否本地模式：本地模式不请求评论 */
    offline: Ref<boolean>
}

/** 评论状态与动作。 */
export interface UseWorkCommentsResult {
    /** 当前作品的评论（第一页与已加载的后续页） */
    comments: Ref<PixivComment[]>
    /** 下一页游标；null 表示没有更多 */
    cursor: Ref<string | null>
    /** 首屏加载中 */
    loading: Ref<boolean>
    /** 翻页加载中 */
    more: Ref<boolean>
    /** 加载或发布失败原因 */
    error: Ref<string | null>
    /** 输入框内容 */
    draft: Ref<string>
    /** 发送中 */
    posting: Ref<boolean>
    /** 读取首屏或下一页 */
    load: (illustId: string, more?: boolean) => Promise<void>
    /** 发送顶层评论 */
    post: () => Promise<void>
    /** 清空列表与加载态（进入本地模式时使用） */
    reset: () => void
}

/**
 * 把评论时间格式化成可读文本；无法解析时原样返回。
 *
 * @param created ISO 时间串
 * @param format 时间格式化函数，默认按应用语言输出
 * @returns 展示文本
 */
export function formatCommentTime(
    created: string,
    format: (timestamp: number) => string = formatDateTime,
): string {
    const time = Date.parse(created)
    return Number.isFinite(time) ? format(time) : created
}

/**
 * 管理作品评论的加载、分页与发布。
 *
 * 组合式函数只接收 Ref，不访问组件模板；离线判断与“同一作品只拉一次”的
 * 去重都留在内部，父组件只负责在抽屉打开时调用 load。
 *
 * @param options 当前作品与本地模式信号
 * @returns 评论状态与动作
 */
export function useWorkComments(options: UseWorkCommentsOptions): UseWorkCommentsResult {
    const { illustId, offline } = options

    /** 当前作品的评论（第一页与已加载的后续页）。 */
    const comments = ref<PixivComment[]>([])
    /** 评论下一页游标；null 表示没有更多。 */
    const cursor = ref<string | null>(null)
    /** 评论首屏加载中。 */
    const loading = ref(false)
    /** 评论翻页加载中。 */
    const more = ref(false)
    /** 评论加载失败原因。 */
    const error = ref<string | null>(null)
    /** 评论输入框内容。 */
    const draft = ref('')
    /** 评论发送中。 */
    const posting = ref(false)
    /** 已经请求过评论的作品号。 */
    let loadedFor = ''

    /**
     * 读取评论：首屏与翻页共用，失败只提示本区块。
     *
     * @param targetId 作品号
     * @param append 是否追加下一页
     * @returns 无
     */
    async function load(targetId: string, append = false): Promise<void> {
        if (targetId === '' || offline.value) {
            return
        }
        if (append) {
            if (cursor.value === null || more.value) {
                return
            }
            more.value = true
        } else {
            if (loadedFor === targetId) {
                return
            }
            loadedFor = targetId
            comments.value = []
            cursor.value = null
            loading.value = true
        }
        error.value = null
        try {
            const page = await listPixivComments(targetId, {
                limit: WORK_COMMENT_PAGE_SIZE,
                ...(append && cursor.value !== null ? { cursor: cursor.value } : {}),
            })
            if (illustId.value !== targetId) {
                return
            }
            comments.value = append ? [...comments.value, ...page.items] : page.items
            cursor.value = page.nextCursor
        } catch (caught) {
            if (illustId.value === targetId) {
                error.value = describeIpcError(caught, t('pixiv.comments.failed'))
            }
        } finally {
            if (illustId.value === targetId) {
                loading.value = false
                more.value = false
            }
        }
    }

    /**
     * 发送评论：成功后清空输入框并重读第一页。
     *
     * @returns 无
     */
    async function post(): Promise<void> {
        const text = draft.value.trim()
        const targetId = illustId.value
        if (text === '' || targetId === '' || posting.value) {
            return
        }
        posting.value = true
        error.value = null
        try {
            await addPixivComment(targetId, text)
            draft.value = ''
            loadedFor = ''
            await load(targetId)
        } catch (caught) {
            error.value = describeIpcError(caught, t('pixiv.comments.postFailed'))
        } finally {
            posting.value = false
        }
    }

    /**
     * 清空评论列表与加载态，保留去重标记以维持原有行为。
     *
     * @returns 无
     */
    function reset(): void {
        comments.value = []
        loading.value = false
    }

    return {
        comments,
        cursor,
        loading,
        more,
        error,
        draft,
        posting,
        load,
        post,
        reset,
    }
}
