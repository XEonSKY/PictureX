/**
 * 独立文件查看器的右键菜单：复制图片到剪贴板、另存为与打开详情抽屉。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { ViewerMedia } from '../contracts'
import type { PxMenuItem } from '../design-system/components/types.ts'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'

/** 右键菜单依赖。 */
export interface LocalViewerMenuOptions {
    /** 当前媒体。 */
    readonly media: Ref<ViewerMedia | null>
    /** 是否视频。 */
    readonly isVideo: ComputedRef<boolean>
    /** 当前抽屉面板。 */
    readonly drawer: Ref<string | null>
    /** 打开另存为。 */
    readonly openSaveAs: () => void
    /** 显示一次性提示。 */
    readonly showNotice: (text: string) => void
}

/** 创建右键菜单组合式。 */
export function useLocalViewerMenu(options: LocalViewerMenuOptions) {
    const { media } = options
    /** 右键菜单状态。 */
    const contextMenu = ref<{ x: number; y: number } | null>(null)

    /** 右键菜单条目；视频不提供复制图片。 */
    const menuItems = computed<PxMenuItem[]>(() => {
        if (!media.value) {
            return []
        }
        const items: PxMenuItem[] = []
        if (!options.isVideo.value) {
            items.push({ key: 'copy', label: t('menu.copyImage') })
        }
        items.push({ key: 'saveAs', label: t('saveAs.title') })
        items.push({ key: 'info', label: t('viewer.info') })
        return items
    })

    /** 打开右键菜单。 */
    function onContextMenu(event: MouseEvent): void {
        if (!media.value) {
            return
        }
        event.preventDefault()
        contextMenu.value = { x: event.clientX, y: event.clientY }
    }

    /** 把当前图片复制到剪贴板。 */
    async function copyImageToClipboard(): Promise<void> {
        const item = media.value
        if (!item) {
            return
        }
        try {
            await window.picturex.app.copyImage(item.url)
            options.showNotice(t('viewer.copied'))
        } catch (caught) {
            options.showNotice(
                t('viewer.copyFailed', {
                    reason: describeIpcError(caught, t('common.error')),
                }),
            )
        }
    }

    /** 处理右键菜单选择。 */
    function onMenuSelect(key: string): void {
        if (key === 'copy') {
            void copyImageToClipboard()
        } else if (key === 'saveAs') {
            options.openSaveAs()
        } else if (key === 'info') {
            options.drawer.value = 'info'
        }
    }

    return { contextMenu, menuItems, onContextMenu, onMenuSelect }
}
