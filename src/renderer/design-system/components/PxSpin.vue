<script setup lang="ts">
import { computed } from 'vue'
import Spin from 'antdv-next/dist/spin/index'

/** Spin props. */
const props = withDefaults(
    defineProps<{
        /** Loading state. */
        spinning?: boolean
        /** Indicator size. */
        size?: 'small' | 'medium' | 'large'
    }>(),
    { spinning: true, size: 'medium' },
)

/** 上游组件把中档叫 medium，default 已废弃；这里统一映射一次。 */
const spinSize = computed<'small' | 'medium' | 'large'>(() => props.size)
</script>

<template>
    <Spin :spinning="props.spinning" :size="spinSize">
        <slot />
    </Spin>
</template>
