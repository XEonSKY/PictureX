<script setup lang="ts">
import Result from 'antdv-next/dist/result/index'

/** Result props. */
const props = withDefaults(
    defineProps<{
        /** Result status. */
        status?: 'success' | 'error' | 'info' | 'warning' | '404' | '403' | '500'
        /** Primary title. */
        title?: string
        /** Secondary text. */
        subTitle?: string
    }>(),
    { status: 'info', title: '', subTitle: '' },
)
</script>

<template>
    <Result :status="props.status" :title="props.title" :sub-title="props.subTitle">
        <template #extra>
            <slot />
        </template>
    </Result>
</template>
