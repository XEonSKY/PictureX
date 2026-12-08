<script setup lang="ts">
import { Spin } from 'antdv-next'

/** Spin props. */
const props = withDefaults(
    defineProps<{
        /** Loading state. */
        spinning?: boolean
        /** Indicator size. */
        size?: 'small' | 'default' | 'large'
    }>(),
    { spinning: true, size: 'default' },
)
</script>

<template>
    <Spin :spinning="props.spinning" :size="props.size">
        <slot />
    </Spin>
</template>
