<script setup lang="ts">
import { ref } from 'vue'
import type { GlobalTag } from '../contracts'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import { t } from '../util/i18n'

/** 组件属性。 */
const props = defineProps<{
    /** 标签数据 */
    tag: GlobalTag
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 点击标签本体，请求按该标签筛选图库 */
    filter: []
    /** 请求编辑颜色 */
    color: []
    /** 请求重命名 */
    rename: []
    /** 请求合并 */
    merge: []
    /** 请求删除 */
    remove: []
}>()

/**
 * 编辑动作是否展开。
 *
 * 动作按钮（含图标与提示）是整页最重的一块 DOM：512 枚标签各自常驻四个按钮，
 * 打开标签页就要多挂几千个组件。改成悬停或聚焦时才挂载，切页与点击不再卡顿。
 */
const active = ref(false)

/**
 * 记录悬停或聚焦状态。
 *
 * @param value 是否展开动作
 * @returns 无
 */
function setActive(value: boolean): void {
    active.value = value
}

/**
 * 焦点离开本标签时收起动作。
 *
 * @param event 焦点事件
 * @returns 无
 */
function onFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget
    if (next instanceof Node && (event.currentTarget as Node).contains(next)) {
        return
    }
    active.value = false
}
</script>

<template>
    <div
        class="tag-chip"
        :class="{ 'tag-chip--active': active }"
        @mouseenter="setActive(true)"
        @mouseleave="setActive(false)"
        @focusin="setActive(true)"
        @focusout="onFocusOut"
    >
        <button
            class="tag-chip__main"
            type="button"
            :title="t('tags.filterHint')"
            @click="emit('filter')"
        >
            <span
                v-if="props.tag.color"
                class="tag-chip__dot"
                :style="{ backgroundColor: props.tag.color }"
            />
            <span class="tag-chip__name">{{ props.tag.displayName }}</span>
            <span class="tag-chip__count">{{ props.tag.assetCount }}</span>
        </button>
        <span v-if="active" class="tag-chip__actions">
            <PxIconButton size="small" type="text" :label="t('tags.color')" @click="emit('color')">
                <span
                    class="tag-chip__swatch"
                    :class="{ 'tag-chip__swatch--empty': !props.tag.color }"
                    :style="props.tag.color ? { backgroundColor: props.tag.color } : undefined"
                />
            </PxIconButton>
            <PxIconButton
                size="small"
                type="text"
                :label="t('tags.rename')"
                @click="emit('rename')"
            >
                <PxIcon name="edit" :size="12" />
            </PxIconButton>
            <PxIconButton size="small" type="text" :label="t('tags.merge')" @click="emit('merge')">
                <PxIcon name="tag" :size="12" />
            </PxIconButton>
            <PxIconButton
                size="small"
                type="text"
                danger
                :label="t('tags.delete')"
                @click="emit('remove')"
            >
                <PxIcon name="trash" :size="12" />
            </PxIconButton>
        </span>
    </div>
</template>

<style scoped>
.tag-chip {
    /* 大标签云时跳过屏外标签的布局与绘制，滚动只重算视口附近条目。 */
    content-visibility: auto;
    contain-intrinsic-size: auto 32px;
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-2);
    padding: var(--px-space-2) var(--px-space-4) var(--px-space-2) var(--px-space-2);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-1);
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.tag-chip:hover,
.tag-chip--active {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-2);
}

.tag-chip__main {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-8);
    border: none;
    border-radius: var(--px-radius-full);
    background: none;
    color: inherit;
    cursor: pointer;
    font: inherit;
}

.tag-chip__main:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.tag-chip__dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
}

.tag-chip__name {
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.tag-chip__count {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

/*
 * 动作只在当前标签展开，避免整页标签常驻一排按钮。
 * 动作区绝对定位在胶囊右侧外挂：进文档流会把胶囊撑宽，整行 flex-wrap 重排后
 * 其他标签跟着位移，鼠标下的目标会「追着鼠标跑」。
 */
.tag-chip__actions {
    position: absolute;
    z-index: var(--px-z-sticky);
    top: 50%;
    inset-inline-start: calc(100% - var(--px-space-4));
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-2);
    padding: var(--px-space-2);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: var(--px-material-thick-bg);
    box-shadow: var(--px-shadow-2);
    transform: translateY(-50%);
}

.tag-chip__swatch {
    display: block;
    width: 10px;
    height: 10px;
    border-radius: 50%;
}

.tag-chip__swatch--empty {
    border: 1px dashed var(--px-color-border-strong);
}
</style>
