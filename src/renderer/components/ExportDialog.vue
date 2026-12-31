<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ExportFormat } from '../contracts'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxSelect from '../design-system/components/PxSelect.vue'
import { exportAlbumAssets } from '../util/engine'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'
import { notifySuccess } from '../util/notify'

/** Component props. */
const props = defineProps<{
    /** Album to export. */
    albumId: number
    /** Dialog visible state. */
    open: boolean
    /** Optional subset of asset sequence numbers. */
    seqs?: number[]
}>()

const emit = defineEmits<{
    close: []
}>()

const format = ref<ExportFormat>('original')
const exporting = ref(false)
const error = ref<string | null>(null)

/** Export format choices. */
const formatOptions = computed(() => [
    { label: t('export.format.original'), value: 'original' },
    { label: t('export.format.jpeg'), value: 'jpeg' },
    { label: t('export.format.png'), value: 'png' },
    { label: t('export.format.webp'), value: 'webp' },
])

watch(
    () => props.open,
    (open) => {
        if (open) {
            error.value = null
            exporting.value = false
        }
    },
)

/**
 * Pick a target directory and export the album.
 *
 * @returns Nothing
 */
async function submit(): Promise<void> {
    if (exporting.value) {
        return
    }
    const directory = await window.picturex.app.pickDirectory()
    if (!directory) {
        return
    }
    exporting.value = true
    error.value = null
    try {
        const result = await exportAlbumAssets(props.albumId, directory, {
            seqs: props.seqs,
            format: format.value,
        })
        notifySuccess(t('export.done', { exported: result.exported, failed: result.failed }))
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        exporting.value = false
    }
}
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('export.title')"
        :ok-text="t('export.start')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="exporting"
        :error="error ?? ''"
        @confirm="submit"
        @cancel="emit('close')"
    >
        <div class="export-dialog">
            <span class="export-dialog__label">{{ t('export.format') }}</span>
            <PxSelect v-model="format" :options="formatOptions" />
            <span class="export-dialog__hint">{{ t('export.formatHint') }}</span>
            <p v-if="exporting" class="export-dialog__progress" role="status">
                {{ t('export.running') }}
            </p>
        </div>
    </PxDialog>
</template>

<style scoped>
.export-dialog {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.export-dialog__label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.export-dialog__hint,
.export-dialog__progress {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.export-dialog__hint {
    color: var(--px-color-text-3);
}
</style>
