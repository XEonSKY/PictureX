<script setup lang="ts" generic="T extends string | string[] = string">
import { computed, ref, watch } from 'vue'
import Select from 'antdv-next/dist/select/index'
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

/**
 * 尺子左右内边距：antd 控件左右内边距（22px）+ 箭头区域（18px）约 40px；
 * 另留 8px 给边框与字宽取整误差，否则刚好卡边的文案会被省略成「…」。
 */
const sizerPaddingInline = 48

/** canvas 测得的最长文案宽度（px）；测量不可用时回退 null，让宽度交回 CSS。 */
const sizerWidth = ref<number | null>(null)

/**
 * 用 canvas measureText 测量候选文案宽度，替代隐藏 DOM 尺子节点。
 *
 * 同字体同字号下 measureText 与 DOM 文本排版宽度一致（同一光栅器），
 * 误差不超过 1px；无法取得 2D 上下文时回退到最小宽度。
 *
 * @returns 无
 */
function measureSizer(): void {
    const labels = sizerLabels.value
    if (typeof document === 'undefined' || labels.length === 0) {
        sizerWidth.value = null
        return
    }
    const context = document.createElement('canvas').getContext('2d')
    if (!context) {
        sizerWidth.value = null
        return
    }
    const fontSize = props.size === 'large' ? 16 : 14
    const fontFamily = getComputedStyle(document.documentElement)
        .getPropertyValue('--px-font-family')
        .trim()
    context.font = `${String(fontSize)}px ${fontFamily}`
    let maxWidth = 0
    for (const label of labels) {
        maxWidth = Math.max(maxWidth, context.measureText(label).width)
    }
    sizerWidth.value = Math.ceil(maxWidth + sizerPaddingInline)
}

watch(
    () => [sizerLabels.value, props.size] as const,
    () => {
        measureSizer()
    },
    { immediate: true },
)

/** 尺寸修饰类，仅用于对齐隐形尺子的字号。 */
const sizeClass = computed<string>(() => `px-select--${props.size}`)

/**
 * 外层内联样式：canvas 测得的内容宽度写进 CSS 变量作为轨道宽度；
 * 同时把宽度上限写到 max-width，并始终再与父容器宽度取小，
 * 避免窄容器（对话框、设置项右列）里被固定的上限撑出横向溢出。
 */
const wrapperStyle = computed<{ maxWidth: string; width?: string }>(() => ({
    maxWidth: `min(${String(props.maxWidth)}px, 100%)`,
    ...(sizerWidth.value !== null ? { width: `${String(sizerWidth.value)}px` } : {}),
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
 * 宽度贴合内容：外层宽度由 canvas 测量的最长文案宽度（CSS 变量）决定，
 * Select 用 width: 100% 填满。
 */
.px-select {
    display: inline-grid;
    /* 测量不可用（如 canvas 上下文缺失）时按内容宽度兜底。 */
    width: max-content;
    /* 宽度下限 88px、上限 280px，并保证始终不撑破父容器。 */
    min-inline-size: min(88px, 100%);
    max-inline-size: 280px;
    max-width: min(280px, 100%);
    vertical-align: middle;
}

.px-select :deep(.ant-select) {
    grid-area: 1 / 1;
    width: 100%;
    min-width: 0;
    max-width: 100%;
}
</style>
