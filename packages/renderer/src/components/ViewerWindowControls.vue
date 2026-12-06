<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { PxIconButton, PxWindowGlyph } from '@picturex/ui'
import { t } from '../lib/i18n'

/**
 * 查看器内的 Windows 窗口三键。
 *
 * 工具栏与详情面板共用同一份实现，避免两处样式各写一套导致大小、圆角与
 * 悬停色漂移；按钮位于 no-drag 区域，可正常点击。
 */
const api = window.picturex

/** 当前窗口是否最大化，决定中间按钮的图标与提示。 */
const maximized = ref(false)

/** 最大化状态订阅句柄。 */
let unsubscribe: (() => void) | null = null

onMounted(async () => {
    try {
        maximized.value = await api.window.isMaximized()
        unsubscribe = api.window.onMaximizedChange((value) => {
            maximized.value = value
        })
    } catch {
        // 窗口状态不可用时按未最大化渲染，不影响查看器本身。
    }
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
})

/**
 * 最小化主窗口。
 *
 * @returns 无
 */
function minimizeWindow(): void {
    void api.window.minimize()
}

/**
 * 切换主窗口最大化状态。
 *
 * @returns 无
 */
async function toggleMaximizeWindow(): Promise<void> {
    try {
        maximized.value = await api.window.toggleMaximize()
    } catch {
        // 窗口正在销毁时忽略。
    }
}

/**
 * 关闭主窗口。
 *
 * @returns 无
 */
function closeWindow(): void {
    void api.window.close()
}
</script>

<template>
    <span class="window-controls">
        <PxIconButton
            class="window-controls__button"
            type="text"
            :label="t('window.minimize')"
            placement="bottom"
            @click="minimizeWindow"
        >
            <PxWindowGlyph kind="minimize" />
        </PxIconButton>
        <PxIconButton
            class="window-controls__button"
            type="text"
            :label="maximized ? t('window.restore') : t('window.maximize')"
            placement="bottom"
            @click="toggleMaximizeWindow"
        >
            <PxWindowGlyph :kind="maximized ? 'restore' : 'maximize'" />
        </PxIconButton>
        <PxIconButton
            class="window-controls__button window-controls__button--close"
            type="text"
            :label="t('window.close')"
            placement="bottom"
            @click="closeWindow"
        >
            <PxWindowGlyph kind="close" />
        </PxIconButton>
    </span>
</template>

<style scoped>
.window-controls {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-2);
    /* 继承所在层的文字色：深色玻璃上是白的，浅色详情面板上自动变深。 */
    color: inherit;
    -webkit-app-region: no-drag;
}

/* 图标颜色必须压在 AntdvNext 的按钮文字色之上，否则深色玻璃上是黑的。 */
.window-controls :deep(.ant-btn) {
    color: inherit !important;
    background: transparent !important;
}

.window-controls__button {
    display: inline-flex;
    width: var(--px-space-24);
    height: var(--px-space-24);
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: inherit;
    cursor: pointer;
}

.window-controls__button:hover {
    border: 1px solid transparent !important;
    background: color-mix(in srgb, currentColor 12%, transparent) !important;
    color: inherit !important;
}

.window-controls__button--close:hover {
    background: var(--px-color-danger) !important;
    color: var(--px-color-text-on-accent) !important;
}

.window-controls__button:focus-visible {
    outline: 2px solid var(--px-color-brand) !important;
    outline-offset: 2px;
}
</style>
