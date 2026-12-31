<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { UgoiraMeta, UgoiraResult } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import { convertUgoira, getUgoiraMeta } from '../api/pixiv'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** Pixiv 插画 ID */
        illustId: string
        /** 是否处于激活状态；关闭查看器或切走后为 false */
        active?: boolean
        /** 转换期间展示的封面地址 */
        coverUrl?: string | null
        /** 作品标题，用于图片替代文本 */
        label?: string
    }>(),
    { active: true, coverUrl: null, label: '' },
)

const meta = ref<UgoiraMeta | null>(null)
const result = ref<UgoiraResult | null>(null)
const error = ref<string | null>(null)

/** 当前加载序号；递增即让旧请求的回包失效，关闭或切作品时无需等待网络。 */
let runToken = 0

/** 元数据会话缓存：同一作品重复打开不再请求上游。 */
const metaCache = new Map<string, Promise<UgoiraMeta>>()
/** 元数据缓存上限：长时间浏览大量动图作品时防止 Promise 无界累积。 */
const metaCacheLimit = 64

/** 进行中的转换：同一作品重复打开复用同一请求，避免后台重复转码。 */
const pendingConversions = new Map<string, Promise<UgoiraResult>>()

/**
 * 发起或复用一次转换请求。
 *
 * @param illustId 插画 ID
 * @returns 转换结果
 */
function shareConversion(illustId: string): Promise<UgoiraResult> {
    const existing = pendingConversions.get(illustId)
    if (existing) {
        return existing
    }
    const next = convertUgoira(illustId)
    pendingConversions.set(illustId, next)
    void next
        .finally(() => {
            if (pendingConversions.get(illustId) === next) {
                pendingConversions.delete(illustId)
            }
        })
        .catch(() => {
            // 失败由调用方处理，这里只负责清理进行中标记。
        })
    return next
}

/**
 * 读取元数据；失败不阻塞播放，只影响帧数与时长的展示。
 *
 * @param token 发起时的加载序号
 * @param illustId 插画 ID
 * @returns 无
 */
async function loadMeta(token: number, illustId: string): Promise<void> {
    try {
        let pending = metaCache.get(illustId)
        if (!pending) {
            pending = getUgoiraMeta(illustId)
            metaCache.set(illustId, pending)
            while (metaCache.size > metaCacheLimit) {
                const oldest = metaCache.keys().next().value
                if (oldest === undefined) {
                    break
                }
                metaCache.delete(oldest)
            }
            void pending.catch(() => {
                if (metaCache.get(illustId) === pending) {
                    metaCache.delete(illustId)
                }
            })
        }
        const next = await pending
        if (token === runToken) {
            meta.value = next
        }
    } catch {
        // 元数据只是装饰：转换成功时仍能播放，转换失败时由转换错误给出提示。
    }
}

/**
 * 自动读取元数据并开始转换。
 *
 * 先展示封面与骨架，命中缓存时首帧很快出现；关闭或切换作品通过序号让旧回包失效。
 *
 * @param token 发起时的加载序号
 * @param illustId 插画 ID
 * @returns 无
 */
async function startConversion(token: number, illustId: string): Promise<void> {
    try {
        const next = await shareConversion(illustId)
        if (token !== runToken) {
            return
        }
        result.value = next
        error.value = null
    } catch (caught) {
        if (token !== runToken) {
            return
        }
        error.value = describeIpcError(caught, t('common.error'))
    }
}

/**
 * 重置状态并按当前作品重新开始。
 *
 * @returns 无
 */
function start(): void {
    runToken += 1
    const token = runToken
    meta.value = null
    result.value = null
    error.value = null
    const illustId = props.illustId
    if (!props.active || !illustId) {
        return
    }
    void loadMeta(token, illustId)
    void startConversion(token, illustId)
}

/**
 * 失败后重试：丢弃元数据缓存并重新开始。
 *
 * @returns 无
 */
function retry(): void {
    metaCache.delete(props.illustId)
    start()
}

/** 帧数：优先用元数据，缓存命中时回落到转换结果。 */
const frameCount = computed<number>(() => meta.value?.frameCount ?? result.value?.frameCount ?? 0)
/** 时长：优先用元数据，缓存命中时回落到转换结果。 */
const durationMs = computed<number>(() => meta.value?.durationMs ?? result.value?.durationMs ?? 0)
/** 无障碍标题。 */
const label = computed<string>(() => props.label || t('pixiv.ugoira'))

/**
 * 格式化时长。
 *
 * @param value 毫秒
 * @returns 形如 1.2s 的文案
 */
function formatDuration(value: number): string {
    return `${(value / 1000).toFixed(1)}s`
}

watch(
    () => [props.active, props.illustId] as const,
    () => {
        start()
    },
    { immediate: true },
)

onBeforeUnmount(() => {
    // 递增序号让仍在进行的回包彻底失效，晚到的结果不会写到已卸载的组件上。
    runToken += 1
})
</script>

<template>
    <div class="ugoira">
        <figure v-if="result && props.active" class="ugoira__stage">
            <img class="ugoira__image" :src="result.url" :alt="label" draggable="false" />
            <figcaption class="ugoira__meta">
                <span>{{ t('pixiv.ugoira') }} &middot; {{ frameCount }}</span>
                <span>{{ formatDuration(durationMs) }}</span>
            </figcaption>
        </figure>

        <div v-else-if="error && props.active" class="ugoira__fallback" role="alert">
            <img
                v-if="props.coverUrl"
                class="ugoira__cover"
                :src="props.coverUrl"
                alt=""
                draggable="false"
            />
            <div class="ugoira__panel">
                <p class="ugoira__error">{{ t('pixiv.ugoira.failed') }}</p>
                <p class="ugoira__detail">{{ error }}</p>
                <PxButton type="primary" size="small" @click.stop="retry">
                    {{ t('common.retry') }}
                </PxButton>
            </div>
        </div>

        <div
            v-else-if="props.active && props.illustId"
            class="ugoira__pending"
            role="status"
            :aria-label="t('pixiv.ugoira.converting')"
        >
            <img
                v-if="props.coverUrl"
                class="ugoira__cover ugoira__cover--pending"
                :src="props.coverUrl"
                alt=""
                draggable="false"
            />
            <span v-else class="ugoira__skeleton" aria-hidden="true"></span>
            <span class="ugoira__progress" aria-hidden="true"></span>
            <span class="ugoira__hint">{{ t('pixiv.ugoira.converting') }}</span>
            <span v-if="meta" class="ugoira__meta">
                <span>{{ t('pixiv.ugoira') }} &middot; {{ meta.frameCount }}</span>
                <span>{{ formatDuration(meta.durationMs) }}</span>
            </span>
        </div>
    </div>
</template>

<style scoped>
.ugoira {
    position: relative;
    display: flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    min-height: 0;
}

.ugoira__stage {
    display: flex;
    max-width: 100%;
    max-height: 100%;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-8);
    margin: 0;
}

.ugoira__image {
    display: block;
    width: auto;
    max-width: 100%;
    height: auto;
    max-height: calc(100vh - var(--px-space-40) - var(--px-space-40));
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    object-fit: contain;
    user-select: none;
}

.ugoira__meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.ugoira__pending,
.ugoira__fallback {
    position: relative;
    display: flex;
    width: min(100%, 720px);
    max-height: 100%;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-12);
}

.ugoira__cover {
    display: block;
    width: auto;
    max-width: 100%;
    height: auto;
    max-height: calc(100vh - var(--px-space-40) - var(--px-space-40));
    border-radius: var(--px-radius-8);
    object-fit: contain;
}

.ugoira__cover--pending {
    opacity: 0.55;
}

.ugoira__skeleton {
    width: 200px;
    height: 150px;
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-line-strong);
    animation: ugoira-pulse var(--px-motion-slow) var(--px-ease-standard) infinite alternate;
}

.ugoira__progress {
    position: relative;
    display: block;
    overflow: hidden;
    width: min(240px, 60%);
    height: 4px;
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-line-strong);
}

.ugoira__progress::after {
    position: absolute;
    width: 40%;
    height: 100%;
    background: var(--px-color-brand);
    border-radius: inherit;
    animation: ugoira-progress var(--px-motion-slow) var(--px-ease-standard) infinite;
    content: '';
    inset-block: 0;
    inset-inline-start: -40%;
}

.ugoira__hint {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.ugoira__fallback .ugoira__panel {
    position: absolute;
    display: flex;
    max-width: min(360px, calc(100% - var(--px-space-32)));
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-16);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-panel-strong);
    text-align: center;
}

.ugoira__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: 600;
}

.ugoira__detail {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    word-break: break-word;
}

@keyframes ugoira-pulse {
    from {
        opacity: 0.4;
    }

    to {
        opacity: 0.9;
    }
}

@keyframes ugoira-progress {
    from {
        inset-inline-start: -40%;
    }

    to {
        inset-inline-start: 100%;
    }
}

@media (prefers-reduced-motion: reduce) {
    .ugoira__skeleton,
    .ugoira__progress::after {
        animation: none;
    }
}
</style>
