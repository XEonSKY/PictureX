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
        <div class="row__head">
            <span class="row__label">{{ props.label }}</span>
            <div class="row__control" :class="{ 'row__control--grow': props.control === 'grow' }">
                <slot />
            </div>
        </div>
        <p v-if="hintText" class="row__hint">{{ hintText }}</p>
    </div>
</template>

<style scoped>
/* 行内只负责「标签组 ↔ 说明」的 4px 间距；行与行之间由分区正文的
 * --px-section-row-gap 统一提供，避免两处叠加导致密度不一致。 */
.row {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.row__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-4) var(--px-space-12);
}

.row__label {
    min-width: 0;
    flex: 1 1 120px;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}

.row__control {
    display: flex;
    flex: 0 0 auto;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    min-width: 0;
}

.row__control--grow {
    flex: 1 1 200px;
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
