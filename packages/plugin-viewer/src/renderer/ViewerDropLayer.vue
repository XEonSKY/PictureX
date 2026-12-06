<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { t } from '@picturex/renderer/lib/i18n'

/**
 * 窗口级拖拽投放提示层。
 *
 * 监听挂在 window 上（整窗任意位置都可投放），只绘制一层无投影的半透明描边提示；
 * 提示层自身 pointer-events 为 none，不拦截任何点击或滚动。
 */
const props = withDefaults(
    defineProps<{
        /** 宿主窗口：主窗口只转发路径开窗，查看器窗口把路径交给父组件处理。 */
        mode?: 'main' | 'viewer'
    }>(),
    { mode: 'main' },
)

const emit = defineEmits<{
    /** 查看器窗口投放完成，携带解析后的真实路径。 */
    dropped: [paths: string[]]
}>()

/** 是否有文件正被拖拽在窗口上空。 */
const active = ref(false)

/** 指针是否正悬停在相册卡片上：卡片自己处理导入，提示层不应覆盖。 */
const overCard = ref(false)

/** dragenter/dragleave 在子元素间会成对触发，用计数判断是否真正离开窗口。 */
let dragDepth = 0

/**
 * 判断拖拽事件的目标是否位于相册卡片内。
 *
 * 相册卡片是独立投放目标（拖入即导入），此时若仍显示整窗提示层会与卡片提示叠在一起。
 *
 * @param event 拖拽事件
 * @returns 目标在相册卡片内时返回 true
 */
function isOverAlbumCard(event: DragEvent): boolean {
    const target = event.target
    return target instanceof Element && target.closest('.album-card') !== null
}

/**
 * 按拖拽深度与是否悬停在相册卡片上刷新提示层可见性。
 *
 * @returns 无
 */
function syncActive(): void {
    active.value = dragDepth > 0 && !overCard.value
}

/**
 * 判断拖拽内容是否包含文件。
 *
 * @param event 拖拽事件
 * @returns 含文件时返回 true
 */
function carriesFiles(event: DragEvent): boolean {
    return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

/**
 * 进入投放区：显示提示层。
 *
 * @param event 拖拽事件
 * @returns 无
 */
function onDragEnter(event: DragEvent): void {
    if (!carriesFiles(event)) {
        return
    }
    event.preventDefault()
    dragDepth += 1
    overCard.value = isOverAlbumCard(event)
    syncActive()
}

/**
 * 在投放区上方移动：阻止默认行为，否则浏览器会拦截 drop。
 *
 * @param event 拖拽事件
 * @returns 无
 */
function onDragOver(event: DragEvent): void {
    if (!carriesFiles(event)) {
        return
    }
    event.preventDefault()
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy'
    }
    overCard.value = isOverAlbumCard(event)
    syncActive()
}

/**
 * 离开投放区：计数归零后隐藏提示层。
 *
 * @returns 无
 */
function onDragLeave(): void {
    dragDepth = Math.max(0, dragDepth - 1)
    overCard.value = false
    syncActive()
}

/**
 * 投放：取出所有文件的真实路径并交给主进程分流。
 *
 * @param event 拖拽事件
 * @returns 无
 */
function onDrop(event: DragEvent): void {
    event.preventDefault()
    dragDepth = 0
    overCard.value = false
    active.value = false
    const files = Array.from(event.dataTransfer?.files ?? [])
    const paths: string[] = []
    for (const file of files) {
        try {
            const resolved = window.picturex.app.getPathForFile(file)
            if (resolved.length > 0) {
                paths.push(resolved)
            }
        } catch {
            // 非本地文件（如浏览器拖出的临时文件）没有真实路径，直接忽略。
        }
    }
    if (paths.length === 0) {
        return
    }
    if (props.mode === 'main') {
        // 主窗口不显示媒体：由主进程为每个文件新开一个查看器窗口。
        // 开关关闭时处理器可能不在，失败静默处理，避免未捕获的 Promise 弹窗。
        window.picturex.viewer.openPaths(paths).catch(() => undefined)
        return
    }
    emit('dropped', paths)
}

onMounted(() => {
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
})

onBeforeUnmount(() => {
    window.removeEventListener('dragenter', onDragEnter)
    window.removeEventListener('dragover', onDragOver)
    window.removeEventListener('dragleave', onDragLeave)
    window.removeEventListener('drop', onDrop)
})
</script>

<template>
    <div v-if="active" class="drop-layer" aria-hidden="true">
        <span class="drop-layer__hint">{{ t('viewer.dropHint') }}</span>
    </div>
</template>

<style scoped>
.drop-layer {
    position: fixed;
    inset: var(--px-space-8);
    z-index: var(--px-z-dropdown);
    display: flex;
    align-items: center;
    justify-content: center;
    border: 2px dashed var(--px-color-brand);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-veil-flat);
    color: var(--px-color-text-on-accent);
    pointer-events: none;
}

.drop-layer__hint {
    padding: var(--px-space-8) var(--px-space-16);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-stage-deep);
    font-size: var(--px-font-size-14);
}
</style>
