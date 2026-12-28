<script setup lang="ts">
import Button from 'antdv-next/dist/button/index'
import type { ButtonProps } from 'antdv-next'

/** Button props forwarded to AntdvNext. */
const props = withDefaults(
    defineProps<{
        /** Visual type. */
        type?: ButtonProps['type']
        /** Control size. */
        size?: 'small' | 'middle' | 'large'
        /** Disabled state. */
        disabled?: boolean
        /** Loading state. */
        loading?: boolean
        /** Fill available width. */
        block?: boolean
        /** Danger style. */
        danger?: boolean
        /** Native button type. */
        htmlType?: 'button' | 'submit' | 'reset'
    }>(),
    {
        type: 'default',
        size: 'middle',
        disabled: false,
        loading: false,
        block: false,
        danger: false,
        htmlType: 'button',
    },
)

const emit = defineEmits<{
    click: [event: MouseEvent]
}>()
</script>

<template>
    <Button
        :type="props.type"
        :size="props.size"
        :disabled="props.disabled"
        :loading="props.loading"
        :block="props.block"
        :danger="props.danger"
        :html-type="props.htmlType"
        @click="emit('click', $event)"
    >
        <slot />
    </Button>
</template>
