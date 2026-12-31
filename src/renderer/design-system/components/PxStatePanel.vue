<script setup lang="ts">
import PxButton from './PxButton.vue'
import PxEmpty from './PxEmpty.vue'
import PxResult from './PxResult.vue'
import PxSkeleton from './PxSkeleton.vue'
import PxSpin from './PxSpin.vue'

/** 状态面板属性。 */
const props = withDefaults(
    defineProps<{
        /** 面板标题 */
        title: string
        /**
         * 视觉状态。
         *
         * `grid` 是首屏加载态：居中一个节制的加载指示，不再铺一整屏呼吸方块，
         * 避免用户把占位块当成「已经加载出来的空卡片」。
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
        <div v-if="props.tone === 'grid'" class="state-panel__loading">
            <PxSpin size="medium" />
            <span v-if="props.title" class="state-panel__loading-text">{{ props.title }}</span>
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

/* 首屏加载：一个居中的轻量指示，版面交给内容到位后再展开。 */
.state-panel--grid {
    justify-content: center;
    padding: var(--px-page-gutter);
}

.state-panel__loading {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.state-panel__loading-text {
    line-height: var(--px-line-height-normal);
}
</style>
