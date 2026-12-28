<script setup lang="ts">
import PxIcon from '../../design-system/components/PxIcon.vue'

/**
 * 查看器详情面板外壳。
 *
 * 相册资产详情、外部文件详情与 Pixiv 作品详情共用同一套抽屉框架：
 * 标题 + 副标题 + 关闭键 + 首屏预览插槽 + 分区容器。
 * 各面板只提供自己的字段，不再各写一遍滚动容器与头部。
 */
const props = withDefaults(
    defineProps<{
        /** 面板标题 */
        title: string
        /** 副标题，通常是文件名或作品名 */
        subtitle?: string
        /** 关闭键的无障碍文案 */
        closeLabel: string
        /** 深色媒体语气：查看器抽屉里使用 */
        media?: boolean
    }>(),
    { subtitle: '', media: false },
)

const emit = defineEmits<{
    /** 关闭面板 */
    close: []
}>()
</script>

<template>
    <section v-px-scrollbar class="detail-panel" :class="{ 'detail-panel--media': props.media }">
        <!-- 页切换导航（例如详情与 Pixiv 作品的双页滑块）：放在头部之前。 -->
        <slot name="nav" />

        <div class="detail-panel__hero">
            <slot name="preview" />
            <div class="detail-panel__heading">
                <h2 class="detail-panel__title">{{ props.title }}</h2>
                <p v-if="props.subtitle" class="detail-panel__subtitle" :title="props.subtitle">
                    {{ props.subtitle }}
                </p>
            </div>
            <button
                type="button"
                class="detail-panel__close"
                :aria-label="props.closeLabel"
                :title="props.closeLabel"
                @click="emit('close')"
            >
                <PxIcon name="close" :size="16" />
            </button>
        </div>

        <slot name="actions" />
        <slot />
    </section>
</template>

<style scoped>
.detail-panel {
    --px-detail-ink-1: var(--px-color-text-1);
    --px-detail-ink-2: var(--px-color-text-3);
    --px-detail-ink-3: var(--px-color-text-3);

    display: flex;
    overflow-y: auto;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    /* 抽屉外壳已经提供玻璃底，面板只负责排版，不再叠第二层底色。 */
    background: transparent;
}

.detail-panel__hero {
    display: flex;
    align-items: center;
    gap: var(--px-space-12);
}

.detail-panel__heading {
    min-width: 0;
    flex: 1;
}

/* 深色媒体语气：抽屉叠在图片上，正文改用媒体色阶。 */
.detail-panel--media {
    --px-detail-ink-1: var(--px-color-media-ink-1);
    --px-detail-ink-2: var(--px-color-media-ink-2);
    --px-detail-ink-3: var(--px-color-media-ink-3);
}

.detail-panel__title {
    margin: 0;
    color: var(--px-detail-ink-1);
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
}

.detail-panel__subtitle {
    overflow: hidden;
    margin: 0;
    color: var(--px-detail-ink-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 关闭键与抽屉右缘对齐，视觉上属于头部的第一个动作。 */
.detail-panel__close {
    display: flex;
    width: 28px;
    height: 28px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-detail-ink-3);
    cursor: pointer;
}

.detail-panel__close:hover {
    color: var(--px-detail-ink-1);
}
</style>
