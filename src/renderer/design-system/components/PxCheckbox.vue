<script setup lang="ts">
import Checkbox from 'antdv-next/dist/checkbox/index'

/** Checkbox props. */
const props = withDefaults(
    defineProps<{
        /** Current checked state. */
        modelValue?: boolean
        /** Disabled state. */
        disabled?: boolean
        /** Partial selection state. */
        indeterminate?: boolean
    }>(),
    { modelValue: false, disabled: false, indeterminate: false },
)

const emit = defineEmits<{
    'update:modelValue': [value: boolean]
}>()
</script>

<template>
    <Checkbox
        :checked="props.modelValue"
        :disabled="props.disabled"
        :indeterminate="props.indeterminate"
        @update:checked="(value: boolean) => emit('update:modelValue', value)"
    />
</template>
