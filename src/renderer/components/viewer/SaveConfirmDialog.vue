<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PxDialog from '../../design-system/components/PxDialog.vue'
import { formatBytes } from '../../util/format'
import { t } from '../../util/i18n'

/**
 * 「保存编辑」面板：编辑结果先落在这里，由用户决定覆盖原图还是另存为。
 *
 * 组件不写盘：覆盖交给引擎的 rewrite 路由，另存为打开与普通另存为完全一致的对话框。
 */
const props = withDefaults(
    defineProps<{
        /** 是否显示。 */
        open: boolean
        /** 原文件名，用于确认正在保存哪一张。 */
        filename?: string
        /** 编辑结果的像素宽。 */
        width?: number
        /** 编辑结果的像素高。 */
        height?: number
        /** 编辑结果的字节数。 */
        bytes?: number
        /** 是否正在写入，按钮转圈并禁止重复提交。 */
        busy?: boolean
    }>(),
    { filename: '', width: 0, height: 0, bytes: 0, busy: false },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 关闭面板并放弃本次编辑结果。 */
    close: []
    /** 用编辑结果覆盖原图。 */
    overwrite: []
    /** 另存为：交给宿主打普通另存为对话框。 */
    'save-as': []
}>()

/** 两种保存方式。 */
type SaveChoice = 'overwrite' | 'save-as'

/** 当前选择；默认另存为，避免误覆盖。 */
const choice = ref<SaveChoice>('save-as')

/** 尺寸与体积文案。 */
const metaText = computed<string>(() => {
    if (props.width <= 0 || props.height <= 0) {
        return ''
    }
    const pixels = `${String(props.width)} × ${String(props.height)}`
    return props.bytes > 0 ? `${pixels} · ${formatBytes(props.bytes)}` : pixels
})

watch(
    () => props.open,
    (open) => {
        if (open) {
            choice.value = 'save-as'
        }
    },
)

/**
 * 提交当前选择。
 *
 * @returns 无
 */
function confirm(): void {
    if (props.busy) {
        return
    }
    if (choice.value === 'overwrite') {
        emit('overwrite')
        return
    }
    emit('save-as')
}
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('saveConfirm.title')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="props.busy"
        :width="420"
        tone="media"
        @update:open="(open: boolean) => (open ? undefined : emit('close'))"
        @confirm="confirm"
        @cancel="emit('close')"
    >
        <div class="save-confirm">
            <div class="save-confirm__file">
                <p class="save-confirm__name">{{ props.filename }}</p>
                <p v-if="metaText" class="save-confirm__meta">{{ metaText }}</p>
            </div>

            <div
                class="save-confirm__options"
                role="radiogroup"
                :aria-label="t('saveConfirm.title')"
            >
                <button
                    type="button"
                    class="save-confirm__option"
                    :class="{ 'save-confirm__option--active': choice === 'save-as' }"
                    role="radio"
                    :aria-checked="choice === 'save-as'"
                    @click="choice = 'save-as'"
                >
                    <span class="save-confirm__option-title">{{ t('saveConfirm.saveAs') }}</span>
                    <span class="save-confirm__option-hint">{{ t('saveConfirm.saveAsHint') }}</span>
                </button>

                <button
                    type="button"
                    class="save-confirm__option"
                    :class="{ 'save-confirm__option--active': choice === 'overwrite' }"
                    role="radio"
                    :aria-checked="choice === 'overwrite'"
                    @click="choice = 'overwrite'"
                >
                    <span class="save-confirm__option-title">{{ t('saveConfirm.overwrite') }}</span>
                    <span class="save-confirm__option-hint">{{
                        t('saveConfirm.overwriteHint')
                    }}</span>
                </button>
            </div>

            <p class="save-confirm__note">{{ t('saveConfirm.hint') }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
.save-confirm {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.save-confirm__file {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-2);
}

.save-confirm__name {
    margin: 0;
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.save-confirm__meta {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.save-confirm__options {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

/*
 * 选项做成可选卡片：整块可点，命中区比单选框大得多。
 * 卡片配色跟随查看器的深色材质，与弹窗面板同一组 media 令牌。
 */
.save-confirm__option {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--px-space-2);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-12);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    text-align: start;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.save-confirm__option:hover {
    background: var(--px-color-media-fill-hover);
}

/* 选中态用品牌色薄涂层：底色仍然透出面板，只靠色相区分。 */
.save-confirm__option--active {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 22%, transparent);
    color: var(--px-color-media-ink-1);
}

.save-confirm__option:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.save-confirm__option-title {
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

.save-confirm__option-hint {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.save-confirm__note {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
