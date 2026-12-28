<script setup lang="ts">
import Slider from 'antdv-next/dist/slider/index'

/** Slider props. */
const props = withDefaults(
    defineProps<{
        /** Current value. */
        modelValue?: number
        /** Minimum value. */
        min?: number
        /** Maximum value. */
        max?: number
        /** Step size. */
        step?: number
        /** Disabled state. */
        disabled?: boolean
    }>(),
    { modelValue: 0, min: 0, max: 100, step: 1, disabled: false },
)

const emit = defineEmits<{
    'update:modelValue': [value: number]
}>()

/**
 * 把 AntdvNext 的单手柄原值转成组件事件。
 *
 * @param value 滑块原始值
 * @returns 无
 */
function onChange(value: number | [number, number]): void {
    if (typeof value === 'number') {
        emit('update:modelValue', value)
    }
}
</script>

<template>
    <Slider
        :value="props.modelValue"
        :min="props.min"
        :max="props.max"
        :step="props.step"
        :disabled="props.disabled"
        @change="onChange"
    />
</template>
