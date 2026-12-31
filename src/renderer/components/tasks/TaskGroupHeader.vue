<script setup lang="ts">
import PxIcon from '../../design-system/components/PxIcon.vue'
import type { TaskGroupKey } from './task-format'

/** 分组标题栏属性。 */
const props = defineProps<{
    /** 分组标题（已本地化）。 */
    title: string
    /** 分组内任务数。 */
    count: number
    /** 分组键，决定指示点颜色。 */
    group: TaskGroupKey
    /** 是否已折叠。 */
    collapsed: boolean
    /** 展开 / 折叠按钮的无障碍名称。 */
    toggleLabel: string
}>()

const emit = defineEmits<{
    /** 请求切换折叠状态。 */
    toggle: []
}>()
</script>

<template>
    <div class="group-head" :class="`group-head--${props.group}`">
        <button
            type="button"
            class="group-head__button"
            :aria-expanded="!props.collapsed"
            :aria-label="props.toggleLabel"
            @click="emit('toggle')"
        >
            <PxIcon
                class="group-head__chevron"
                :class="{ 'group-head__chevron--collapsed': props.collapsed }"
                name="next"
                :size="12"
            />
            <span class="group-head__dot" aria-hidden="true" />
            <span class="group-head__title">{{ props.title }}</span>
            <span class="group-head__count">{{ props.count }}</span>
        </button>
        <div class="group-head__actions">
            <slot />
        </div>
    </div>
</template>

<style scoped>
.group-head {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    min-height: var(--px-control-h-sm);
    padding-inline: var(--px-space-4);
}

.group-head__button {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-8);
    border: 0;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-text-2);
    cursor: pointer;
    font: inherit;
}

.group-head__button:hover {
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
}

.group-head__button:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.group-head__chevron {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
    transition: transform var(--px-motion-fast) var(--px-ease-standard);
}

.group-head__chevron--collapsed {
    transform: rotate(0deg);
}

.group-head__chevron:not(.group-head__chevron--collapsed) {
    transform: rotate(90deg);
}

.group-head__dot {
    width: 8px;
    height: 8px;
    flex: 0 0 auto;
    border-radius: 50%;
    background: var(--px-color-text-4);
}

.group-head--active .group-head__dot {
    background: var(--px-color-brand);
}

.group-head--completed .group-head__dot {
    background: var(--px-color-success);
}

.group-head--failed .group-head__dot {
    background: var(--px-color-danger);
}

.group-head__title {
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
    letter-spacing: var(--px-tracking-tight);
}

.group-head__count {
    min-width: 20px;
    padding: 0 var(--px-space-4);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 18px;
    text-align: center;
}

.group-head__actions {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    margin-inline-start: auto;
}
</style>
