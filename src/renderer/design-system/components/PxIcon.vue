<script setup lang="ts">
import { computed } from 'vue'
import type { PxIconSize } from '../icon-size'
import { pxIcons, type PxIconName } from '../icons'

/** Icon props. */
const props = withDefaults(
    defineProps<{
        /** Icon name from the curated set. */
        name: PxIconName
        /** 图标尺寸，只接受 12 / 14 / 16 / 20 / 24 五档。 */
        size?: PxIconSize
    }>(),
    { size: 16 },
)

const component = computed(() => pxIcons[props.name])

/** 数值到 Token 的映射：尺寸定义只留在 tokens.css 一处。 */
const sizeVars = {
    12: 'var(--px-icon-xs)',
    14: 'var(--px-icon-sm)',
    16: 'var(--px-icon-md)',
    20: 'var(--px-icon-lg)',
    24: 'var(--px-icon-xl)',
} as const

/** 图标字号：走 Token，不再把像素值写进元素样式。 */
const sizeStyle = computed(() => ({ fontSize: sizeVars[props.size] }))
</script>

<template>
    <component :is="component" :style="sizeStyle" aria-hidden="true" />
</template>
