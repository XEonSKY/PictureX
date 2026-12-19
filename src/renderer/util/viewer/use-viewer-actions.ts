/**
 * 查看器浮层交互：提示条、右键菜单、跳序号弹窗、复制图片、AI 打标、恢复与空白点击关闭。
 */
import { computed, ref, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { tagAlbumAssets } from '../api/ai'
import { t } from '../i18n'
import { describeIpcError } from '../ipc-error'

/** 剪贴板与打标提示的展示时长。 */
const noticeDurationMs = 2200

/** 浮层交互依赖。 */
export interface ViewerActionsOptions {
    /** 当前展示资产。 */
    readonly current: () => AssetSummary | null
    /** 当前下标（从 0 开始）。 */
    readonly index: () => number
    /** 列表总数。 */
    readonly totalCount: () => number
    /** 跳到指定下标。 */
    readonly jumpTo: (index: number) => void
    /** 是否回收站模式。 */
    readonly trash: () => boolean
    /** 编辑态。 */
    readonly editing: () => boolean
    /** 当前资产匹配的模块扩展页。 */
    readonly matchedPanels: () => readonly { readonly key: string; readonly labelKey: string }[]
    /** 抽屉状态与切换。 */
    readonly panels: {
        readonly infoOpen: Ref<boolean>
        readonly tagOpen: Ref<boolean>
        readonly similarOpen: Ref<boolean>
        readonly toggleInfo: (page: string | null) => void
    }
    /** 复制图片到剪贴板。 */
    readonly copyImage: (url: string) => Promise<void>
    /** 打开编辑器。 */
    readonly openEditor: () => void
    /** 打开另存为。 */
    readonly openSaveAs: () => void
    /** 请求关闭查看器。 */
    readonly requestClose: () => void
    /** 恢复回收站资产。 */
    readonly onRestore: (asset: AssetSummary) => void
    /** 切换收藏。 */
    readonly onFavorite: (asset: AssetSummary) => void
    /** 移入回收站。 */
    readonly onRemove: (asset: AssetSummary) => void
    /** 标签已变化。 */
    readonly onTagsChanged: () => void
}

/** 创建查看器浮层交互组合式。 */
export function useViewerActions(options: ViewerActionsOptions) {
    const { current, panels } = options
    /** 剪贴板/打标的一次性提示。 */
    const notice = ref<{ text: string; ok: boolean } | null>(null)
    let noticeTimer: ReturnType<typeof setTimeout> | null = null
    /** 右键菜单状态；打开时屏蔽舞台上的边缘翻页。 */
    const contextMenu = ref<{ x: number; y: number } | null>(null)
    /** 跳序号弹窗。 */
    const jumpOpen = ref(false)
    const jumpValue = ref('')
    /** AI 打标进行中。 */
    const aiTagging = ref(false)

    /** 展示一条短暂的状态提示。 */
    function showNotice(text: string, ok: boolean): void {
        if (noticeTimer !== null) {
            clearTimeout(noticeTimer)
        }
        notice.value = { text, ok }
        noticeTimer = setTimeout(() => {
            notice.value = null
            noticeTimer = null
        }, noticeDurationMs)
    }

    /** 打开「跳到第几张」。 */
    function openJump(): void {
        jumpValue.value = String(options.index() + 1)
        jumpOpen.value = true
    }

    /** 按输入序号跳转；越界自动夹到列表范围。 */
    function confirmJump(): void {
        const value = Number.parseInt(jumpValue.value, 10)
        if (Number.isFinite(value)) {
            options.jumpTo(Math.min(Math.max(value - 1, 0), options.totalCount() - 1))
        }
        jumpOpen.value = false
    }

    /** 右键菜单条目；视频不提供复制图片。 */
    const menuItems = computed(() => {
        const asset = current()
        if (!asset) {
            return []
        }
        const items: { key: string; label: string; danger?: boolean }[] = []
        if (options.trash()) {
            // 回收站只留恢复与复制：详情、标签、编辑都依赖活动资产的索引。
            items.push({ key: 'restore', label: t('asset.restore') })
            if (asset.kind !== 'video') {
                items.push({ key: 'copy', label: t('menu.copyImage') })
            }
            return items
        }
        if (asset.kind !== 'video') {
            items.push({ key: 'copy', label: t('menu.copyImage') })
            items.push({ key: 'edit', label: t('editor.title') })
        }
        items.push({ key: 'saveAs', label: t('saveAs.title') })
        items.push({
            key: 'favorite',
            label: asset.favorite ? t('menu.unfavorite') : t('menu.favorite'),
        })
        items.push({ key: 'tags', label: t('tags.panel') })
        // 相似检索基于图片向量索引，视频没有可检索的向量，不提供入口。
        if (asset.kind !== 'video') {
            items.push({ key: 'similar', label: t('similar.action') })
        }
        // 资产匹配的模块扩展页统一放进详情抽屉的滑块里，菜单直接打开对应页。
        for (const panel of options.matchedPanels()) {
            items.push({ key: 'panel:' + panel.key, label: t(panel.labelKey) })
        }
        items.push({ key: 'info', label: t('viewer.info') })
        items.push({ key: 'delete', label: t('menu.delete'), danger: true })
        return items
    })

    /** 对当前资产执行 AI 打标。 */
    async function runAiTag(): Promise<void> {
        if (options.trash()) {
            return
        }
        const asset = current()
        if (!asset || asset.kind === 'video' || aiTagging.value) {
            return
        }
        aiTagging.value = true
        try {
            const result = await tagAlbumAssets(asset.albumId, [asset.seq], 1)
            showNotice(t('viewer.aiTagged', { count: result.tagged ?? 0 }), true)
            options.onTagsChanged()
        } catch (caught) {
            showNotice(
                t('viewer.aiTagFailed', {
                    reason: describeIpcError(caught, t('common.error')),
                }),
                false,
            )
        } finally {
            aiTagging.value = false
        }
    }

    /** 把当前图片复制到系统剪贴板。 */
    async function copyImage(): Promise<void> {
        const asset = current()
        if (!asset || asset.kind === 'video' || !asset.originalUrl) {
            return
        }
        try {
            await options.copyImage(asset.originalUrl)
            showNotice(t('viewer.copied'), true)
        } catch (caught) {
            const reason =
                caught instanceof Error && caught.message ? caught.message : t('common.error')
            showNotice(t('viewer.copyFailed', { reason }), false)
        }
    }

    /** 在指针位置打开右键菜单。 */
    function onContextMenu(event: MouseEvent): void {
        if (!current()) {
            return
        }
        const target = event.target
        // 工具栏与侧边面板保留原生右键行为，避免误开舞台菜单。
        if (
            target instanceof HTMLElement &&
            (target.closest('.chrome') ||
                target.closest('.chrome-meta') ||
                target.closest('.viewer__drawer'))
        ) {
            return
        }
        event.preventDefault()
        contextMenu.value = { x: event.clientX, y: event.clientY }
    }

    /** 处理右键菜单选择。 */
    function onMenuSelect(key: string): void {
        const asset = current()
        if (!asset) {
            return
        }
        if (key === 'restore') {
            options.onRestore(asset)
        } else if (key === 'copy') {
            void copyImage()
        } else if (key === 'edit') {
            options.openEditor()
        } else if (key === 'saveAs') {
            options.openSaveAs()
        } else if (key === 'favorite') {
            options.onFavorite(asset)
        } else if (key === 'tags') {
            panels.tagOpen.value = true
            panels.infoOpen.value = false
            panels.similarOpen.value = false
        } else if (key === 'similar') {
            panels.similarOpen.value = true
            panels.infoOpen.value = false
            panels.tagOpen.value = false
        } else if (key.startsWith('panel:')) {
            panels.toggleInfo(key.slice('panel:'.length))
        } else if (key === 'info') {
            panels.toggleInfo(null)
        } else if (key === 'delete') {
            options.onRemove(asset)
        }
    }

    /** 回收站模式下恢复当前资产。 */
    function restoreCurrent(): void {
        const asset = current()
        if (!options.trash() || !asset) {
            return
        }
        options.onRestore(asset)
    }

    /** 点击舞台空白：直接退出查看器（面板打开时也不只收面板）。 */
    function onStageClick(event: MouseEvent): void {
        if (options.editing()) {
            return
        }
        if (event.target !== event.currentTarget) {
            return
        }
        options.requestClose()
    }

    /** 组件卸载时清理提示计时器。 */
    function disposeActions(): void {
        if (noticeTimer !== null) {
            clearTimeout(noticeTimer)
            noticeTimer = null
        }
    }

    return {
        notice,
        showNotice,
        contextMenu,
        menuItems,
        jumpOpen,
        jumpValue,
        openJump,
        confirmJump,
        aiTagging,
        runAiTag,
        copyImage,
        onContextMenu,
        onMenuSelect,
        restoreCurrent,
        onStageClick,
        disposeActions,
    }
}
