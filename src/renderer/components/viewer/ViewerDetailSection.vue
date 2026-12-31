<script setup lang="ts">
/**
 * 详情面板分区。
 *
 * 标题 + 右侧动作 + 字段列表；面板外壳负责滚动与头部，
 * 分区只负责“一组字段”的排版，字段内容由调用方提供。
 */
const props = withDefaults(
    defineProps<{
        /** 分区标题 */
        title: string
        /** 深色媒体语气：查看器抽屉里使用 */
        media?: boolean
    }>(),
    { media: false },
)
</script>

<template>
    <section class="detail-section" :class="{ 'detail-section--media': props.media }">
        <div class="detail-section__head">
            <h3 class="detail-section__title">{{ props.title }}</h3>
            <slot name="actions" />
        </div>
        <slot />
    </section>
</template>

<style scoped>
/* 每个分区是一张独立的玻璃卡片：标题与字段成组，滚动时边界清晰。 */
.detail-section {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: 12px 14px;
    border: 1px solid var(--px-detail-card-border, var(--px-color-border-subtle));
    border-radius: var(--px-radius-16);
    background: var(--px-detail-card-bg, transparent);
}

.detail-section--media {
    --px-detail-card-border: var(--px-color-media-line);
    --px-detail-card-bg: var(--px-color-media-fill);
}

.detail-section__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
    min-height: 20px;
}

.detail-section__title {
    margin: 0;
    color: var(--px-detail-ink-3, var(--px-color-text-3));
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: 600;
    letter-spacing: var(--px-tracking-wide);
}

.detail-section--media .detail-section__title {
    color: var(--px-color-media-ink-2);
}
</style>
