<script setup lang="ts">
import { computed } from 'vue'

/** 组件属性：设置卡片内的一行「标签 + 控件 + 说明」。 */
const props = withDefaults(
    defineProps<{
        /** 设置项名称。 */
        label: string
        /** 设置项说明。 */
        hint?: string
        /** 前置条件不满足时的禁用原因；有值时该行整体按禁用样式呈现。 */
        disabledReason?: string
        /** 控件宽度策略：auto 按内容宽度，grow 占满剩余宽度。 */
        control?: 'auto' | 'grow'
    }>(),
    { hint: '', disabledReason: '', control: 'auto' },
)

/** 该行是否因前置条件被禁用。 */
const disabled = computed<boolean>(() => props.disabledReason !== '')

/** 说明文案：被禁用时优先展示原因，说明状态而不是留空。 */
const hintText = computed<string>(() => (disabled.value ? props.disabledReason : props.hint))
</script>

<template>
    <div class="row" :class="{ 'row--disabled': disabled }">
        <div class="row__text">
            <span class="row__label">{{ props.label }}</span>
            <p v-if="hintText" class="row__hint">{{ hintText }}</p>
        </div>
        <div class="row__control" :class="{ 'row__control--grow': props.control === 'grow' }">
            <slot />
        </div>
    </div>
</template>

<style scoped>
/*
 * 一行 = 「标题+说明」列 与 「控件」块两个同级 flex 子项，控件相对整块垂直居中。
 * 标题列 min-width:0 且可伸缩，控件按内容宽度靠右，宽控件不再把标题挤到换行。
 * 行与行之间的间距由分区正文统一提供，这里只管行内。
 */
.row {
    display: flex;
    min-width: 0;
    flex-wrap: nowrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-4) var(--px-space-12);
}

/* 标题与说明同属一列，纵向成组，控件对齐的是整列而非只对齐标题。 */
.row__text {
    display: flex;
    min-width: 0;
    flex: 1 1 160px;
    flex-direction: column;
    gap: var(--px-space-2);
}

.row__label {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}

/* 控件区始终单行排列，不再折到下一行；空间不足时由标题列让宽。 */
.row__control {
    display: flex;
    min-width: 0;
    flex: 0 0 auto;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--px-space-8);
}

.row__control--grow {
    flex: 1 1 240px;
    justify-content: flex-end;
}

.row__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}

.row--disabled .row__label {
    color: var(--px-color-text-3);
    font-weight: var(--px-font-weight-regular);
}
</style>
