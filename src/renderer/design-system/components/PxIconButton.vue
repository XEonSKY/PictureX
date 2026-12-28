<script setup lang="ts">
import { computed, useAttrs } from 'vue'
import Button from 'antdv-next/dist/button/index'
import Tooltip from 'antdv-next/dist/tooltip/index'
import type { ButtonProps } from 'antdv-next'

defineOptions({ inheritAttrs: false })

/**
 * 纯图标动作按钮。
 *
 * 复用 AntdvNext 的 Tooltip 与 Button：默认每个图标动作都有无障碍名称与悬停提示，
 * 不再单独维护一层自绘气泡。下拉、菜单等自带展开语义的触发按钮可用 `tooltip=false` 关掉气泡。
 */
const props = withDefaults(
    defineProps<{
        /** 无障碍名称，同时作为悬停提示文案 */
        label: string
        /** 按钮类型 */
        type?: ButtonProps['type']
        /** 控件尺寸 */
        size?: 'small' | 'middle' | 'large'
        /** 禁用状态 */
        disabled?: boolean
        /** 加载状态 */
        loading?: boolean
        /** 危险动作样式 */
        danger?: boolean
        /** 提示气泡方位 */
        placement?: 'top' | 'bottom' | 'left' | 'right'
        /** 是否显示悬停提示气泡：下拉/菜单等自带展开语义的触发按钮可关掉，避免与弹层重复。 */
        tooltip?: boolean
    }>(),
    {
        type: 'default',
        size: 'middle',
        disabled: false,
        loading: false,
        danger: false,
        placement: 'top',
        tooltip: true,
    },
)

/**
 * 透传给按钮的原生属性。
 *
 * 调用方传入的 class、ARIA 状态与额外监听必须落在真正的按钮上，而不是外层提示容器。
 */
const attrs = useAttrs()

/**
 * 图标按钮的提示样式。
 *
 * 文案多为动作名，强制单行避免被拆行；组件库的气泡容器默认带
 * `min-height: controlHeight`，单行 12px 文本会被撑出一整行空白，
 * 因此显式归零并收紧内边距，同时关掉自带 drop-shadow。
 */
const popupStyles = computed(() => ({
    root: { filter: 'none' },
    container: {
        maxWidth: props.label.length > 18 ? '280px' : 'none',
        whiteSpace: props.label.length > 18 ? 'normal' : 'nowrap',
        minHeight: '0',
        // 尺寸全部取自 Token：主题缩放与密度调整时提示框要跟着走。
        padding: 'var(--px-space-4) var(--px-space-8)',
        borderRadius: 'var(--px-radius-8)',
        fontSize: 'var(--px-font-size-12)',
        lineHeight: 'var(--px-space-16)',
    },
}))

const emit = defineEmits<{
    click: [event: MouseEvent]
}>()

/**
 * 落到真正按钮上的属性集合：带气泡与不带气泡两条渲染分支共用，避免重复维护。
 */
const buttonProps = computed(() => ({
    type: props.type,
    size: props.size,
    disabled: props.disabled,
    loading: props.loading,
    danger: props.danger,
    'aria-label': props.label,
}))
</script>

<template>
    <Tooltip
        v-if="props.tooltip"
        :title="props.label"
        :placement="props.placement"
        :mouse-enter-delay="0.35"
        :mouse-leave-delay="0.05"
        :styles="popupStyles"
    >
        <Button v-bind="{ ...attrs, ...buttonProps }" @click="emit('click', $event)">
            <slot />
        </Button>
    </Tooltip>
    <Button v-else v-bind="{ ...attrs, ...buttonProps }" @click="emit('click', $event)">
        <slot />
    </Button>
</template>
