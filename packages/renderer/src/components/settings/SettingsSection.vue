<script setup lang="ts">
/** 组件属性：设置分区卡片。 */
const props = withDefaults(
    defineProps<{
        /** 卡片标题。 */
        title: string
        /** 卡片说明，一句话解释这一组设置。 */
        hint?: string
        /** 是否在宽屏两列栅格里跨满整行。 */
        wide?: boolean
    }>(),
    { hint: '', wide: false },
)
</script>

<template>
    <section class="settings-card px-panel" :class="{ 'settings-card--wide': props.wide }">
        <header class="settings-card__head">
            <h2 class="settings-card__title">{{ props.title }}</h2>
            <p v-if="props.hint" class="settings-card__hint">{{ props.hint }}</p>
            <div v-if="$slots.actions" class="settings-card__actions">
                <slot name="actions" />
            </div>
        </header>
        <div class="settings-card__body">
            <slot />
        </div>
    </section>
</template>

<style scoped>
/* 分区卡片的节奏全部走 tokens.css 的 --px-section-*：
 * 卡片内边距、标题组与正文、正文内各行、卡片之间都由同一组 Token 决定，
 * 这样相册设置与系统设置不会各自长出一套密度。 */
.settings-card {
    /* 头部与正文的间距只由正文的 margin-block-start 提供，避免 gap 叠加成双倍留白。 */
    gap: 0;
    padding: var(--px-section-padding);
    border-radius: var(--px-radius-16);
}

.settings-card__head {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

/* 标题比行标签大一级，用字号与字重表达分组层级，不靠分割线。 */
.settings-card__title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
    line-height: var(--px-line-height-tight);
}

.settings-card__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}

/* 标题右侧的批量动作：插件安装等分区级操作放这里。 */
.settings-card__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

/* 正文用 gap 统一行距：直接子项（设置行、说明块、操作行）节奏一致，
 * 嵌套分组自己再补一层 gap，避免行距翻倍。 */
.settings-card__body {
    display: flex;
    flex-direction: column;
    gap: var(--px-section-row-gap);
    margin-block-start: var(--px-section-body-gap);
    min-width: 0;
}

@media (min-width: 840px) {
    /* 跨列卡片在宽屏两列栅格里独占一行。 */
    .settings-card--wide {
        grid-column: 1 / -1;
    }
}
</style>
