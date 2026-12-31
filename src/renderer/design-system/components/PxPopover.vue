<script setup lang="ts">
import { computed } from 'vue'
import Popover from 'antdv-next/dist/popover/index'
import type { TooltipPlacement } from 'antdv-next'
import { pxZIndex } from '../z-index'

/** 引发气泡卡弹出的交互方式。 */
type PxPopoverTrigger = 'hover' | 'focus' | 'click' | 'contextMenu'

/**
 * 气泡卡（悬浮内容层）属性。
 *
 * 内容卡取材质第三档 thick：任意位置弹出的菜单、下拉与气泡都使用这一档，
 * 视觉由底色、1px 细描边、顶部勾边与获焦阴影共同表达，不叠加第二层投影。
 */
const props = withDefaults(
    defineProps<{
        /** 卡片标题，省略则不渲染标题区。 */
        title?: string
        /** 弹出的方位，默认贴下方左侧。 */
        placement?: TooltipPlacement
        /** 引发弹出的交互方式，默认点击。 */
        trigger?: PxPopoverTrigger
        /** 浮层材质：默认取厚材质，media 用查看器深色材质。 */
        tone?: 'default' | 'media'
    }>(),
    { title: '', placement: 'bottomLeft', trigger: 'click', tone: 'default' },
)

/** 根类名：media 材质在默认厚材质之外再叠一层深色覆盖。 */
const rootClass = computed(() =>
    props.tone === 'media' ? 'px-popover px-popover--media' : 'px-popover',
)

/**
 * 展开状态双向绑定。
 *
 * 用 v-model:open 接管可见性，便于调用方在选中筛选项后主动收起。
 */
const open = defineModel<boolean>('open', { default: false })
</script>

<template>
    <Popover
        v-model:open="open"
        :title="props.title === '' ? undefined : props.title"
        :placement="props.placement"
        :trigger="props.trigger"
        :classes="{ root: rootClass }"
        :z-index="pxZIndex.dropdown"
        destroy-on-hidden
    >
        <template v-if="$slots.title" #title>
            <slot name="title" />
        </template>
        <!-- 默认插槽承载卡片内容；触发元素由调用方通过 trigger 插槽提供。 -->
        <template #content>
            <slot />
        </template>
        <template v-if="$slots.trigger" #default>
            <slot name="trigger" />
        </template>
    </Popover>
</template>

<style scoped>
/*
 * 浮层脱离 scoped 作用域：Popover 挂载在 body 上，
 * 卡片表面、箭头与标题只能通过根类名整体覆盖；
 * 选择器带 body 前缀，确保压过组件库在运行期注入的同名规则。
 */
:global(body .px-popover) {
    /* 组件自带的 drop-shadow 滤镜会与本项目的阴影 Token 叠加，这里直接关掉。 */
    filter: none;
    /* 箭头颜色跟随材质底色，避免出现纯白的小三角。 */
    --ant-tooltip-arrow-background-color: var(--px-material-thick-bg);
}

:global(body .px-popover .ant-popover-content) {
    /* 内边距统一交给卡片容器，内容区自身不再留白。 */
    padding: 0;
}

:global(body .px-popover .ant-popover-container) {
    /* 弹出层取材质第三档，并限制宽度区间，保证卡片不会横向拉得过长。 */
    min-width: 240px;
    max-width: 320px;
    padding: var(--px-space-12);
    border: 1px solid var(--px-material-hairline);
    border-radius: var(--px-radius-16);
    background: var(--px-material-thick-bg);
    box-shadow:
        var(--px-shadow-3),
        inset 0 1px 0 var(--px-material-highlight);
    backdrop-filter: blur(var(--px-material-thick-blur)) saturate(var(--px-material-saturate));
    -webkit-backdrop-filter: blur(var(--px-material-thick-blur))
        saturate(var(--px-material-saturate));
}

:global(body .px-popover .ant-popover-title) {
    min-width: 0;
    margin-block-end: var(--px-space-12);
    padding: 0 0 var(--px-space-8);
    border-bottom: 1px solid var(--px-color-border-subtle);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-tight);
}

:global(body .px-popover .ant-popover-arrow::before) {
    /* 箭头沿用材质底色，边缘由卡片阴影弱化，不单独再加投影。 */
    background: var(--px-material-thick-bg);
}

/* 查看器内浮层：深色玻璃，与查看器底栏、抽屉同一套材质。 */
:global(body .px-popover--media) {
    --ant-tooltip-arrow-background-color: var(--px-color-media-panel-strong);
}

:global(body .px-popover--media .ant-popover-container),
:global(body .px-popover--media.ant-popover-container) {
    border: 1px solid var(--px-color-media-line-strong);
    background: var(--px-color-media-panel-strong);
    box-shadow:
        var(--px-color-media-shadow-3),
        inset 0 1px 0 var(--px-color-media-fill-soft);
    color: var(--px-color-media-ink-1);
}

:global(body .px-popover--media .ant-popover-arrow::before) {
    background: var(--px-color-media-panel-strong);
}
</style>
