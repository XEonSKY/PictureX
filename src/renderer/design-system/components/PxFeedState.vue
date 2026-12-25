<script setup lang="ts">
import PxEmpty from './PxEmpty.vue'
import PxStatePanel from './PxStatePanel.vue'

/**
 * 列表首屏四态。
 *
 * 加载中给骨架、失败给重试、为空给出口，拿到数据后把内容交给默认插槽：
 * 六个列表面板此前各写一遍同样的三段，改用这一个组件。
 */
const props = withDefaults(
    defineProps<{
        /** 首屏加载中 */
        loading?: boolean
        /** 首屏错误正文；有内容时由列尾负责提示，这里只处理首屏 */
        error?: string | null
        /** 是否为空（已加载完但没有条目） */
        empty?: boolean
        /** 加载中文案 */
        loadingText?: string
        /** 错误标题 */
        errorTitle?: string
        /** 重试按钮文案 */
        retryText?: string
        /** 空态图标 */
        icon?: 'picture' | 'search' | 'tag' | 'trash' | 'folder' | 'star' | 'models' | 'tasks'
        /** 空态主文案 */
        emptyDescription?: string
        /** 空态副文案 */
        emptyHint?: string
    }>(),
    {
        loading: false,
        error: null,
        empty: false,
        loadingText: '',
        errorTitle: '',
        retryText: '',
        icon: 'picture',
        emptyDescription: '',
        emptyHint: '',
    },
)

const emit = defineEmits<{
    /** 请求重试首屏 */
    retry: []
}>()
</script>

<template>
    <PxStatePanel v-if="props.loading" tone="grid" :title="props.loadingText" />
    <PxStatePanel
        v-else-if="props.error"
        tone="error"
        :title="props.errorTitle"
        :message="props.error"
        :retry-text="props.retryText"
        @retry="emit('retry')"
    />
    <div v-else-if="props.empty" class="feed-state__empty">
        <PxEmpty :icon="props.icon" :description="props.emptyDescription" :hint="props.emptyHint">
            <slot name="empty-actions" />
        </PxEmpty>
    </div>
    <slot v-else />
</template>

<style scoped>
.feed-state__empty {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-24);
}
</style>
