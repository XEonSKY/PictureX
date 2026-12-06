<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { UpdateStatus } from '@picturex/contracts'
import { PxButton, PxIcon, PxIconButton } from '@picturex/ui'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'

const status = ref<UpdateStatus | null>(null)
const checking = ref(false)
const installing = ref(false)
const error = ref<string | null>(null)
let unsubscribe: (() => void) | null = null

const canInstall = computed(() => status.value?.phase === 'ready')

const statusText = computed(() => {
    const current = status.value
    if (!current) {
        return t('update.idle')
    }
    switch (current.phase) {
        case 'idle':
            return current.version
                ? t('update.available', { version: current.version })
                : t('update.idle')
        case 'checking':
            return current.version
                ? t('update.available', { version: current.version })
                : t('update.checking')
        case 'downloading':
            if (current.percent === null) {
                return current.version
                    ? t('update.available', { version: current.version })
                    : t('update.checking')
            }
            return t('update.downloading', { percent: current.percent })
        case 'ready':
            return t('update.downloaded')
        case 'up-to-date':
            return t('update.upToDate')
        case 'error':
        case 'unsupported':
            return t('update.error')
        default:
            return t('update.idle')
    }
})

/**
 * Load the current update status and subscribe to changes.
 *
 * @returns Nothing
 */
async function load(): Promise<void> {
    try {
        status.value = await window.picturex.updates.getStatus()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    }
}

/**
 * Trigger a manual update check.
 *
 * @returns Nothing
 */
async function check(): Promise<void> {
    if (checking.value) {
        return
    }
    checking.value = true
    error.value = null
    try {
        status.value = await window.picturex.updates.check()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        checking.value = false
    }
}

/**
 * Install the downloaded update.
 *
 * @returns Nothing
 */
async function install(): Promise<void> {
    if (installing.value) {
        return
    }
    installing.value = true
    error.value = null
    try {
        await window.picturex.updates.install()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        installing.value = false
    }
}

onMounted(() => {
    void load()
    unsubscribe = window.picturex.updates.onStatus((next) => {
        status.value = next
    })
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
})
</script>

<template>
    <section class="update px-panel">
        <header class="update__header">
            <h2 class="update__title">{{ t('update.title') }}</h2>
            <span class="update__status">{{ statusText }}</span>
        </header>

        <p v-if="error" class="update__error" role="alert">{{ error }}</p>

        <div class="update__actions">
            <PxIconButton :label="t('update.check')" :loading="checking" @click="check">
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
            <PxButton v-if="canInstall" type="primary" :loading="installing" @click="install">
                {{ t('update.install') }}
            </PxButton>
        </div>
    </section>
</template>

<style scoped>
.update__header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.update__title {
    margin: 0;
    font-size: var(--px-font-size-16);
    font-weight: 500;
}

.update__status {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.update__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.update__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--px-space-8);
}

@media (max-width: 599px) {
    .update {
        padding: var(--px-space-8);
    }
}
</style>
