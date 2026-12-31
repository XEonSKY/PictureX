<script setup lang="ts">
import { ref, watch } from 'vue'
import type { AlbumSummary, AssetSummary } from '../contracts'
import PxButton from '../design-system/components/PxButton.vue'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxEmpty from '../design-system/components/PxEmpty.vue'
import { listAssets, setAlbumCover } from '../util/engine'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'

/** Maximum number of candidate assets shown in the picker. */
const CANDIDATE_LIMIT = 60

/** Component props. */
const props = defineProps<{
    /** Album whose cover is being chosen. */
    albumId: number
    /** Dialog visible state. */
    open: boolean
}>()

const emit = defineEmits<{
    close: []
    updated: [album: AlbumSummary]
}>()

const assets = ref<AssetSummary[]>([])
const loading = ref(false)
const saving = ref(false)
const error = ref<string | null>(null)

/**
 * Load the first assets of the album as cover candidates.
 *
 * @returns Nothing
 */
async function loadCandidates(): Promise<void> {
    if (!props.albumId) {
        assets.value = []
        return
    }
    loading.value = true
    error.value = null
    try {
        const page = await listAssets(props.albumId)
        assets.value = page.items.slice(0, CANDIDATE_LIMIT)
    } catch (caught) {
        assets.value = []
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * Apply the cover choice and close the dialog.
 *
 * @param seq Asset sequence, or null to restore the automatic cover
 * @returns Nothing
 */
async function choose(seq: number | null): Promise<void> {
    if (saving.value || !props.albumId) {
        return
    }
    saving.value = true
    error.value = null
    try {
        const album = await setAlbumCover(props.albumId, seq)
        emit('updated', album)
        emit('close')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        saving.value = false
    }
}

watch(
    () => [props.open, props.albumId] as const,
    ([open]) => {
        if (!open) {
            saving.value = false
            error.value = null
            return
        }
        void loadCandidates()
    },
    { immediate: true },
)
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('cover.title')"
        :ok-text="t('common.close')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="saving"
        @confirm="emit('close')"
        @cancel="emit('close')"
    >
        <div class="cover-picker">
            <div class="cover-picker__actions">
                <PxButton :disabled="saving" @click="choose(null)">
                    {{ t('cover.auto') }}
                </PxButton>
            </div>

            <p v-if="loading" class="cover-picker__hint" role="status">
                {{ t('common.loading') }}
            </p>
            <div v-else-if="assets.length > 0" v-px-scrollbar class="cover-picker__grid">
                <PxButton
                    v-for="(asset, index) in assets"
                    :key="asset.id"
                    class="cover-tile"
                    type="text"
                    :disabled="saving"
                    :aria-label="t('cover.useAsset', { index: index + 1 })"
                    @click="choose(asset.seq)"
                >
                    <img
                        v-if="asset.thumbUrl"
                        class="cover-tile__img"
                        :src="asset.thumbUrl"
                        alt=""
                        loading="lazy"
                        draggable="false"
                    />
                    <span v-else class="cover-tile__placeholder" aria-hidden="true"></span>
                </PxButton>
            </div>
            <PxEmpty v-else :description="t('common.empty')" />

            <p v-if="error" class="cover-picker__error" role="alert">{{ error }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
.cover-picker {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

.cover-picker__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--px-space-8);
}

.cover-picker__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.cover-picker__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.cover-picker__grid {
    display: grid;
    max-height: 52vh;
    gap: var(--px-space-8);
    overflow-y: auto;
    grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
}

.cover-tile {
    position: relative;
    overflow: hidden;
    width: 100%;
    height: auto;
    padding: 0;
    border: 1px solid var(--px-color-border-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    aspect-ratio: 1;
    cursor: pointer;
}

.cover-tile:disabled {
    cursor: progress;
    opacity: 0.6;
}

.cover-tile:hover,
.cover-tile:focus-visible {
    /* AntdvNext hover rules are more specific; keep the native tile look. */
    border: 1px solid var(--px-color-brand);
}

.cover-tile:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.cover-tile__img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
}

.cover-tile__placeholder {
    display: block;
    width: 100%;
    height: 100%;
    background: var(--px-color-bg-2);
}

@media (max-width: 599px) {
    .cover-picker__grid {
        grid-template-columns: repeat(auto-fill, minmax(72px, 1fr));
    }
}
</style>
