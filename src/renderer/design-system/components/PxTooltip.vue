<script setup lang="ts">
import { computed } from 'vue'
import Tooltip from 'antdv-next/dist/tooltip/index'
import type { TooltipPlacement } from 'antdv-next'

/** Tooltip props. */
const props = withDefaults(
    defineProps<{
        /** Tooltip text. */
        title: string
        /** Popup placement. */
        placement?: TooltipPlacement
    }>(),
    { placement: 'top' },
)

/**
 * 气泡样式。
 *
 * 短文案保持单行，只有长提示才按 280px 折行，避免动作名被拆成两行。
 * antdv 的气泡容器默认带 `min-height: controlHeight`（本项目为 40px），
 * 单行 12px 文本会被撑高出一整行空白，这里显式归零并收紧内边距。
 * 同时去掉组件自带的 drop-shadow：气泡是浅色浮层，靠底色对比与描边分层。
 */
const popupStyles = computed(() => ({
    root: { filter: 'none' },
    container: {
        maxWidth: props.title.length > 18 ? '280px' : 'none',
        whiteSpace: props.title.length > 18 ? 'normal' : 'nowrap',
        minHeight: '0',
        padding: 'var(--px-space-4) var(--px-space-8)',
        borderRadius: 'var(--px-radius-8)',
        fontSize: 'var(--px-font-size-12)',
        lineHeight: '16px',
    },
}))
</script>

<template>
    <Tooltip
        :title="props.title"
        :placement="props.placement"
        :mouse-enter-delay="0.35"
        :mouse-leave-delay="0.05"
        :styles="popupStyles"
    >
        <slot />
    </Tooltip>
</template>
