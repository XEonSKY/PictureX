<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import type { PixivOverview } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import { getSettings, saveSettings } from '../../util/api/settings'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/**
 * Pixiv 同步状态卡片。
 *
 * 展示本地作品资料的后台同步进度：已关联作品数 / 本地作品总数、待同步数量与当前状态，
 * 并提供暂停 / 继续后台同步。初始数据取数据总览，运行期间由引擎的 pixiv.sync 事件实时推进。
 */
const props = defineProps<{
    /** 在线能力：未登录时队列不会继续同步 */
    configured: boolean
    /** 数据总览；尚未读取完成时为 null */
    overview: PixivOverview | null
    /** 总览是否仍在读取 */
    loading: boolean
}>()

/** 引擎同步事件推送的最新快照；null 表示沿用总览初始值。 */
const live = ref<{
    total: number
    linked: number
    pending: number
    failed: number
    active: boolean
    paused: boolean
} | null>(null)

/** 后台同步是否被用户暂停。 */
const paused = ref(false)
/** 暂停 / 继续请求进行中。 */
const togglingPause = ref(false)
/** 暂停切换失败文案。 */
const pauseError = ref('')

/** 是否处于可见状态；隐藏时忽略事件并在重新激活时读取最新状态。 */
let isActive = true
let unsubscribe: (() => void) | null = null

/** 本地作品总数。 */
const total = computed<number>(() => {
    if (live.value !== null) {
        return Math.max(live.value.total, live.value.linked + live.value.pending)
    }
    return props.overview?.sync.total ?? 0
})

/** 已缓存的本地 Pixiv 作品数。 */
const linked = computed<number>(() => live.value?.linked ?? props.overview?.sync.linked ?? 0)

/** 本地待同步作品数。 */
const pending = computed<number>(() => live.value?.pending ?? props.overview?.sync.pending ?? 0)

/** 最近一次同步失败、等待重试的作品数。 */
const failed = computed<number>(() => live.value?.failed ?? props.overview?.sync.failed ?? 0)

/** 进度百分比：0–100。 */
const percent = computed<number>(() => {
    if (total.value <= 0) {
        return 0
    }
    return Math.min(100, Math.max(0, Math.round((linked.value / total.value) * 100)))
})

/** 同步是否正在执行。 */
const active = computed<boolean>(() => live.value?.active === true)

/** 卡片状态键：读取中 / 同步中 / 待同步 / 部分失败 / 已暂停 / 未登录 / 空库 / 已完成。 */
type SyncState =
    'loading' | 'syncing' | 'pending' | 'retrying' | 'paused' | 'login' | 'empty' | 'done'

const syncState = computed<SyncState>(() => {
    if (props.loading && props.overview === null) {
        return 'loading'
    }
    if (paused.value && pending.value > 0) {
        return 'paused'
    }
    if (active.value) {
        return 'syncing'
    }
    if (pending.value > 0) {
        if (!props.configured) {
            return 'login'
        }
        return failed.value > 0 ? 'retrying' : 'pending'
    }
    if (total.value <= 0) {
        return 'empty'
    }
    return 'done'
})

/** 状态文案。 */
const stateLabel = computed<string>(() => {
    switch (syncState.value) {
        case 'loading':
            return t('pixiv.syncCard.loadingState')
        case 'syncing':
            return t('pixiv.syncCard.syncing')
        case 'pending':
            return t('pixiv.syncCard.pending')
        case 'retrying':
            return t('pixiv.syncCard.retrying')
        case 'paused':
            return t('pixiv.syncCard.paused')
        case 'login':
            return t('pixiv.syncCard.loginState')
        case 'empty':
            return t('pixiv.syncCard.empty')
        default:
            return t('pixiv.syncCard.done')
    }
})

/** 进度主文案：已关联 / 本地作品总数。 */
const progressText = computed<string>(() =>
    t('pixiv.syncCard.linked', { linked: linked.value, total: total.value }),
)

/** 底部说明文案：按状态解释接下来会发生什么。 */
const hintText = computed<string>(() => {
    switch (syncState.value) {
        case 'loading':
            return t('pixiv.syncCard.loadingHint')
        case 'syncing':
        case 'pending':
            return t('pixiv.syncCard.remaining', { count: pending.value })
        case 'retrying':
            return t('pixiv.syncCard.failedHint', {
                count: failed.value,
                pending: pending.value,
            })
        case 'paused':
            return t('pixiv.syncCard.pausedHint', { count: pending.value })
        case 'login':
            return t('pixiv.syncCard.loginHint')
        case 'empty':
            return t('pixiv.syncCard.emptyHint')
        default:
            return t('pixiv.syncCard.doneHint')
    }
})

/**
 * 读取已保存的暂停状态。
 *
 * @returns 无
 */
async function loadPaused(): Promise<void> {
    try {
        const settings = await getSettings()
        paused.value = settings.pixivSyncPaused
    } catch {
        // 读取失败保持未暂停展示，等下一次引擎事件或用户操作纠正。
    }
}

/**
 * 切换后台同步的暂停状态并保存设置。
 *
 * @returns 无
 */
async function togglePause(): Promise<void> {
    if (togglingPause.value) {
        return
    }
    togglingPause.value = true
    pauseError.value = ''
    try {
        const current = await getSettings()
        const saved = await saveSettings({
            ...current,
            pixivSyncPaused: !paused.value,
        })
        paused.value = saved.pixivSyncPaused
    } catch (caught) {
        pauseError.value = describeIpcError(caught, t('pixiv.syncCard.pauseFailed'))
    } finally {
        togglingPause.value = false
    }
}

/**
 * 处理引擎事件：只关心同步进度快照。
 *
 * @param event 引擎事件
 * @returns 无
 */
function onEngineEvent(event: { type: string }): void {
    if (!isActive || event.type !== 'pixiv.sync') {
        return
    }
    const syncEvent = event as unknown as {
        total: number
        linked: number
        pending: number
        failed?: number
        active: boolean
        paused: boolean
    }
    paused.value = syncEvent.paused
    live.value = {
        total: syncEvent.total,
        linked: syncEvent.linked,
        pending: syncEvent.pending,
        failed: typeof syncEvent.failed === 'number' ? syncEvent.failed : 0,
        active: syncEvent.active,
        paused: syncEvent.paused,
    }
}

// 总览刷新时以新的基线重置实时快照，避免旧事件把计数钉死。
watch(
    () => props.overview,
    () => {
        live.value = null
    },
)

onMounted(() => {
    void loadPaused()
    unsubscribe = window.picturex?.engine?.onEvent(onEngineEvent) ?? null
})

onDeactivated(() => {
    isActive = false
})

onActivated(() => {
    isActive = true
    void loadPaused()
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
})
</script>

<template>
    <section class="pixiv-sync-card" role="status" :aria-label="t('pixiv.syncCard.title')">
        <div class="pixiv-sync-card__head">
            <span class="pixiv-sync-card__title">
                <PxIcon
                    class="pixiv-sync-card__icon"
                    :class="{ 'pixiv-sync-card__icon--spinning': active && !paused }"
                    name="refresh"
                    :size="16"
                />
                {{ t('pixiv.syncCard.title') }}
            </span>
            <span class="pixiv-sync-card__head-actions">
                <span
                    class="pixiv-sync-card__state"
                    :class="'pixiv-sync-card__state--' + syncState"
                >
                    {{ stateLabel }}
                </span>
                <PxButton
                    v-if="props.configured && pending > 0"
                    size="small"
                    :loading="togglingPause"
                    @click="togglePause"
                >
                    {{ paused ? t('pixiv.syncCard.resume') : t('pixiv.syncCard.pause') }}
                </PxButton>
            </span>
        </div>

        <div
            class="pixiv-sync-card__track"
            role="progressbar"
            aria-valuemin="0"
            :aria-valuemax="Math.max(1, total)"
            :aria-valuenow="linked"
            :aria-valuetext="progressText"
        >
            <span
                class="pixiv-sync-card__fill"
                :class="{
                    'pixiv-sync-card__fill--indeterminate': active && !paused && total <= 0,
                    'pixiv-sync-card__fill--paused': paused,
                }"
                :style="{ width: percent + '%' }"
            ></span>
        </div>

        <div class="pixiv-sync-card__meta">
            <span class="pixiv-sync-card__count">{{ progressText }}</span>
            <span class="pixiv-sync-card__percent px-num">{{ percent }}%</span>
        </div>
        <p class="pixiv-sync-card__hint">{{ hintText }}</p>
        <p v-if="pauseError" class="pixiv-sync-card__error" role="alert">{{ pauseError }}</p>
    </section>
</template>

<style scoped>
.pixiv-sync-card {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
}

.pixiv-sync-card__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
}

.pixiv-sync-card__head-actions {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-8);
}

.pixiv-sync-card__title {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

.pixiv-sync-card__icon {
    color: var(--px-color-pixiv-brand);
}

.pixiv-sync-card__icon--spinning {
    animation: pixiv-sync-card-spin 1.1s linear infinite;
}

.pixiv-sync-card__state {
    flex: 0 0 auto;
    padding: 2px var(--px-space-8);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
}

.pixiv-sync-card__state--syncing,
.pixiv-sync-card__state--pending {
    background: color-mix(in srgb, var(--px-color-pixiv-brand) 12%, transparent);
    color: var(--px-color-pixiv-brand);
}

.pixiv-sync-card__state--paused,
.pixiv-sync-card__state--retrying {
    background: color-mix(in srgb, var(--px-color-warning-fg) 14%, transparent);
    color: var(--px-color-warning-fg);
}

.pixiv-sync-card__state--done {
    background: color-mix(in srgb, var(--px-color-success-fg) 12%, transparent);
    color: var(--px-color-success-fg);
}

.pixiv-sync-card__state--login {
    background: color-mix(in srgb, var(--px-color-warning-fg) 14%, transparent);
    color: var(--px-color-warning-fg);
}

.pixiv-sync-card__track {
    position: relative;
    height: 8px;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.pixiv-sync-card__fill {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: linear-gradient(
        90deg,
        var(--px-color-pixiv-brand),
        color-mix(in srgb, var(--px-color-brand) 60%, var(--px-color-pixiv-brand))
    );
    transition: width var(--px-motion-base) var(--px-ease-emphasized);
}

.pixiv-sync-card__fill--paused {
    background: var(--px-color-text-3);
}

.pixiv-sync-card__fill--indeterminate {
    width: 35%;
    animation: pixiv-sync-card-indeterminate 1.2s var(--px-ease-standard) infinite;
}

.pixiv-sync-card__meta {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--px-space-12);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-sync-card__count {
    color: var(--px-color-text-2);
}

.pixiv-sync-card__percent {
    color: var(--px-color-text-1);
    font-weight: var(--px-font-weight-medium);
}

.pixiv-sync-card__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-sync-card__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

@keyframes pixiv-sync-card-spin {
    to {
        transform: rotate(360deg);
    }
}

@keyframes pixiv-sync-card-indeterminate {
    from {
        transform: translateX(-100%);
    }

    to {
        transform: translateX(300%);
    }
}

@media (prefers-reduced-motion: reduce) {
    .pixiv-sync-card__icon--spinning,
    .pixiv-sync-card__fill--indeterminate {
        animation: none;
    }

    .pixiv-sync-card__fill {
        transition: none;
    }
}
</style>
