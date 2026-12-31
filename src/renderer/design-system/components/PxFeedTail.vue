<script setup lang="ts">
import PxButton from './PxButton.vue'
import PxSpin from './PxSpin.vue'

/**
 * 列表列尾状态。
 *
 * 三种情况互斥：追加失败给重试、追加中给转圈、没有更多给结束提示；
 * 没有任何条目时不渲染，首屏空态由 PxFeedState 负责。
 */
const props = withDefaults(
    defineProps<{
        /** 是否已有条目 */
        hasItems?: boolean
        /** 追加失败正文 */
        error?: string | null
        /** 正在追加 */
        loadingMore?: boolean
        /** 还有更多 */
        hasMore?: boolean
        /** 重试文案 */
        retryText?: string
        /** 追加中文案 */
        loadingText?: string
        /** 到底文案 */
        endText?: string
    }>(),
    {
        hasItems: false,
        error: null,
        loadingMore: false,
        hasMore: true,
        retryText: '',
        loadingText: '',
        endText: '',
    },
)

const emit = defineEmits<{
    /** 请求追加下一页 */
    retry: []
}>()
</script>

<template>
    <div v-if="props.hasItems" class="feed-tail">
        <PxButton
            v-if="props.error"
            size="small"
            :loading="props.loadingMore"
            @click="emit('retry')"
        >
            {{ props.retryText }}
        </PxButton>
        <div v-else-if="props.loadingMore" class="feed-tail__text" role="status">
            <PxSpin size="small" />
            <span>{{ props.loadingText }}</span>
        </div>
        <div v-else-if="!props.hasMore" class="feed-tail__text feed-tail__text--end">
            {{ props.endText }}
        </div>
    </div>
</template>

<style scoped>
.feed-tail {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-16);
}

.feed-tail__text {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.feed-tail__text--end {
    color: var(--px-color-text-4);
}
</style>
