<script setup lang="ts">
import Skeleton from 'antdv-next/dist/skeleton/index'

/** Skeleton props. */
const props = withDefaults(
    defineProps<{
        /** Loading state. */
        loading?: boolean
        /** Row count. */
        rows?: number
        /** Show avatar. */
        avatar?: boolean
        /** Animated shimmer. */
        active?: boolean
    }>(),
    { loading: true, rows: 3, avatar: false, active: true },
)
</script>

<template>
    <Skeleton
        :loading="props.loading"
        :rows="props.rows"
        :avatar="props.avatar"
        :active="props.active"
    >
        <slot />
    </Skeleton>
</template>
