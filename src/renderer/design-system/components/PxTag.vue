<script setup lang="ts">
import Tag from 'antdv-next/dist/tag/index'

/** Tag props. */
const props = withDefaults(
    defineProps<{
        /** Preset color name. */
        color?: string
        /** Show close button. */
        closable?: boolean
    }>(),
    { color: undefined, closable: false },
)

const emit = defineEmits<{
    close: []
}>()
</script>

<template>
    <Tag :color="props.color" :closable="props.closable" @close="emit('close')">
        <slot />
    </Tag>
</template>
