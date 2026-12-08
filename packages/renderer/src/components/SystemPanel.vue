<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { SystemInfo } from '@picturex/contracts'
import { PxIcon, PxIconButton, PxStatePanel } from '@xeonsky/app-ui'
import { getSystemInfo } from '../lib/engine'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'

const info = ref<SystemInfo | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)

/**
 * Load system information.
 *
 * @returns Nothing
 */
async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        info.value = await getSystemInfo()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

onMounted(() => {
    void load()
})
</script>

<template>
    <section class="system px-panel">
        <header class="system__header">
            <h2 class="system__title">{{ t('system.title') }}</h2>
            <PxIconButton :label="t('common.refresh')" :loading="loading" @click="load">
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
        </header>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel v-else-if="loading && !info" tone="loading" :title="t('common.loading')" />
        <dl v-else-if="info" class="system__list">
            <div class="system__row">
                <dt class="system__label">{{ t('system.version') }}</dt>
                <dd class="system__value">{{ info.version }}</dd>
            </div>
            <div class="system__row">
                <dt class="system__label">{{ t('system.dataDir') }}</dt>
                <dd class="system__value">
                    <code class="system__code">{{ info.dataDir }}</code>
                </dd>
            </div>
            <div class="system__row">
                <dt class="system__label">{{ t('system.dbPath') }}</dt>
                <dd class="system__value">
                    <code class="system__code">{{ info.dbPath }}</code>
                </dd>
            </div>
            <div class="system__row">
                <dt class="system__label">{{ t('system.platform') }}</dt>
                <dd class="system__value">{{ info.platform }}</dd>
            </div>
            <div class="system__row">
                <dt class="system__label">{{ t('system.node') }}</dt>
                <dd class="system__value">{{ info.node }}</dd>
            </div>
        </dl>
    </section>
</template>

<style scoped>
.system__header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.system__title {
    margin: 0;
    font-size: var(--px-font-size-16);
    font-weight: 500;
}

.system__list {
    display: flex;
    margin: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

.system__row {
    display: grid;
    min-width: 0;
    grid-template-columns: minmax(80px, 120px) minmax(0, 1fr);
    gap: var(--px-space-12);
}

.system__label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.system__value {
    min-width: 0;
    margin: 0;
    font-size: var(--px-font-size-14);
    overflow-wrap: anywhere;
}

.system__code {
    padding: var(--px-space-2) var(--px-space-4);
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-2);
    font-size: var(--px-font-size-12);
    overflow-wrap: anywhere;
    word-break: break-word;
}

@media (max-width: 599px) {
    .system {
        padding: var(--px-space-12);
    }

    .system__row {
        grid-template-columns: minmax(0, 1fr);
        gap: var(--px-space-2);
    }
}

@media (min-width: 840px) {
    .system {
        padding-inline: var(--px-space-24);
    }
}
</style>
