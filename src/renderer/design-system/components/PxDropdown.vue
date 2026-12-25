<script setup lang="ts">
import { computed, h } from 'vue'
import { Dropdown } from 'antdv-next'
import PxIcon from './PxIcon.vue'
import type { PxMenuItem } from './types'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 菜单项；与右键菜单共用 PxMenuItem 描述 */
        items: readonly PxMenuItem[]
        /** 弹出位置 */
        placement?: 'bottom' | 'bottomLeft' | 'bottomRight' | 'top' | 'topLeft' | 'topRight'
    }>(),
    { placement: 'bottomRight' },
)

const emit = defineEmits<{
    /** 选择菜单项 */
    select: [key: string]
}>()

/** 交给 antdv 的菜单配置：图标、危险项、勾选态与分隔线都映射到同一套描述。 */
const menuProps = computed(() => ({
    items: props.items.map((item) => {
        if (item.separator) {
            return { type: 'divider' as const, key: item.key }
        }
        const iconName = item.checked === true ? 'check' : item.icon
        return {
            key: item.key,
            label: item.label,
            disabled: item.disabled ?? false,
            danger: item.danger ?? false,
            ...(iconName ? { icon: () => h(PxIcon, { name: iconName as never, size: 14 }) } : {}),
        }
    }),
    onClick: (info: { key: string | number }): void => {
        emit('select', String(info.key))
    },
}))
</script>

<template>
    <Dropdown :trigger="['click']" :placement="props.placement" :menu="menuProps">
        <slot />
    </Dropdown>
</template>
