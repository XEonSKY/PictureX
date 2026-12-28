<script setup lang="ts">
import Switch from 'antdv-next/dist/switch/index'

/** Switch props. */
const props = withDefaults(
    defineProps<{
        /** Current checked state. */
        modelValue?: boolean
        /** Disabled state. */
        disabled?: boolean
    }>(),
    { modelValue: false, disabled: false },
)

const emit = defineEmits<{
    'update:modelValue': [value: boolean]
}>()
</script>

<template>
    <Switch
        :checked="props.modelValue"
        :disabled="props.disabled"
        @update:checked="
            (value: boolean | string | number | object) => emit('update:modelValue', value === true)
        "
    />
</template>
