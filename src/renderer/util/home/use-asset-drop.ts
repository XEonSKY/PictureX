import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import type { AlbumSummary } from '../../contracts'
import { carriesFiles, resolveDroppedPath } from '../drop-import'
import { startImport } from '../engine'
import { collectDroppedSources } from '../import-source'
import { describeIpcError } from '../ipc-error'
import { t } from '../i18n'
import { hasActiveTask, refreshTaskIndicator } from '../task-indicator'

/** 相册媒体页拖放导入所需的外部状态。 */
export interface UseAssetDropOptions {
    /** 当前打开的相册 */
    album: Ref<AlbumSummary | null>
    /** 当前是否允许投放（仅 assets 页且非关联/全局相册） */
    enabled: Ref<boolean>
    /** 失败提示 */
    onError: (message: string) => void
    /** 导入任务创建后的刷新 */
    onImported: () => Promise<void> | void
    /** 导入任务创建后的成功提示 */
    onQueued: (count: number) => void
}

/** 相册媒体页拖放导入状态与事件处理。 */
export interface UseAssetDrop {
    /** 拖拽悬停中 */
    dragging: Ref<boolean>
    /** dragenter 处理 */
    onDragEnter: (event: DragEvent) => void
    /** dragover 处理 */
    onDragOver: (event: DragEvent) => void
    /** dragleave 处理 */
    onDragLeave: (event: DragEvent) => void
    /** drop 处理 */
    onDrop: (event: DragEvent) => Promise<void>
}

/**
 * 相册媒体页的拖放导入。
 *
 * 只在允许导入的资产页接管拖拽；相册卡片有自己的投放目标，事件在那里被 stop，
 * 不会冒泡到这里。目录与文件都作为源交给引擎，渲染层不展开目录。
 *
 * @param options 相册、启用条件与结果回调
 * @returns 拖拽状态与事件处理函数
 */
export function useAssetDrop(options: UseAssetDropOptions): UseAssetDrop {
    const dragging = ref(false)
    let depth = 0
    let importing = false

    /** 本地创建请求在途或任务中心已有该相册的活动导入，均阻止再次入队。 */
    function isImportBlocked(albumId: number): boolean {
        return importing || hasActiveTask('import', albumId)
    }

    /**
     * 清空拖拽高亮。
     *
     * @returns 无
     */
    function resetDrag(): void {
        depth = 0
        dragging.value = false
    }

    /**
     * 拖拽进入媒体页。
     *
     * @param event 拖拽事件
     * @returns 无
     */
    function onDragEnter(event: DragEvent): void {
        const albumId = options.album.value?.id
        if (
            (albumId !== undefined && isImportBlocked(albumId)) ||
            !options.enabled.value ||
            !carriesFiles(event.dataTransfer)
        ) {
            return
        }
        event.preventDefault()
        depth += 1
        dragging.value = true
    }

    /**
     * 拖拽在媒体页上方移动：持续阻止默认行为，否则不会派发 drop。
     *
     * @param event 拖拽事件
     * @returns 无
     */
    function onDragOver(event: DragEvent): void {
        const albumId = options.album.value?.id
        if (
            (albumId !== undefined && isImportBlocked(albumId)) ||
            !options.enabled.value ||
            !carriesFiles(event.dataTransfer)
        ) {
            return
        }
        event.preventDefault()
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = 'copy'
        }
        dragging.value = true
    }

    /**
     * 拖拽离开媒体页：指针仍在容器内时不灭高亮。
     *
     * @param event 拖拽事件
     * @returns 无
     */
    function onDragLeave(event: DragEvent): void {
        if (!options.enabled.value) {
            return
        }
        const current = event.currentTarget as Node | null
        const next = event.relatedTarget as Node | null
        if (current && next && current.contains(next)) {
            return
        }
        depth = Math.max(0, depth - 1)
        if (depth === 0) {
            dragging.value = false
        }
    }

    /**
     * 投放：收集真实路径后启动一个导入任务并刷新资产。
     *
     * @param event 拖拽事件
     * @returns 无
     */
    async function onDrop(event: DragEvent): Promise<void> {
        if (!options.enabled.value) {
            return
        }
        event.preventDefault()
        event.stopPropagation()
        resetDrag()
        const result = collectDroppedSources(event.dataTransfer, resolveDroppedPath)
        if (result.sources.length === 0) {
            options.onError(t('album.dropFailed'))
            return
        }
        const album = options.album.value
        if (!album || album.kind === 'linked' || isImportBlocked(album.id)) {
            return
        }
        importing = true
        const [first, ...rest] = result.sources
        if (!first) {
            importing = false
            return
        }
        try {
            await startImport(
                album.id,
                first.path,
                rest.map((source) => source.path),
            )
            // 等任务中心种子刷新完成后再撤销本地守卫，避免 startImport 返回与
            // task.status 事件之间出现「无守卫」窗口。
            await refreshTaskIndicator()
        } catch (error) {
            importing = false
            options.onError(describeIpcError(error, t('album.dropFailed')))
            return
        }
        importing = false
        options.onQueued(result.sources.length)
        await options.onImported()
    }

    onMounted(() => {
        // 拖拽在页面之外结束（拖出窗口、按 Esc）时浏览器不一定补发配对的 dragleave。
        window.addEventListener('dragend', resetDrag)
        window.addEventListener('drop', resetDrag)
    })

    onBeforeUnmount(() => {
        window.removeEventListener('dragend', resetDrag)
        window.removeEventListener('drop', resetDrag)
        resetDrag()
    })

    return { dragging, onDragEnter, onDragOver, onDragLeave, onDrop }
}
