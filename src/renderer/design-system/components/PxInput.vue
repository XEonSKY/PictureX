<script setup lang="ts">
import { ref } from 'vue'
import Input from 'antdv-next/dist/input/index'

/** Input props. */
const props = withDefaults(
    defineProps<{
        /** Current value. */
        modelValue?: string
        /** Placeholder text. */
        placeholder?: string
        /** Disabled state. */
        disabled?: boolean
        /** Control size. */
        size?: 'small' | 'middle' | 'large'
        /** Input type. */
        type?: 'text' | 'password'
    }>(),
    { modelValue: '', placeholder: '', size: 'middle', disabled: false, type: 'text' },
)

const emit = defineEmits<{
    'update:modelValue': [value: string]
}>()

const inputRef = ref<{ focus: () => void } | null>(null)
/** IME 组合输入中：中间文本不向父级提交，避免拼音阶段就触发搜索/校验。 */
const composing = ref(false)
let pendingValue: string | null = null

/**
 * 处理输入值变化；组合输入期间暂存，结束后一次提交。
 *
 * @param value 输入框当前文本
 * @returns 无
 */
function onValueUpdate(value: string): void {
    if (composing.value) {
        pendingValue = value
        return
    }
    emit('update:modelValue', value)
}

/**
 * 组合输入结束：提交最终文本，若浏览器未再发 update 事件也能拿到结果。
 *
 * @returns 无
 */
function onCompositionEnd(): void {
    composing.value = false
    if (pendingValue !== null) {
        const value = pendingValue
        pendingValue = null
        emit('update:modelValue', value)
    }
}

defineExpose({
    /**
     * 让内层输入框获得焦点。
     *
     * @returns 无
     */
    focus: (): void => {
        inputRef.value?.focus()
    },
})
</script>

<template>
    <Input
        ref="inputRef"
        :value="props.modelValue"
        :placeholder="props.placeholder"
        :disabled="props.disabled"
        :size="props.size"
        :type="props.type"
        @update:value="onValueUpdate"
        @compositionstart="composing = true"
        @compositionend="onCompositionEnd"
    />
</template>
