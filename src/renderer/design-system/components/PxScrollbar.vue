<script setup lang="ts">
import { ref } from 'vue'
import { vPxScrollbar } from '../scrollbar'

/** Inner scroll host, exposed for reading scroll offsets. */
const host = ref<HTMLElement | null>(null)

defineExpose({ host })
</script>

<template>
    <div class="px-scrollbar">
        <div ref="host" v-px-scrollbar class="px-scrollbar__host">
            <slot />
        </div>
    </div>
</template>

<style scoped>
.px-scrollbar {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
}

.px-scrollbar__host {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: auto;
}
</style>
