<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxWindowGlyph from '../design-system/components/PxWindowGlyph.vue'
import logoUrl from '../assets/logo.svg'
import { t } from '../util/i18n'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 当前页面名；空串时只显示品牌 */
        context?: string
    }>(),
    { context: '' },
)

const api = window.picturex
const isMac = computed(() => api.platform === 'darwin')

const maximized = ref(false)
/** 窗口是否拥有焦点；失焦时标题栏按 Windows 习惯变暗。 */
const focused = ref(true)
let unsubscribeState: (() => void) | undefined
/** 卸载标记：await 期间组件可能已被卸载，异步续体里需据此中止订阅（UI-23）。 */
let disposed = false

/** 窗口三键字形；最大化时中间键换成还原。 */
const glyphs = computed(() => ({
    minimize: 'minimize' as const,
    maximize: (maximized.value ? 'restore' : 'maximize') as 'restore' | 'maximize',
    close: 'close' as const,
}))

onMounted(async () => {
    const state = await api.window.getState()
    if (disposed) {
        return
    }
    maximized.value = state?.maximized ?? (await api.window.isMaximized())
    if (disposed) {
        return
    }
    focused.value = state?.focused ?? true
    // 只需一个状态来源：onStateChange 已同时更新 maximized 与 focused（UI-23）。
    unsubscribeState = api.window.onStateChange((next) => {
        maximized.value = next.maximized
        focused.value = next.focused
    })
})

onBeforeUnmount(() => {
    disposed = true
    unsubscribeState?.()
})

function minimize(): void {
    void api.window.minimize()
}

/**
 * 切换最大化。
 *
 * 状态以主进程返回值为准：本地先翻转会在最大化失败时短暂显示错误的字形。
 *
 * @returns 无
 */
function toggleMaximize(): void {
    void api.window
        .toggleMaximize()
        .then((value) => {
            maximized.value = value
        })
        .catch(() => {
            // 调用失败时保持原状态，等下一次状态广播纠正。
        })
}

function close(): void {
    void api.window.close()
}

/**
 * 双击标题栏切换最大化，按钮区域不参与。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onTitlebarDoubleClick(event: MouseEvent): void {
    const target = event.target
    if (target instanceof HTMLElement && target.closest('.window-button')) {
        return
    }
    toggleMaximize()
}
</script>

<template>
    <header
        class="titlebar"
        :class="{ 'titlebar--mac': isMac, 'titlebar--inactive': !focused }"
        @dblclick="onTitlebarDoubleClick"
    >
        <img class="titlebar__logo" :src="logoUrl" alt="" draggable="false" />
        <span class="titlebar__brand">PictureX</span>
        <template v-if="props.context">
            <span class="titlebar__divider" aria-hidden="true">/</span>
            <span class="titlebar__context">{{ props.context }}</span>
        </template>
        <span class="titlebar__drag" />
        <slot name="actions" />
        <div v-if="!isMac" class="titlebar__controls">
            <PxIconButton
                class="window-button"
                type="text"
                :label="t('window.minimize')"
                placement="bottom"
                @click="minimize"
            >
                <PxWindowGlyph :kind="glyphs.minimize" />
            </PxIconButton>
            <PxIconButton
                class="window-button"
                type="text"
                :label="maximized ? t('window.restore') : t('window.maximize')"
                placement="bottom"
                @click="toggleMaximize"
            >
                <PxWindowGlyph :kind="glyphs.maximize" />
            </PxIconButton>
            <PxIconButton
                class="window-button window-button--close"
                type="text"
                :label="t('window.close')"
                placement="bottom"
                @click="close"
            >
                <PxWindowGlyph :kind="glyphs.close" />
            </PxIconButton>
        </div>
    </header>
</template>

<style scoped>
.titlebar {
    display: flex;
    flex: 0 0 var(--px-titlebar-height);
    align-items: center;
    gap: var(--px-space-8);
    padding-inline: var(--px-space-16) var(--px-space-8);
    background: var(--px-color-bg-2);
    user-select: none;
    -webkit-app-region: drag;
}

.titlebar--mac {
    padding-inline-start: 80px;
}

.titlebar__logo {
    width: 22px;
    height: 22px;
    flex-shrink: 0;
    -webkit-user-drag: none;
}

.titlebar__divider {
    color: var(--px-color-text-3);
}

.titlebar__context {
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.titlebar__brand {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
    transition: color var(--px-motion-fast) var(--px-ease-standard);
}

/* 失焦时按 Windows 习惯整体降一档对比度，提示这不是活动窗口。 */
.titlebar--inactive .titlebar__brand {
    color: var(--px-color-text-3);
}

.titlebar--inactive .titlebar__logo {
    opacity: 0.6;
}

.titlebar__drag {
    flex: 1;
    align-self: stretch;
}

.titlebar__controls {
    display: flex;
    align-self: stretch;
    align-items: center;
    gap: var(--px-space-2);
    -webkit-app-region: no-drag;
}

.window-button {
    display: flex;
    width: var(--px-control-h-sm);
    height: var(--px-control-h-sm);
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.window-button:hover {
    /* AntdvNext hover rules are more specific; keep the native titlebar look. */
    border: 0;
    background: color-mix(in srgb, var(--px-color-text-1) 8%, transparent);
    color: var(--px-color-text-1);
}

.window-button:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.window-button--close:hover {
    border: 0;
    background: var(--px-color-danger);
    color: var(--px-color-text-on-accent);
}

@media (max-width: 599px) {
    .titlebar__brand {
        display: none;
    }
}
</style>
