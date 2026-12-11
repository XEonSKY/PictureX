<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { UpdateStatus } from '@picturex/contracts'
import { PxButton, PxIcon, PxIconButton, PxSelect } from '@xeonsky/app-ui'
import { getSettings, saveSettings } from '../lib/engine'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'

const status = ref<UpdateStatus | null>(null)
const checking = ref(false)
const installing = ref(false)
const error = ref<string | null>(null)
let unsubscribe: (() => void) | null = null

/** 更新通道：正式版只收正式版，预发行版同时接受 rc/beta。 */
const channel = ref<'stable' | 'prerelease'>('stable')
/** 通道切换中。 */
const switching = ref(false)

/** 通道选项。 */
const channelOptions = computed(() => [
    { label: t('update.channel.stable'), value: 'stable' },
    { label: t('update.channel.prerelease'), value: 'prerelease' },
])

/**
 * 切换更新通道：先落设置再重新检查，避免状态与设置不一致。
 *
 * @param value 目标通道
 * @returns 无
 */
async function onChannelChange(value: string): Promise<void> {
    const next = value === 'prerelease' ? 'prerelease' : 'stable'
    if (next === channel.value || switching.value) {
        return
    }
    switching.value = true
    error.value = null
    try {
        await saveSettings({ ...(await getSettings()), updateChannel: next })
        channel.value = next
        await check()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        switching.value = false
    }
}

/** 只有通过发布者签名校验的已下载安装包才显示「安装」。 */
const canInstall = computed(() => status.value?.phase === 'ready' && status.value.signatureVerified)

/** 未签名发行版：给出官方发布页，由用户手动下载确认。 */
const canDownload = computed(
    () =>
        status.value?.phase === 'ready' &&
        !status.value.signatureVerified &&
        status.value.releaseUrl !== null,
)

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
            return current.signatureVerified
                ? t('update.downloaded')
                : t('update.manual', { version: current.version ?? '' })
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
    try {
        channel.value = (await getSettings()).updateChannel
    } catch {
        // 设置读不到时保持默认通道，不影响检查更新。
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
 * 安装已下载并通过校验的更新。
 *
 * @returns 无
 */
async function install(): Promise<void> {
    if (installing.value) {
        return
    }
    installing.value = true
    error.value = null
    try {
        const started = await window.picturex.updates.install()
        if (!started) {
            error.value = t('update.ready.notVerified')
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        installing.value = false
    }
}

/**
 * 打开官方发布页手动下载（未签名发行版专用）。
 *
 * @returns 无
 */
async function openReleasePage(): Promise<void> {
    const url = status.value?.releaseUrl
    if (!url) {
        return
    }
    error.value = null
    try {
        await window.picturex.app.openExternal(url)
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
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

        <div class="update__channel">
            <span class="update__channel-label">{{ t('update.channel.label') }}</span>
            <PxSelect
                :model-value="channel"
                :options="channelOptions"
                :max-width="180"
                :disabled="switching"
                @update:model-value="onChannelChange"
            />
        </div>

        <div class="update__actions">
            <PxIconButton :label="t('update.check')" :loading="checking" @click="check">
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
            <PxButton v-if="canInstall" type="primary" :loading="installing" @click="install">
                {{ t('update.install') }}
            </PxButton>
            <PxButton v-else-if="canDownload" type="primary" @click="openReleasePage">
                {{ t('update.ready.download') }}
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

.update__channel {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.update__channel-label {
    color: var(--px-color-text-3);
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
