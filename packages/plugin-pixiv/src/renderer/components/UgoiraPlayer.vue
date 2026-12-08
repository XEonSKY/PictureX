<script setup lang="ts">
import { ref, watch } from 'vue'
import type { UgoiraMeta, UgoiraResult } from '@picturex/contracts'
import { PxButton, PxDialog } from '@xeonsky/app-ui'
import { convertUgoira, getUgoiraMeta } from '../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/** Component props. */
const props = defineProps<{
    /** Pixiv illust id. */
    illustId: string
    /** Dialog visible state. */
    open: boolean
}>()

const emit = defineEmits<{
    close: []
}>()

const meta = ref<UgoiraMeta | null>(null)
const result = ref<UgoiraResult | null>(null)
const loading = ref(false)
const converting = ref(false)
const error = ref<string | null>(null)

/** Token guarding against stale metadata loads. */
let loadToken = 0
/** Token guarding against stale conversions. */
let convertToken = 0

/**
 * Format a duration in milliseconds.
 *
 * @param durationMs Duration in milliseconds
 * @returns Duration label such as 1.2s
 */
function formatDuration(durationMs: number): string {
    return `${(durationMs / 1000).toFixed(1)}s`
}

/**
 * Load ugoira metadata for the current illust.
 *
 * @returns Nothing
 */
async function loadMeta(): Promise<void> {
    const token = ++loadToken
    convertToken += 1
    meta.value = null
    result.value = null
    error.value = null
    converting.value = false
    if (!props.open || !props.illustId) {
        loading.value = false
        return
    }
    loading.value = true
    try {
        const next = await getUgoiraMeta(props.illustId)
        if (token !== loadToken) {
            return
        }
        meta.value = next
    } catch (caught) {
        if (token !== loadToken) {
            return
        }
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        if (token === loadToken) {
            loading.value = false
        }
    }
}

/**
 * Convert the ugoira frames into a playable animation.
 *
 * @returns Nothing
 */
async function convert(): Promise<void> {
    if (!meta.value || converting.value) {
        return
    }
    const token = ++convertToken
    converting.value = true
    error.value = null
    try {
        const next = await convertUgoira(props.illustId)
        if (token !== convertToken) {
            return
        }
        result.value = next
    } catch (caught) {
        if (token !== convertToken) {
            return
        }
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        if (token === convertToken) {
            converting.value = false
        }
    }
}

watch(
    () => [props.open, props.illustId] as const,
    () => {
        void loadMeta()
    },
    { immediate: true },
)
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('pixiv.ugoira')"
        :ok-text="t('common.close')"
        :cancel-text="t('common.cancel')"
        @confirm="emit('close')"
        @cancel="emit('close')"
    >
        <div class="ugoira">
            <p v-if="loading" class="ugoira__hint" role="status">{{ t('common.loading') }}</p>
            <template v-else-if="meta">
                <p class="ugoira__meta">
                    <span>{{ t('pixiv.ugoira') }} &middot; {{ meta.frameCount }}</span>
                    <span>{{ formatDuration(meta.durationMs) }}</span>
                </p>
                <p v-if="error" class="ugoira__error" role="alert">{{ error }}</p>
                <div v-if="!result" class="ugoira__actions">
                    <PxButton
                        type="primary"
                        :loading="converting"
                        :disabled="converting"
                        @click="convert"
                    >
                        {{ t('pixiv.playUgoira') }}
                    </PxButton>
                </div>
                <figure v-else class="ugoira__stage">
                    <img
                        class="ugoira__image"
                        :src="result.url"
                        :alt="t('pixiv.ugoira')"
                        draggable="false"
                    />
                    <figcaption class="ugoira__meta">
                        <span>{{ t('pixiv.ugoira') }} &middot; {{ result.frameCount }}</span>
                        <span>{{ formatDuration(result.durationMs) }}</span>
                    </figcaption>
                </figure>
            </template>
            <p v-else-if="error" class="ugoira__error" role="alert">{{ error }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
.ugoira {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.ugoira__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.ugoira__meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.ugoira__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.ugoira__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.ugoira__stage {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    margin: 0;
}

.ugoira__image {
    display: block;
    width: auto;
    max-width: 100%;
    height: auto;
    max-height: 60vh;
    margin-inline: auto;
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    object-fit: contain;
}

@media (min-width: 840px) {
    .ugoira__image {
        max-height: 70vh;
    }
}
</style>
