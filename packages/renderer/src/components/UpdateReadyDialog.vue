<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { UpdateStatus, UpdatePhase } from '@picturex/contracts'
import { PxDialog, PxButton } from '@xeonsky/app-ui'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'

/**
 * 更新就绪提示。
 *
 * 已配置发布者签名、且安装包通过摘要校验时，主进程广播 `ready`，这里用自绘
 * 对话框请用户显式确认安装；未签名发行版不会自动下载，同一个对话框改为展示
 * 版本、来源与 SHA-512，并提供手动下载入口，避免静默执行第三方产物。
 */

/** 当前更新状态。 */
const status = ref<UpdateStatus | null>(null)
/** 已经选择「稍后」的版本。 */
let dismissedVersion: string | null = null
/** 是否正在触发安装。 */
const installing = ref(false)
/** 安装或打开下载地址失败时的提示。 */
const error = ref<string | null>(null)
/** 事件退订函数。 */
let unsubscribe: (() => void) | null = null
/** 主进程给出的校验失败原因；非空时在对话框里提示。 */
const statusError = computed<string>(() => status.value?.error ?? '')

/** 待处理的版本号。 */
const version = computed<string>(() => status.value?.version ?? '')

/** 是否处于「已下载待安装」阶段；其余阶段不弹窗（错误在设置页展示）。 */
const promptPhase = computed<UpdatePhase | null>(() =>
    status.value?.phase === 'ready' ? 'ready' : null,
)

/** 安装包是否已通过发布者签名校验。 */
const signed = computed<boolean>(() => status.value?.signatureVerified === true)

/** 是否需要由用户到浏览器手动下载。 */
const manualDownload = computed<boolean>(
    () => !signed.value && typeof status.value?.releaseUrl === 'string',
)

/** 是否展示对话框。 */
const open = computed<boolean>(
    () => promptPhase.value !== null && version.value !== '' && version.value !== dismissedVersion,
)

/** 展示用的安装包体积。 */
const sizeText = computed<string>(() => {
    const size = status.value?.packageSize ?? 0
    return size > 0 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : ''
})

/** 展示用的安装包摘要。 */
const shaText = computed<string>(() => status.value?.packageSha512 ?? '')

/**
 * 读取当前更新状态。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    try {
        status.value = await window.picturex.updates.getStatus()
    } catch {
        // 状态读取失败时保持关闭，下一次状态广播仍可弹出。
    }
}

/**
 * 处理主进程推送的更新状态。
 *
 * @param next 新状态
 * @returns 无
 */
function onStatus(next: UpdateStatus): void {
    status.value = next
}

/**
 * 用户确认安装。
 *
 * @returns 无
 */
async function confirm(): Promise<void> {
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
 * 打开官方 Release 下载地址。
 *
 * @returns 无
 */
async function download(): Promise<void> {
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

/**
 * 用户选择稍后：本次运行不再提示同一版本。
 *
 * @returns 无
 */
function later(): void {
    dismissedVersion = version.value
}

/**
 * 关闭时统一按「稍后」处理，避免同一版本反复弹窗。
 *
 * @param value 目标开关状态
 * @returns 无
 */
function onOpenChange(value: boolean): void {
    if (!value) {
        later()
    }
}

onMounted(() => {
    void load()
    unsubscribe = window.picturex.updates.onStatus(onStatus)
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
})
</script>

<template>
    <PxDialog
        :open="open"
        :title="signed ? t('update.ready.title') : t('update.ready.manualTitle')"
        :ok-text="signed ? t('update.install') : t('common.close')"
        :cancel-text="t('update.ready.later')"
        :confirm-loading="installing"
        :error="error ?? statusError"
        @update:open="onOpenChange"
        @confirm="signed ? confirm() : later()"
        @cancel="later"
    >
        <div class="update-ready">
            <p class="update-ready__body">
                {{
                    signed
                        ? t('update.ready.body', { version })
                        : t('update.ready.manualBody', { version })
                }}
            </p>
            <dl class="update-ready__meta">
                <dt>{{ t('update.ready.version') }}</dt>
                <dd>{{ version }}</dd>
                <dt v-if="sizeText">{{ t('update.ready.size') }}</dt>
                <dd v-if="sizeText">{{ sizeText }}</dd>
                <dt>{{ t('update.ready.source') }}</dt>
                <dd class="update-ready__sha">
                    {{ signed ? t('update.ready.sourceSigned') : t('update.ready.sourceManual') }}
                </dd>
                <dt v-if="shaText">{{ t('update.ready.sha512') }}</dt>
                <dd v-if="shaText" class="update-ready__sha">{{ shaText }}</dd>
            </dl>
            <PxButton v-if="manualDownload" class="update-ready__download" @click="download">
                {{ t('update.ready.download') }}
            </PxButton>
        </div>
    </PxDialog>
</template>

<style scoped>
.update-ready {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.update-ready__body {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-normal);
}

.update-ready__meta {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: var(--px-space-4) var(--px-space-12);
    margin: 0;
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.update-ready__meta dt {
    color: var(--px-color-text-3);
}

.update-ready__meta dd {
    margin: 0;
    color: var(--px-color-text-1);
    overflow-wrap: anywhere;
}

.update-ready__sha {
    font-variant-numeric: tabular-nums;
    word-break: break-all;
}

.update-ready__download {
    align-self: flex-start;
}
</style>
