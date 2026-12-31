<script setup lang="ts">
import Input from 'antdv-next/dist/input/index'

/**
 * 搜索输入框。
 *
 * 基于 AntdvNext 的 Input.Search：回车与右侧按钮都触发 search，
 * 用于目录选择、日志搜索等「输入 + 主操作」合一的场景。
 */
const props = withDefaults(
    defineProps<{
        /** 当前值 */
        modelValue?: string
        /** 占位文案 */
        placeholder?: string
        /** 按钮文案；空字符串表示只有放大镜 */
        enterButton?: string
        /** 是否允许清空 */
        allowClear?: boolean
        /** 控件尺寸 */
        size?: 'small' | 'middle' | 'large'
        /** 是否禁用 */
        disabled?: boolean
    }>(),
    {
        modelValue: '',
        placeholder: '',
        enterButton: '',
        allowClear: true,
        size: 'large',
        disabled: false,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 值变化 */
    'update:modelValue': [value: string]
    /** 提交搜索 */
    search: [value: string]
}>()
</script>

<template>
    <Input.Search
        :value="props.modelValue"
        :placeholder="props.placeholder"
        :enter-button="props.enterButton === '' ? undefined : props.enterButton"
        :allow-clear="props.allowClear"
        :size="props.size"
        :disabled="props.disabled"
        @update:value="(value: string) => emit('update:modelValue', value)"
        @search="(value: string) => emit('search', value)"
    />
</template>
