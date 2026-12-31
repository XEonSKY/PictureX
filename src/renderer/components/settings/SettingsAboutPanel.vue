<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { Settings, UpdatePhase, UpdateStatus } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'
import { requestView } from '../../util/navigation'
import { useUpdateInstallAction } from '../../util/update-install-action'
import logoUrl from '../../assets/logo.svg'

/** 组件属性：关于分区。 */
const props = defineProps<{
    /** 应用版本号。 */
    version: string
    /** 运行架构（如 x64 / arm64）。 */
    arch: string
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向设置页回传字段补丁。 */
const emit = defineEmits<{
    /** 设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 更新状态。 */
const status = ref<UpdateStatus | null>(null)
/** 手动检查中。 */
const checking = ref(false)
/** 安装（重启）中。 */
const installing = ref(false)
/** 操作错误提示。 */
const error = ref<string | null>(null)
/** 状态订阅释放函数。 */
let unsubscribe: (() => void) | null = null

/** 自动更新开关双向绑定。 */
const autoUpdateEnabled = computed({
    get: () => props.settings.autoUpdate,
    set: (value: boolean) => {
        emit('change', { autoUpdate: value })
    },
})

/** 提前预览最新版（预发行通道）开关双向绑定。 */
const previewEnabled = computed({
    get: () => props.settings.updateChannel === 'prerelease',
    set: (value: boolean) => {
        emit('change', { updateChannel: value ? 'prerelease' : 'stable' })
    },
})

/** 当前展示版本号：优先使用引擎上报的版本。 */
const currentVersion = computed<string>(() => props.version || status.value?.currentVersion || '')

/** 待更新目标版本；与当前版本相同时不显示箭头。 */
const targetVersion = computed<string>(() => {
    const available = status.value?.version ?? ''
    return available !== '' && available !== currentVersion.value ? available : ''
})

/** 版本行：版本号、可更新目标与架构。 */
const versionText = computed<string>(() => {
    const target = targetVersion.value === '' ? '' : ` → ${targetVersion.value}`
    const arch = props.arch === '' ? '' : ` (${props.arch})`
    return `${t('about.versionLabel')} ${currentVersion.value}${target}${arch}`
})

/** 根据阶段返回状态图标名。 */
const statusIcon = computed<'check' | 'refresh' | 'warning' | 'info'>(() => {
    const phase: UpdatePhase = status.value?.phase ?? 'idle'
    if (phase === 'ready' || phase === 'up-to-date') {
        return 'check'
    }
    if (phase === 'checking' || phase === 'downloading' || phase === 'verifying') {
        return 'refresh'
    }
    if (phase === 'error') {
        return 'warning'
    }
    return 'info'
})

/** 状态主文案。 */
const statusTitle = computed<string>(() => {
    const current = status.value
    if (current === null) {
        return t('about.status.idle')
    }
    switch (current.phase) {
        case 'ready':
            return t('about.status.restart')
        case 'up-to-date':
            return t('about.status.upToDate')
        case 'checking':
            return t('about.status.checking')
        case 'downloading':
        case 'verifying':
            return t('about.status.available')
        case 'error':
            return t('about.status.failed')
        case 'unsupported':
            return t('about.status.unsupported')
        default:
            return t('about.status.idle')
    }
})

/** 是否已下载就绪、可重启安装。 */
const canRestart = computed<boolean>(() => status.value?.phase === 'ready')

/** 主按钮是否处于进行中。 */
const actionBusy = computed<boolean>(
    () =>
        installing.value ||
        checking.value ||
        status.value?.phase === 'checking' ||
        status.value?.phase === 'downloading' ||
        status.value?.phase === 'verifying',
)

/** 主按钮是否禁用。 */
const actionDisabled = computed<boolean>(
    () => status.value?.phase === 'unsupported' && !checking.value,
)

/** 下载进度的两位百分比读数；未知时按 0 展示。 */
const updatePercentText = computed<string>(() => {
    const raw = status.value?.percent
    const value =
        raw === null || raw === undefined || !Number.isFinite(raw)
            ? 0
            : Math.min(100, Math.max(0, Math.round(raw)))
    return String(value).padStart(2, '0')
})

/** 主按钮文案：更新中 (00%) / 重启 / 检查更新。 */
const actionLabel = computed<string>(() => {
    if (installing.value) {
        return t('about.action.restarting')
    }
    if (status.value?.phase === 'downloading' || status.value?.phase === 'verifying') {
        return t('about.action.updatingProgress', { percent: updatePercentText.value })
    }
    if (checking.value || status.value?.phase === 'checking') {
        return t('about.action.checking')
    }
    if (canRestart.value) {
        return t('about.action.restart')
    }
    return t('about.action.check')
})

/** 详细错误文案：优先用户动作错误，其次主进程上报错误。 */
const errorText = computed<string>(
    () => error.value ?? (status.value?.phase === 'error' ? status.value.error : null) ?? '',
)

/** 安装动作：与其它入口共用守卫。 */
const install = useUpdateInstallAction({ busy: installing, error })

/**
 * 读取当前更新状态。
 *
 * @returns 无
 */
async function loadStatus(): Promise<void> {
    try {
        status.value = await window.picturex.updates.getStatus()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    }
}

/**
 * 主按钮动作：已就绪时重启安装，否则检查更新。
 *
 * @returns 无
 */
async function onPrimaryAction(): Promise<void> {
    if (actionBusy.value || actionDisabled.value) {
        return
    }
    if (canRestart.value) {
        await install()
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
 * 用系统浏览器打开外部链接。
 *
 * @param url 链接地址
 * @returns 无
 */
function openExternal(url: string): void {
    void window.picturex.app.openExternal(url).catch((caught: unknown) => {
        error.value = describeIpcError(caught, t('common.error'))
    })
}

onMounted(() => {
    void loadStatus()
    unsubscribe = window.picturex.updates.onStatus((next) => {
        status.value = next
        error.value = null
    })
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
})
</script>

<template>
    <div class="about">
        <section class="about__card px-panel">
            <div class="about__head">
                <img class="about__logo" :src="logoUrl" alt="" draggable="false" />
                <h2 class="about__name">PictureX</h2>
            </div>

            <div class="about__status-row">
                <div class="about__status">
                    <span
                        class="about__status-icon"
                        :class="`about__status-icon--${statusIcon}`"
                        aria-hidden="true"
                    >
                        <PxIcon :name="statusIcon" :size="14" />
                    </span>
                    <div class="about__status-text">
                        <p class="about__status-title">{{ statusTitle }}</p>
                        <p class="about__status-meta">{{ versionText }}</p>
                    </div>
                </div>
                <PxButton
                    class="about__action"
                    :type="canRestart ? 'primary' : 'default'"
                    :loading="actionBusy"
                    :disabled="actionDisabled"
                    @click="onPrimaryAction"
                >
                    {{ actionLabel }}
                </PxButton>
            </div>

            <p v-if="errorText" class="about__error" role="alert">{{ errorText }}</p>

            <div class="about__options">
                <div class="about__option">
                    <div class="about__option-text">
                        <p class="about__option-label">{{ t('about.autoUpdate') }}</p>
                        <p class="about__option-hint">{{ t('about.autoUpdateHint') }}</p>
                    </div>
                    <PxSwitch v-model="autoUpdateEnabled" :aria-label="t('about.autoUpdate')" />
                </div>
                <div class="about__option">
                    <div class="about__option-text">
                        <p class="about__option-label">{{ t('about.previewBuilds') }}</p>
                        <p class="about__option-hint">{{ t('about.previewBuildsHint') }}</p>
                    </div>
                    <PxSwitch v-model="previewEnabled" :aria-label="t('about.previewBuilds')" />
                </div>
            </div>
        </section>

        <footer class="about__footer">
            <p class="about__footer-line">
                {{ t('about.basedOnPrefix') }}
                <button
                    type="button"
                    class="about__link"
                    @click="openExternal('https://www.electronjs.org/')"
                >
                    {{ t('about.electron') }}
                </button>
                {{ t('about.basedOnMiddle') }}
                <button type="button" class="about__link" @click="requestView('license')">
                    {{ t('about.openSource') }}
                </button>
                {{ t('about.basedOnSuffix') }}
            </p>
            <p class="about__footer-line about__footer-line--row">
                <span>PictureX</span>
                <span class="about__footer-sep" aria-hidden="true">·</span>
                <span>
                    {{ t('about.copyrightPrefix') }}
                    <button
                        type="button"
                        class="about__link"
                        @click="
                            openExternal(
                                'https://github.com/XEonSKY/PictureX?tab=Apache-2.0-1-ov-file#Apache-2.0-1-ov-file',
                            )
                        "
                    >
                        {{ t('about.apacheLicense') }}
                    </button>
                    {{ t('about.copyrightSuffix') }}
                </span>
            </p>
        </footer>
    </div>
</template>

<style scoped>
.about {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-16);
}

.about__card {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-16);
    padding: var(--px-space-24);
    border-radius: var(--px-radius-16);
}

.about__head {
    display: flex;
    align-items: center;
    gap: var(--px-space-16);
}

.about__logo {
    width: 48px;
    height: 48px;
    flex: 0 0 48px;
    border-radius: var(--px-radius-12);
}

.about__name {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
    line-height: var(--px-line-height-tight);
}

.about__status-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-16);
    flex-wrap: nowrap;
}

.about__status {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: var(--px-space-12);
}

.about__status-icon {
    display: inline-flex;
    width: 24px;
    height: 24px;
    flex: 0 0 24px;
    align-items: center;
    justify-content: center;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-3);
    color: var(--px-color-text-2);
}

.about__status-icon--check {
    background: color-mix(in srgb, var(--px-color-success) 16%, transparent);
    color: var(--px-color-success-fg);
}

.about__status-icon--refresh {
    color: var(--px-color-brand);
}

.about__status-icon--warning {
    background: color-mix(in srgb, var(--px-color-danger) 16%, transparent);
    color: var(--px-color-danger-fg);
}

.about__status-text {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.about__status-title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
}

.about__status-meta {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.about__action {
    flex: 0 0 auto;
    min-width: 96px;
}

.about__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.about__options {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
    padding-block-start: var(--px-space-16);
    border-block-start: 1px solid var(--px-color-border-subtle);
}

.about__option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-16);
}

.about__option-text {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.about__option-label {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
}

.about__option-hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.about__footer {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.about__footer-line {
    margin: 0;
}

/* 产品名与版权信息同行展示。 */
.about__footer-line--row {
    display: flex;
    align-items: center;
    gap: var(--px-space-4);
    flex-wrap: nowrap;
}

.about__footer-sep {
    color: var(--px-color-text-3);
}

.about__link {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-brand);
    cursor: pointer;
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
}

.about__link:hover {
    text-decoration-thickness: 2px;
}

.about__link:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
    border-radius: var(--px-radius-4);
}

@media (max-width: 599px) {
    .about__card {
        padding: var(--px-space-16);
    }
}
</style>
