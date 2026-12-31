<script setup lang="ts">
import { computed } from 'vue'
import Modal from 'antdv-next/dist/modal/index'
import { pxZIndex } from '../z-index'

/** Dialog props. */
const props = withDefaults(
    defineProps<{
        /** Visible state. */
        open: boolean
        /** Dialog title. */
        title: string
        /** Confirm button text; required so no dialog falls back to English. */
        okText: string
        /** Cancel button text; required so no dialog falls back to English. */
        cancelText: string
        /** Confirm loading state. */
        confirmLoading?: boolean
        /** Confirm button disabled state; independent of loading. */
        okDisabled?: boolean
        /** Fixed pixel width or CSS width string; omitted keeps the component default. */
        width?: number | string
        /** Surface tone; media switches to the dark material used by the viewer. */
        tone?: 'default' | 'media'
        /** 错误正文；给出时在内容区下方渲染一条 role="alert" 提示行 */
        error?: string
    }>(),
    {
        confirmLoading: false,
        okDisabled: false,
        width: undefined,
        tone: 'default',
        error: '',
    },
)

const emit = defineEmits<{
    'update:open': [open: boolean]
    confirm: []
    cancel: []
}>()

/** Root class of the modal portal; the media tone adds its own surface scope. */
const rootClassName = computed<string>(() =>
    props.tone === 'media' ? 'px-dialog px-dialog--media' : 'px-dialog',
)

/*
 * 只有 media 语气才通过 rootClass 生效：antdv-next 实际读的是 rootClass，
 * rootClassName 声明了却不生效；若让默认语气也传，会把每个遮罩都刷成反色。
 */
const mediaRootClass = computed<string | undefined>(() =>
    props.tone === 'media' ? rootClassName.value : undefined,
)
</script>

<template>
    <Modal
        :open="props.open"
        :title="props.title"
        :ok-text="props.okText"
        :cancel-text="props.cancelText"
        :confirm-loading="props.confirmLoading"
        :ok-button-props="{ disabled: props.okDisabled }"
        :width="props.width"
        :z-index="pxZIndex.modal"
        centered
        :root-class-name="rootClassName"
        :root-class="mediaRootClass"
        @update:open="(value: boolean) => emit('update:open', value)"
        @ok="emit('confirm')"
        @cancel="emit('cancel')"
    >
        <slot />
        <p v-if="props.error" class="px-dialog__error" role="alert">{{ props.error }}</p>
        <template v-if="$slots.footer" #footer>
            <slot name="footer" />
        </template>
    </Modal>
</template>

<style scoped>
/* 模态框挂载到 body，表面样式需脱离 scoped 作用域。 */
/*
 * 表面变量：两种 tone 只切这一组变量，结构规则只写一份。
 * 新增 tone 时补变量即可，不再复制整段 .ant-modal-* 规则。
 */
:global(.px-dialog) {
    --px-surface-bg: var(--px-material-solid-bg);
    --px-surface-line: var(--px-material-hairline);
    --px-surface-ink: var(--px-color-text-1);
    --px-surface-ink-2: var(--px-color-text-3);
    --px-surface-blur: var(--px-material-solid-blur);
    --px-surface-saturate: var(--px-material-saturate);
    --px-surface-shadow: var(--px-shadow-3);
    --px-surface-highlight: var(--px-material-highlight);
    --px-surface-mask: color-mix(in srgb, var(--px-color-text-1) 34%, transparent);
    --px-surface-danger: var(--px-color-danger-fg);
}

:global(.px-dialog--media) {
    --px-surface-bg: color-mix(in srgb, var(--px-color-media-veil-strong) 88%, transparent);
    --px-surface-line: var(--px-color-media-line-strong);
    --px-surface-ink: var(--px-color-media-ink-1);
    --px-surface-ink-2: var(--px-color-media-ink-2);
    --px-surface-blur: var(--px-media-blur-thick);
    --px-surface-saturate: var(--px-media-saturate);
    --px-surface-shadow: var(--px-color-media-shadow-3);
    --px-surface-highlight: var(--px-color-media-fill-soft);
    --px-surface-mask: color-mix(in srgb, var(--px-color-media-stage) 62%, transparent);
    --px-surface-danger: var(--px-color-danger-on-media);
}

/*
 * 面板：默认 tone 与 media tone 共用同一段结构，差异全部来自变量。
 * 选择器带 `.ant-modal-root` 前缀（0,3,0），必须高于组件库运行期注入的
 * `.ant-modal .ant-modal-container` / `.ant-modal .ant-modal-title`（0,2,0）：
 * 后者在挂载时才写入 <head>，同特异性下会覆盖这里按 tone 设定的底色与文字色。
 */
:global(.ant-modal-root.px-dialog .ant-modal-container),
:global(.ant-modal-root.px-dialog .ant-modal-content) {
    padding: var(--px-space-24);
    border: 1px solid var(--px-surface-line);
    border-radius: var(--px-radius-24);
    background: var(--px-surface-bg);
    box-shadow:
        var(--px-surface-shadow),
        inset 0 1px 0 var(--px-surface-highlight);
    color: var(--px-surface-ink);
    backdrop-filter: blur(var(--px-surface-blur)) saturate(var(--px-surface-saturate));
    -webkit-backdrop-filter: blur(var(--px-surface-blur)) saturate(var(--px-surface-saturate));
}

:global(.ant-modal-root.px-dialog .ant-modal-header) {
    margin-block-end: var(--px-space-16);
    background: transparent;
}

:global(.ant-modal-root.px-dialog .ant-modal-title) {
    color: var(--px-surface-ink);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
}

:global(.ant-modal-root.px-dialog .ant-modal-body) {
    color: var(--px-surface-ink);
}

/* 错误行：三个表单对话框共用同一处，不再各写一条 <p role="alert">。 */
.px-dialog__error {
    margin: var(--px-space-12) 0 0;
    padding: var(--px-space-8) var(--px-space-12);
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, var(--px-surface-danger) 12%, transparent);
    color: var(--px-surface-danger);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

:global(.ant-modal-root.px-dialog .ant-modal-mask) {
    background: var(--px-surface-mask);
    backdrop-filter: blur(var(--px-media-blur-thin));
    -webkit-backdrop-filter: blur(var(--px-media-blur-thin));
}

/* 次要文案在两种 tone 下都退一档，避免与正文同色。 */
:global(.ant-modal-root.px-dialog .ant-modal-body .ant-typography-secondary),
:global(.ant-modal-root.px-dialog .ant-modal-body small) {
    color: var(--px-surface-ink-2);
}

/* 关闭键只在 media tone 下重绘：默认 tone 沿用组件库的中性色。 */
:global(.ant-modal-root.px-dialog--media .ant-modal-close) {
    color: var(--px-surface-ink-2);
}

:global(.ant-modal-root.px-dialog--media .ant-modal-close:hover) {
    background: var(--px-color-media-fill-hover);
    color: var(--px-surface-ink);
}

/* 按钮同样只在 media tone 下覆盖：默认 tone 的品牌色按钮由组件库负责。 */
:global(.ant-modal-root.px-dialog--media .ant-modal-footer .ant-btn-default) {
    border: 1px solid var(--px-surface-line);
    background: transparent;
    color: var(--px-surface-ink);
}

:global(.ant-modal-root.px-dialog--media .ant-modal-footer .ant-btn-default:hover),
:global(.ant-modal-root.px-dialog--media .ant-modal-footer .ant-btn-default:focus-visible) {
    border-color: var(--px-surface-line);
    background: var(--px-color-media-fill-hover);
    color: var(--px-surface-ink);
}

:global(.ant-modal-root.px-dialog--media .ant-modal-footer .ant-btn-primary) {
    border: 1px solid var(--px-color-brand);
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
}

:global(.ant-modal-root.px-dialog--media .ant-modal-footer .ant-btn-primary:hover),
:global(.ant-modal-root.px-dialog--media .ant-modal-footer .ant-btn-primary:focus-visible) {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 88%, var(--px-color-media-fill-hover));
    color: var(--px-color-text-on-accent);
}
</style>
