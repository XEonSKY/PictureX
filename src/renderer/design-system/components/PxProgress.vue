<script setup lang="ts">
import Progress from 'antdv-next/dist/progress/index'

/** Progress props. */
const props = withDefaults(
    defineProps<{
        /** Completion percentage. */
        percent: number
        /** Visual status. */
        status?: 'normal' | 'active' | 'success' | 'exception'
        /** Show percentage text. */
        showInfo?: boolean
    }>(),
    { status: 'normal', showInfo: true },
)
</script>

<template>
    <Progress :percent="props.percent" :status="props.status" :show-info="props.showInfo" />
</template>
