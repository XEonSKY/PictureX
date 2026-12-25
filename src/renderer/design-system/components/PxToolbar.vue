<script setup lang="ts">
/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 主轴对齐：start 靠左、end 靠右、between 两端对齐 */
        align?: 'start' | 'end' | 'between'
        /** 窄容器下是否允许换行 */
        wrap?: boolean
        /** 紧凑高度，用于卡片内的小工具条 */
        size?: 'sm' | 'md'
    }>(),
    { align: 'end', wrap: true, size: 'md' },
)
</script>

<template>
    <div
        class="px-toolbar"
        :class="[
            `px-toolbar--${props.align}`,
            `px-toolbar--${props.size}`,
            { 'px-toolbar--nowrap': !props.wrap },
        ]"
    >
        <div class="px-toolbar__left">
            <slot name="left" />
        </div>
        <div class="px-toolbar__right">
            <slot name="right" />
            <slot />
        </div>
    </div>
</template>

<style scoped>
/* 工具栏只负责排布：高度、间距与对齐统一，控件样式由内容自己决定。 */
.px-toolbar {
    display: flex;
    box-sizing: border-box;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
    min-height: var(--px-control-h-md);
    padding: 0;
}

.px-toolbar--sm {
    min-height: var(--px-control-h-sm);
}

.px-toolbar--nowrap {
    flex-wrap: nowrap;
}

.px-toolbar:not(.px-toolbar--nowrap) {
    flex-wrap: wrap;
}

.px-toolbar--start .px-toolbar__right {
    margin-inline-start: auto;
}

.px-toolbar--end {
    justify-content: flex-end;
}

.px-toolbar--end .px-toolbar__left:empty {
    display: none;
}

.px-toolbar__left,
.px-toolbar__right {
    display: flex;
    min-width: 0;
    /* 外层的 wrap 只决定左右两组是否分行；组内按钮始终同一行，避免控件被拆散。 */
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--px-space-8);
}

.px-toolbar--between .px-toolbar__right {
    justify-content: flex-end;
}
</style>
