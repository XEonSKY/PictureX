<script setup lang="ts">
import PxDialog from '../../design-system/components/PxDialog.vue'
import { t } from '../../util/i18n'

/** 组件属性。 */
defineProps<{
    /** 是否显示删除确认框。 */
    open: boolean
    /** 是否正在删除。 */
    confirmLoading: boolean
    /** 弹窗材质：查看器里删除时用深色媒体材质，避免白底盖在照片上。 */
    tone?: 'default' | 'media'
}>()

const emit = defineEmits<{
    /** 确认删除。 */
    confirm: []
    /** 取消删除。 */
    cancel: []
}>()
</script>

<template>
    <PxDialog
        :open="open"
        :title="t('asset.remove')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="confirmLoading"
        :tone="tone ?? 'default'"
        @confirm="emit('confirm')"
        @cancel="emit('cancel')"
    >
        <p class="create__hint">{{ t('assets.deleteConfirm') }}</p>
    </PxDialog>
</template>

<style scoped>
.create__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

/* 深色材质下正文改用媒体 ink，否则次要文字会在深底上变成不可读的深灰。 */
:global(.px-dialog--media) .create__hint {
    color: var(--px-color-media-ink-2);
}
</style>
