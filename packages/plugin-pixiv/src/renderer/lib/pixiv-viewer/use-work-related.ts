import { ref, type Ref } from 'vue'
import type { PixivOnlineWork } from '@picturex/contracts'
import { listPixivRelated } from '../../api/pixiv'

/** 相关作品组合式函数的注入依赖。 */
export interface UseWorkRelatedOptions {
    /** 当前作品号 */
    illustId: Ref<string>
    /** 是否本地模式：本地模式不请求相关作品 */
    offline: Ref<boolean>
}

/** 相关作品状态与动作。 */
export interface UseWorkRelatedResult {
    /** 相关作品列表 */
    related: Ref<PixivOnlineWork[]>
    /** 是否正在读取 */
    loading: Ref<boolean>
    /** 读取当前作品的相关作品 */
    load: (illustId: string) => Promise<void>
    /** 清空列表与加载态（进入本地模式时使用） */
    reset: () => void
}

/**
 * 管理右侧抽屉里的相关作品。
 *
 * 只在抽屉打开时请求；失败按「没有推荐」处理，界面不出现错误块。
 *
 * @param options 当前作品与本地模式信号
 * @returns 相关作品状态与动作
 */
export function useWorkRelated(options: UseWorkRelatedOptions): UseWorkRelatedResult {
    const { illustId, offline } = options
    /** 右侧抽屉里的相关作品。 */
    const related = ref<PixivOnlineWork[]>([])
    /** 相关作品正在读取。 */
    const loading = ref(false)
    /** 已经请求过相关作品的作品号：抽屉反复开关不重复联网。 */
    let loadedFor = ''

    /**
     * 读取当前作品的相关作品。
     *
     * @param targetId 作品号
     * @returns 无
     */
    async function load(targetId: string): Promise<void> {
        if (targetId === '' || offline.value || loadedFor === targetId) {
            return
        }
        loadedFor = targetId
        loading.value = true
        related.value = []
        try {
            const page = await listPixivRelated(targetId, { limit: 12 })
            if (illustId.value !== targetId) {
                return
            }
            related.value = page.items
        } catch {
            // 未登录、限流或上游没有推荐：保持空列表即可。
        } finally {
            if (illustId.value === targetId) {
                loading.value = false
            }
        }
    }

    /**
     * 清空相关作品、加载态与去重标记。
     *
     * 本地/在线状态切换后来源变了，同一个作品号需要重新请求；
     * 只清列表会把首次请求的标记留下，再次打开同一作品就永远不加载。
     *
     * @returns 无
     */
    function reset(): void {
        related.value = []
        loading.value = false
        loadedFor = ''
    }

    return { related, loading, load, reset }
}
