<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { trapFocusWithin } from '../../util/viewer/focus-trap'

/**
 * 统一查看器外壳：Teleport、模态根节点、焦点陷阱与关闭语义只有这一份实现。
 *
 * 三个查看器把各自的根节点 class 与背景层传进来，外观仍由父组件的 scoped 样式决定；
 * 本组件只负责行为与可访问性属性，不写任何视图样式。
 */

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 是否显示根节点；为 false 时整棵子树不渲染，用于带进出场的查看器 */
        open?: boolean
        /** 读屏标签，通常取当前文件名 */
        label: string
        /** 根节点类名，保留各查看器原有的根 class 与状态修饰类 */
        rootClass?: string | readonly unknown[] | Record<string, boolean>
        /** 按 Esc 时是否由外壳发出 close；图层化的查看器在面板打开时传 false */
        closeOnEsc?: boolean
        /** 点击根节点空白时是否发出 close；为 false 时改发 backdrop-click 交给宿主分层处理 */
        closeOnBackdrop?: boolean
        /** 是否启用 Tab 焦点陷阱 */
        trapFocus?: boolean
        /** 打开后是否把焦点交给根节点，并在关闭时还给打开前的元素 */
        autoFocus?: boolean
        /** 进出场过渡名；不传则不做过渡 */
        transition?: string
    }>(),
    {
        open: true,
        rootClass: undefined,
        closeOnEsc: true,
        closeOnBackdrop: true,
        trapFocus: true,
        autoFocus: true,
        transition: undefined,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 请求关闭查看器 */
    close: []
    /** 点击空白背景，且宿主选择了自行分层处理 */
    'backdrop-click': []
    /** 根节点右键菜单 */
    contextmenu: [event: MouseEvent]
}>()

/** 模态根节点。 */
const rootEl = ref<HTMLElement | null>(null)
/** 打开前的焦点位置，关闭时归还。 */
let previousFocus: HTMLElement | null = null

/**
 * 把焦点交给查看器自身，键盘与读屏都从根节点开始。
 *
 * @returns 无
 */
async function focusRoot(): Promise<void> {
    await nextTick()
    rootEl.value?.focus()
}

/**
 * 归还打开前的焦点；节点已被移除时不再处理。
 *
 * @returns 无
 */
function restoreFocus(): void {
    if (previousFocus?.isConnected) {
        previousFocus.focus()
    }
    previousFocus = null
}

/**
 * 根节点键盘：Tab 在内部循环，Esc 交给外壳关闭。
 *
 * 只有外壳真正消费的按键才阻止冒泡，图层化的 Esc 与编辑态按键才能继续到宿主的窗口监听。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Tab' && props.trapFocus) {
        if (trapFocusWithin(rootEl.value, event)) {
            event.stopPropagation()
        }
        return
    }
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) {
        return
    }
    if (!props.closeOnEsc) {
        return
    }
    event.preventDefault()
    event.stopPropagation()
    emit('close')
}

/**
 * 点击根节点自身（空白背景）：按宿主配置关闭或交给宿主分层处理。
 *
 * @returns 无
 */
function onBackdropClick(): void {
    if (props.closeOnBackdrop) {
        emit('close')
        return
    }
    emit('backdrop-click')
}

/**
 * 把右键菜单转给宿主，避免查看器各写一份根节点监听。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onContextMenu(event: MouseEvent): void {
    emit('contextmenu', event)
}

watch(
    () => props.open,
    (open) => {
        if (open) {
            if (props.autoFocus) {
                previousFocus =
                    document.activeElement instanceof HTMLElement ? document.activeElement : null
                void focusRoot()
            }
            return
        }
        if (props.autoFocus) {
            restoreFocus()
        }
    },
    { immediate: true },
)

onBeforeUnmount(() => {
    if (props.autoFocus) {
        restoreFocus()
    }
})
</script>

<template>
    <Teleport to="body">
        <Transition :name="props.transition" :css="props.transition !== undefined">
            <div
                v-if="props.open"
                ref="rootEl"
                class="px-viewer-shell"
                :class="props.rootClass"
                role="dialog"
                aria-modal="true"
                tabindex="-1"
                :aria-label="props.label"
                @keydown="onKeydown"
                @click.self="onBackdropClick"
                @contextmenu="onContextMenu"
            >
                <!-- 背景层由宿主的 scoped 样式决定观感；不传时用一层纯色兜底。 -->
                <slot name="backdrop">
                    <div class="px-viewer-shell__backdrop" aria-hidden="true" />
                </slot>
                <slot :request-close="() => emit('close')" />
            </div>
        </Transition>
    </Teleport>
</template>

<style scoped>
/*
 * 兜底背景：只在宿主没有提供背景层时出现，居中一层深色渐变，
 * 与三个查看器自己的背景层保持同一个视觉基调。
 */
.px-viewer-shell__backdrop {
    position: absolute;
    z-index: 0;
    inset: 0;
    background:
        radial-gradient(circle at 50% 38%, var(--px-color-media-veil-strong), transparent 72%),
        var(--px-color-media-stage-deep);
    pointer-events: none;
}
</style>
