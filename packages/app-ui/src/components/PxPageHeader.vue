<script setup lang="ts">
import { useSlots } from 'vue'

/**
 * 页面标题区：标题、副标题、右侧动作与标题下方的补充行。
 *
 * 两种形态与既有布局类一一对应：`fixed` 用于不随内容滚动的页头（带页边距），
 * `inline` 用于滚动容器内部的页头（外边距由页面容器提供）。
 */
const props = withDefaults(
    defineProps<{
        /** 页面标题 */
        title: string
        /** 副标题；也可以改用 `#subtitle` 插槽做条件文案 */
        subtitle?: string
        /** 页头形态 */
        variant?: 'fixed' | 'inline'
        /** 标题层级：页面主标题用 1，嵌套页面用 2 */
        level?: 1 | 2
        /** 标题字号：`page` 为页面主标题，`compact` 与相册页头一致（22px） */
        size?: 'page' | 'compact'
        /** 窄屏是否允许页头换行：默认单行，带工具条的标签页需要换行 */
        wrap?: boolean
    }>(),
    { subtitle: '', variant: 'inline', level: 1, size: 'page', wrap: false },
)

const slots = useSlots()
</script>

<template>
    <header
        :class="[
            props.variant === 'fixed' ? 'px-page-header' : 'px-page-heading',
            props.size === 'compact' ? 'px-page-header--compact' : '',
            props.wrap ? 'px-page-header--wrap' : '',
        ]"
    >
        <div v-if="slots.leading" class="px-page-leading">
            <slot name="leading" />
        </div>
        <div class="px-page-titles">
            <component :is="props.level === 2 ? 'h2' : 'h1'" class="px-page-title">
                {{ props.title }}
            </component>
            <p v-if="props.subtitle || slots.subtitle" class="px-page-subtitle">
                <slot name="subtitle">{{ props.subtitle }}</slot>
            </p>
            <slot name="below" />
        </div>
        <div v-if="slots.actions" class="px-page-actions">
            <slot name="actions" />
        </div>
    </header>
</template>

<style scoped>
/* 紧凑字号：与相册页头一致，供图库等嵌套页面复用，避免调用方穿透组件内部类。 */
.px-page-header--compact .px-page-title {
    font-size: var(--px-font-size-22);
    letter-spacing: var(--px-tracking-tight);
    line-height: var(--px-line-height-tight);
}

/*
 * 紧凑变体的窄屏布局：标题与动作压成一行，副标题让出高度；
 * 需要带工具条的页面用 wrap 打开换行，避免工具栏被挤在标题旁边。
 */
@media (max-width: 599px) {
    .px-page-header--compact {
        flex-wrap: nowrap;
        align-items: center;
        gap: var(--px-space-8);
    }

    /* 紧凑变体默认单行；wrap 打开后允许换行，让带工具条的页头整行下移。 */
    .px-page-header--compact.px-page-header--wrap {
        flex-wrap: wrap;
    }

    .px-page-header--compact .px-page-titles {
        width: 0;
        flex: 1 1 0%;
        min-width: 0;
    }

    .px-page-header--compact .px-page-subtitle {
        display: none;
    }

    .px-page-header--compact .px-page-actions {
        width: auto;
        max-width: 62%;
        flex: 0 0 auto;
        flex-wrap: nowrap;
        overflow: hidden;
    }
}
</style>
