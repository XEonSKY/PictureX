<script setup lang="ts">
import { ref } from 'vue'
import { Input } from 'antdv-next'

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
        @update:value="(value: string) => emit('update:modelValue', value)"
    />
</template>
