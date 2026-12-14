<script setup lang="ts" generic="T extends string | string[] = string">
import { computed } from 'vue'
import { Select } from 'antdv-next'
import type { SelectValue } from 'antdv-next'

/**
 * 下拉选择框属性。
 */
const props = withDefaults(
    defineProps<{
        /** 当前选中值；多选时传数组。 */
        modelValue?: T
        /** 多选模式。 */
        multiple?: boolean
        /** 可选列表，label 同时作为宽度测量基准。 */
        options: { label: string; value: string }[]
        /** 未选中时的占位文案。 */
        placeholder?: string
        /** 是否禁用。 */
        disabled?: boolean
        /** 控件尺寸，映射到 antd 的 small / middle / large。 */
        size?: 'small' | 'middle' | 'large'
        /** 外层宽度上限（px），超长文案由 antd 省略。 */
        maxWidth?: number
        /** 是否允许输入筛选；多选远程搜索时通常开启。 */
        showSearch?: boolean
        /** 关闭本地过滤，改由 caller 远程筛选。 */
        filterOption?: boolean | ((input: string, option: { label?: string }) => boolean)
        /** 远程搜索中。 */
        loading?: boolean
    }>(),
    {
        // 泛型默认值无法收敛为具体类型，交给调用方提供；未传时 antd 显示占位文案。
        modelValue: undefined,
        multiple: false,
        placeholder: '',
        disabled: false,
        size: 'middle',
        maxWidth: 280,
        showSearch: false,
        filterOption: undefined,
        loading: false,
    },
)

const emit = defineEmits<{
    /** 选中值：单选为字符串，多选为字符串数组 */
    'update:modelValue': [value: T]
    /** 搜索词变化（远程搜索） */
    search: [value: string]
}>()

/**
 * 隐形尺子的候选文案：全部选项标签加占位文案，取最长者决定外层宽度。
 * 占位文案也参与测量，避免空值状态下文字被截断。
 */
const sizerLabels = computed<string[]>(() => {
    const labels = props.options.map((option) => option.label)
    if (props.placeholder) {
        labels.push(props.placeholder)
    }
    return labels
})

/** 尺寸修饰类，仅用于对齐隐形尺子的字号。 */
const sizeClass = computed<string>(() => `px-select--${props.size}`)

/**
 * 外层内联样式：把宽度上限写到 max-width，并始终再与父容器宽度取小，
 * 避免窄容器（对话框、设置项右列）里被固定的上限撑出横向溢出。
 */
const wrapperStyle = computed<{ maxWidth: string }>(() => ({
    maxWidth: `min(${String(props.maxWidth)}px, 100%)`,
}))

/**
 * 把 antd 返回的原始值收敛为包装层的字符串载荷。
 *
 * @param value antd 抛出的选择值
 * @returns 字符串值；非字符串一律返回空字符串
 */
function toModelValue(value: SelectValue): T {
    if (Array.isArray(value)) {
        return value.filter((item): item is string => typeof item === 'string') as T
    }
    return (typeof value === 'string' ? value : '') as T
}
</script>

<template>
    <span class="px-select" :class="sizeClass" :style="wrapperStyle">
        <!-- 隐形尺子：与选项文案同字号、同内边距，宽度即最长文案宽度 -->
        <span class="px-select__sizer" aria-hidden="true">
            <span v-for="(label, index) in sizerLabels" :key="index" class="px-select__sizer-item">
                {{ label }}
            </span>
        </span>
        <Select
            :value="props.modelValue"
            :mode="props.multiple ? 'multiple' : undefined"
            :options="props.options"
            :placeholder="props.placeholder"
            :disabled="props.disabled"
            :size="props.size"
            :show-search="props.multiple ? true : props.showSearch"
            :filter-option="props.filterOption"
            :loading="props.loading"
            :popup-match-select-width="false"
            @search="(value: string) => emit('search', value)"
            @update:value="(value: SelectValue) => emit('update:modelValue', toModelValue(value))"
        />
    </span>
</template>

<style scoped>
/*
 * 宽度贴合内容：外层是 inline-grid，隐形尺子与 Select 叠在同一个单元格里，
 * 单元格宽度由尺子的最长文案决定，Select 用 width: 100% 填满该单元格。
 */
.px-select {
    display: inline-grid;
    /* 默认按内容宽度排版；父容器显式设宽时仍被下面的上限与 max-width 约束。 */
    width: max-content;
    /* 宽度下限 88px、上限 280px，并保证始终不撑破父容器。 */
    min-inline-size: min(88px, 100%);
    max-inline-size: 280px;
    max-width: min(280px, 100%);
    vertical-align: middle;
}

.px-select__sizer {
    display: grid;
    grid-area: 1 / 1;
    padding-inline: 12px 28px;
    font-family: var(--px-font-family);
    font-size: var(--px-font-size-14);
    line-height: 1;
    pointer-events: none;
    user-select: none;
    visibility: hidden;
}

.px-select__sizer-item {
    grid-area: 1 / 1;
    white-space: nowrap;
}

.px-select--large .px-select__sizer {
    font-size: var(--px-font-size-16);
}

.px-select--small .px-select__sizer {
    font-size: var(--px-font-size-14);
}

.px-select :deep(.ant-select) {
    grid-area: 1 / 1;
    width: 100%;
    min-width: 0;
    max-width: 100%;
}
</style>
