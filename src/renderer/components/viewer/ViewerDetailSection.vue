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
.detail-section {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.detail-section__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.detail-section--media .detail-section__title {
    color: var(--px-color-media-ink-3);
}

.detail-section__title {
    margin: 0;
    color: var(--px-detail-ink-3, var(--px-color-text-3));
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    letter-spacing: var(--px-tracking-wide);
}
</style>
