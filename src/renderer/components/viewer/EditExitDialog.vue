<script setup lang="ts">
import PxDialog from '../../design-system/components/PxDialog.vue'
import { t } from '../../util/i18n'

/**
 * 未保存编辑的退出确认：放弃、保存或返回继续编辑。
 *
 * 只负责收集选择，不做保存与清理；三种结果分别交给宿主处理。
 */
const props = withDefaults(
    defineProps<{
        /** 是否显示 */
        open: boolean
        /** 保存中：保存按钮转圈并禁止重复提交 */
        busy?: boolean
    }>(),
    { busy: false },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 放弃修改 */
    discard: []
    /** 保存后继续 */
    save: []
    /** 返回继续编辑 */
    back: []
}>()
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('editor.unsavedTitle')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        tone="media"
        :width="440"
        @update:open="(open: boolean) => (open ? undefined : emit('back'))"
        @cancel="emit('back')"
    >
        <p class="exit-edit__hint">{{ t('editor.unsavedMessage') }}</p>
        <template #footer>
            <div class="exit-edit__actions">
                <button type="button" class="exit-edit__button" @click="emit('back')">
                    {{ t('editor.unsavedBack') }}
                </button>
                <button
                    type="button"
                    class="exit-edit__button exit-edit__button--danger"
                    :disabled="props.busy"
                    @click="emit('discard')"
                >
                    {{ t('editor.unsavedDiscard') }}
                </button>
                <button
                    type="button"
                    class="exit-edit__button exit-edit__button--primary"
                    :disabled="props.busy"
                    @click="emit('save')"
                >
                    {{ props.busy ? t('editor.saving') : t('editor.unsavedSave') }}
                </button>
            </div>
        </template>
    </PxDialog>
</template>

<style scoped>
.exit-edit__hint {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-normal);
}

.exit-edit__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--px-space-8);
}

.exit-edit__button {
    height: var(--px-control-h-sm);
    padding: 0 var(--px-space-16);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    line-height: 1;
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        opacity var(--px-motion-fast) var(--px-ease-standard);
}

.exit-edit__button:hover:not(:disabled) {
    background: var(--px-color-media-fill-hover);
}

.exit-edit__button--danger {
    border-color: color-mix(in srgb, var(--px-color-danger) 52%, transparent);
    color: var(--px-color-danger-fg);
}

.exit-edit__button--primary {
    border-color: transparent;
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
}

.exit-edit__button--primary:hover:not(:disabled) {
    background: color-mix(in srgb, var(--px-color-brand) 84%, var(--px-color-media-ink-1));
}

.exit-edit__button:disabled {
    opacity: 0.45;
    cursor: default;
}

.exit-edit__button:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}
</style>
