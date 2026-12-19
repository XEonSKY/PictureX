/**
 * 独立文件查看器的资产关联：把外部文件登记进全局相册、失败退避重试，
 * 以及基于关联身份的 AI 打标、收藏切换与移入回收站。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { ViewerMedia } from '../contracts'
import { linkExternalFile } from '../util/api/albums'
import { tagAlbumAssets } from '../util/api/ai'
import { removeAsset, setAssetFavorite } from '../util/api/assets'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'

/** 关联缓存上限：长时间逐张浏览大量独立文件时只保留最近 N 条，避免无界增长（UI-24）。 */
const MAX_LINKED_PATHS = 256
/** 关联失败后的最大重试次数。 */
const maxLinkAttempts = 5

/** 关联组合式依赖。 */
export interface LocalViewerLinkedOptions {
    /** 当前媒体。 */
    readonly media: Ref<ViewerMedia | null>
    /** 是否视频。 */
    readonly isVideo: ComputedRef<boolean>
    /** 显示一次性提示。 */
    readonly showNotice: (text: string) => void
    /** 关闭窗口。 */
    readonly onClose: () => void
}

/** 创建资产关联组合式。 */
export function useLocalViewerLinked(options: LocalViewerLinkedOptions) {
    const { media } = options
    /** 已请求过关联的文件路径，避免同一文件反复提交。 */
    const linkedPaths = new Set<string>()
    /** 路径到关联资产身份的映射。 */
    const linkedByPath = ref<Record<string, { albumId: string; seq: number }>>({})
    /** 当前关联资产是否已收藏。 */
    const favorite = ref(false)
    /** AI 打标进行中。 */
    const aiTagging = ref(false)
    /** 等待关联的文件路径。 */
    const pendingLinks = new Set<string>()
    /** 每条路径已经尝试过的关联次数，用于退避。 */
    const linkAttempts = new Map<string, number>()
    /** 重试定时器句柄。 */
    let linkRetryTimer: ReturnType<typeof setTimeout> | null = null

    /** 把关联缓存裁剪到最近 N 条（保留当前媒体路径）。 */
    function trimLinked(): void {
        while (linkedPaths.size > MAX_LINKED_PATHS) {
            const oldest = linkedPaths.values().next().value
            if (oldest === undefined) {
                break
            }
            linkedPaths.delete(oldest)
        }
        const keys = Object.keys(linkedByPath.value)
        if (keys.length > MAX_LINKED_PATHS) {
            const currentPath = media.value?.path ?? ''
            const keep = keys.slice(keys.length - MAX_LINKED_PATHS)
            if (currentPath !== '' && !keep.includes(currentPath)) {
                keep.push(currentPath)
            }
            const next: Record<string, { albumId: string; seq: number }> = {}
            for (const key of keep) {
                const value = linkedByPath.value[key]
                if (value) {
                    next[key] = value
                }
            }
            linkedByPath.value = next
        }
    }

    /** 当前媒体关联到的资产身份。 */
    const linkedAsset = computed(() => {
        const path = media.value?.path ?? ''
        return linkedByPath.value[path] ?? null
    })

    /** 把当前媒体关联进全局相册。 */
    function linkMedia(item: ViewerMedia | null): void {
        const path = item?.path ?? ''
        if (path === '' || linkedPaths.has(path)) {
            return
        }
        linkedPaths.add(path)
        trimLinked()
        void attemptLink(path)
    }

    /** 尝试关联一次；失败时按次数退避重试。 */
    async function attemptLink(path: string): Promise<void> {
        try {
            const result = await linkExternalFile(path)
            pendingLinks.delete(path)
            linkAttempts.delete(path)
            linkedByPath.value = {
                ...linkedByPath.value,
                [path]: { albumId: result.albumId, seq: result.seq },
            }
            trimLinked()
        } catch (caught: unknown) {
            const attempts = (linkAttempts.get(path) ?? 0) + 1
            linkAttempts.set(path, attempts)
            if (attempts >= maxLinkAttempts) {
                linkedPaths.delete(path)
                linkAttempts.delete(path)
                pendingLinks.delete(path)
                options.showNotice(
                    caught instanceof Error && caught.message
                        ? caught.message
                        : t('viewer.linkFailed'),
                )
                return
            }
            pendingLinks.add(path)
            scheduleLinkRetry()
        }
    }

    /** 安排一次补关联：同一条等待队列共用一个定时器。 */
    function scheduleLinkRetry(): void {
        if (linkRetryTimer !== null) {
            return
        }
        linkRetryTimer = setTimeout(() => {
            linkRetryTimer = null
            retryPendingLinks()
        }, 1500)
    }

    /** 重试所有等待中的关联。 */
    function retryPendingLinks(): void {
        if (pendingLinks.size === 0) {
            return
        }
        for (const path of [...pendingLinks]) {
            pendingLinks.delete(path)
            void attemptLink(path)
        }
    }

    /** 对当前关联资产执行 AI 打标。 */
    async function runAiTag(): Promise<void> {
        const linked = linkedAsset.value
        if (!linked || options.isVideo.value || aiTagging.value) {
            return
        }
        aiTagging.value = true
        try {
            const result = await tagAlbumAssets(linked.albumId, [linked.seq], 1)
            options.showNotice(t('viewer.aiTagged', { count: result.tagged }))
        } catch (caught) {
            options.showNotice(
                t('viewer.aiTagFailed', {
                    reason: describeIpcError(caught, t('common.error')),
                }),
            )
        } finally {
            aiTagging.value = false
        }
    }

    /** 切换收藏状态。 */
    async function toggleFavorite(): Promise<void> {
        const linked = linkedAsset.value
        if (!linked) {
            return
        }
        try {
            const updated = await setAssetFavorite(linked.albumId, linked.seq, !favorite.value)
            favorite.value = updated.favorite
        } catch (caught) {
            options.showNotice(describeIpcError(caught, t('common.error')))
        }
    }

    /** 把关联资产移入回收站并关闭窗口（不删除磁盘原文件）。 */
    async function removeLinked(): Promise<void> {
        const linked = linkedAsset.value
        const path = media.value?.path ?? ''
        if (!linked || path === '') {
            return
        }
        try {
            await removeAsset(linked.albumId, linked.seq)
            const next = { ...linkedByPath.value }
            delete next[path]
            linkedByPath.value = next
            options.onClose()
        } catch (caught) {
            options.showNotice(describeIpcError(caught, t('common.error')))
        }
    }

    /** 换图时清空收藏回显。 */
    function resetFavorite(): void {
        favorite.value = false
    }

    /** 组件卸载时清理重试定时器。 */
    function disposeLinked(): void {
        if (linkRetryTimer !== null) {
            clearTimeout(linkRetryTimer)
            linkRetryTimer = null
        }
    }

    return {
        linkedAsset,
        favorite,
        aiTagging,
        linkMedia,
        retryPendingLinks,
        runAiTag,
        toggleFavorite,
        removeLinked,
        resetFavorite,
        disposeLinked,
    }
}
