<script setup lang="ts">
/**
 * 批量操作条：选中后浮现在内容底部（胶囊）或内联在工具栏下方。
 *
 * 只负责结构、计数与错误行；具体动作由 `#actions` 插槽传入，
 * 因此相册的 8 个图标动作与 Pixiv 的 3 个文字动作可以共用一个组件。
 */
const props = withDefaults(
    defineProps<{
        /** 已选数量；为 0 时不渲染 */
        count: number
        /** 位置：底部浮动或顶部内联 */
        placement?: 'bottom' | 'top'
        /** 形态：胶囊、内联块，或完全无底色/无边框的裸条（Pixiv 工具栏内联） */
        variant?: 'capsule' | 'inline' | 'bare'
        /** 任一动作进行中 */
        busy?: boolean
        /** 附加说明，例如跨相册分组提示 */
        hint?: string | null
        /** 错误行 */
        error?: string | null
        /** 当前可选的已加载条目数；大于选中数时显示「全选」 */
        selectableCount?: number
        /** 「全选」按钮文案 */
        selectAllLabel?: string
        /** 「清空」按钮文案 */
        clearLabel?: string
        /** 工具条的无障碍名称 */
        label?: string
    }>(),
    {
        placement: 'bottom',
        variant: 'capsule',
        busy: false,
        hint: null,
        error: null,
        selectableCount: 0,
        selectAllLabel: '',
        clearLabel: '',
        label: '',
    },
)

const emit = defineEmits<{
    /** 清空选择 */
    clear: []
    /** 全选当前已加载条目 */
    'select-all': []
}>()
</script>

<template>
    <div
        v-if="props.count > 0"
        class="px-bulk"
        :class="[
            props.variant === 'bare' ? 'px-bulk--bare' : `px-bulk--${props.placement}`,
            `px-bulk--${props.variant}`,
        ]"
        role="toolbar"
        :aria-label="props.label"
        :aria-busy="props.busy"
    >
        <slot name="info" />
        <span v-if="props.hint" class="px-bulk__hint">{{ props.hint }}</span>
        <span class="px-bulk__spacer" />
        <button
            v-if="props.selectableCount > props.count"
            type="button"
            class="px-bulk__link"
            :disabled="props.busy"
            @click="emit('select-all')"
        >
            {{ props.selectAllLabel }}
        </button>
        <slot name="actions" />
        <button type="button" class="px-bulk__link" :disabled="props.busy" @click="emit('clear')">
            {{ props.clearLabel }}
        </button>
        <p v-if="props.error" class="px-bulk__error" role="alert">{{ props.error }}</p>
    </div>
</template>

<style scoped>
.px-bulk {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    box-sizing: border-box;
    padding: var(--px-space-8) var(--px-space-12);
    color: var(--px-color-text-1);
}

/* 底部胶囊：浮在内容上，圆角最大，带材质与阴影。 */
.px-bulk--bottom {
    position: sticky;
    z-index: var(--px-z-sticky);
    bottom: var(--px-space-12);
    border: 1px solid var(--px-material-hairline);
    border-radius: var(--px-radius-20);
    background: var(--px-material-base-bg);
    box-shadow: var(--px-shadow-2);
    backdrop-filter: blur(var(--px-material-base-blur)) saturate(var(--px-material-saturate));
}

/* 顶部内联：不遮挡内容，保持常规卡片圆角。 */
.px-bulk--top {
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
}

/* 裸条：直接嵌进工具栏同一行，不铺底色、不带边框与阴影。 */
.px-bulk--bare {
    flex-wrap: wrap;
    gap: var(--px-space-8);
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    backdrop-filter: none;
}

.px-bulk--bare .px-bulk__spacer {
    display: none;
}

.px-bulk__hint {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.px-bulk__spacer {
    flex: 1;
}

.px-bulk__link {
    padding: 0 var(--px-space-4);
    border: 0;
    background: none;
    color: var(--px-color-brand);
    cursor: pointer;
    font: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.px-bulk__link:disabled {
    color: var(--px-color-text-3);
    cursor: not-allowed;
}

.px-bulk__link:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.px-bulk__error {
    flex-basis: 100%;
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
