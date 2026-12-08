<script setup lang="ts">
import PxButton from './PxButton.vue'
import PxEmpty from './PxEmpty.vue'
import PxResult from './PxResult.vue'
import PxSkeleton from './PxSkeleton.vue'

/** 状态面板属性。 */
const props = withDefaults(
    defineProps<{
        /** 面板标题 */
        title: string
        /**
         * 视觉状态。
         *
         * `grid` 用网格占位替代文本骨架：相册/图库首屏加载时布局不再从「几行灰线」跳成瀑布流。
         */
        tone: 'loading' | 'error' | 'empty' | 'grid'
        /** 可选的补充说明 */
        message?: string
        /** Label of the retry button; localized by the host app. */
        retryText?: string
    }>(),
    { message: '', retryText: '' },
)

const emit = defineEmits<{
    retry: []
}>()
</script>

<template>
    <section
        class="state-panel"
        :class="{ 'state-panel--grid': props.tone === 'grid' }"
        role="status"
    >
        <div v-if="props.tone === 'grid'" class="state-panel__grid" aria-hidden="true">
            <span v-for="index in 18" :key="index" class="state-panel__tile" />
        </div>
        <PxSkeleton v-else-if="props.tone === 'loading'" :rows="4" class="state-panel__skeleton" />
        <PxResult
            v-else-if="props.tone === 'error'"
            status="error"
            :title="props.title"
            :sub-title="props.message"
        >
            <PxButton v-if="props.retryText" type="primary" @click="emit('retry')">
                {{ props.retryText }}
            </PxButton>
        </PxResult>
        <PxEmpty v-else :description="props.message || props.title" />
    </section>
</template>

<style scoped>
.state-panel {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-8);
    padding: var(--px-space-24);
    text-align: center;
}

.state-panel__skeleton {
    width: min(480px, 100%);
}

/* 网格占位：与瀑布流同一套列宽节奏，加载完成后只换内容不换版心。 */
.state-panel--grid {
    justify-content: flex-start;
    padding: var(--px-page-gutter);
    text-align: start;
}

.state-panel__grid {
    display: grid;
    width: 100%;
    grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
    gap: var(--px-space-12);
}

.state-panel__tile {
    min-height: 180px;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    animation: px-grid-pulse 1.4s var(--px-ease-standard) infinite;
}

.state-panel__tile:nth-child(3n) {
    min-height: 220px;
}

.state-panel__tile:nth-child(4n) {
    min-height: 150px;
}

@keyframes px-grid-pulse {
    0%,
    100% {
        opacity: 0.65;
    }
    50% {
        opacity: 1;
    }
}

@media (prefers-reduced-motion: reduce) {
    .state-panel__tile {
        animation: none;
    }
}
</style>
