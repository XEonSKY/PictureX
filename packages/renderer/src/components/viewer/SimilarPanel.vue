<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { AssetSummary } from '@picturex/contracts'
import { PxButton } from '@picturex/ui'
import { findSimilarAssets } from '../../lib/engine'
import { t } from '../../lib/i18n'

/** 单次检索的返回条数上限。 */
const SIMILAR_LIMIT = 24

/** 组件属性。 */
const props = defineProps<{
    /** 相册 ID。 */
    albumId: string
    /** 作为检索基准的资产序号。 */
    seq: number
    /** 抽屉是否打开；关闭时不发请求并丢弃在途结果。 */
    open: boolean
}>()

const emit = defineEmits<{
    /** 用户点选某张相似图片，由查看器负责切换当前资产。 */
    select: [asset: AssetSummary]
}>()

/** 当前检索结果，按相似度从高到低。 */
const items = ref<AssetSummary[]>([])
/** 资产 ID 到相似度分数的映射，键为资产序号字符串。 */
const scores = ref<Record<string, number>>({})
/** 空结果原因：ok 正常、no-index 相册没索引、not-indexed 这张图没向量。 */
const reason = ref<'ok' | 'no-index' | 'not-indexed'>('ok')
/** 是否正在检索。 */
const loading = ref(false)
/** 失败原因；为空表示没有错误。 */
const error = ref<string | null>(null)

/**
 * 请求序号：抽屉关闭、切换资产或组件卸载都会自增，
 * 慢请求返回时序号已经过期，结果直接丢弃，不会覆盖新资产的结果。
 */
let loadToken = 0

/** 检索是否已有结果；加载中与失败态都不展示网格。 */
const hasItems = computed(() => items.value.length > 0)

/** 按引擎给出的原因区分三种空态文案，避免把"没索引"误报成"没有相似图片"。 */
const emptyText = computed(() => {
    if (reason.value === 'no-index') {
        return t('similar.noIndex')
    }
    if (reason.value === 'not-indexed') {
        return t('similar.notIndexed')
    }
    return t('similar.empty')
})

/**
 * 取资产的缩略图地址：优先 256 档，缺失时回落单档地址。
 *
 * @param asset 相似资产摘要
 * @returns 缩略图地址，两档都缺失时为 null
 */
function thumbOf(asset: AssetSummary): string | null {
    return asset.thumbUrls?.[256] ?? asset.thumbUrl
}

/**
 * 读取资产在本次检索中的相似度百分比。
 *
 * @param asset 相似资产摘要
 * @returns 0–100 的整数百分比，契约未给出分数时为 null
 */
function scoreOf(asset: AssetSummary): number | null {
    const score = scores.value[String(asset.seq)]
    if (typeof score !== 'number' || !Number.isFinite(score)) {
        return null
    }
    return Math.round(Math.min(1, Math.max(0, score)) * 100)
}

/**
 * 按当前资产检索相似图片；过期结果一律丢弃。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    if (!props.open) {
        return
    }
    const token = ++loadToken
    loading.value = true
    error.value = null
    try {
        const result = await findSimilarAssets(props.albumId, props.seq, SIMILAR_LIMIT)
        if (token !== loadToken) {
            return
        }
        items.value = result.items
        scores.value = result.scores
        reason.value = result.reason
    } catch (caught) {
        if (token !== loadToken) {
            return
        }
        error.value = caught instanceof Error && caught.message ? caught.message : t('common.error')
    } finally {
        if (token === loadToken) {
            loading.value = false
        }
    }
}

/**
 * 丢弃在途请求并清空上一次的结果。
 *
 * @returns 无
 */
function reset(): void {
    loadToken += 1
    items.value = []
    scores.value = {}
    reason.value = 'ok'
    error.value = null
    loading.value = false
}

watch(
    () => [props.open, props.albumId, props.seq] as const,
    ([open]) => {
        if (!open) {
            reset()
            return
        }
        void load()
    },
    { immediate: true },
)

onBeforeUnmount(() => {
    // 卸载后回来的响应不再写入任何状态。
    loadToken += 1
})
</script>

<template>
    <section v-px-scrollbar class="similar-panel">
        <header class="similar-panel__head">
            <h2 class="similar-panel__title">{{ t('similar.title') }}</h2>
            <p class="similar-panel__hint">{{ t('similar.hint') }}</p>
        </header>

        <p v-if="loading" class="similar-panel__status" role="status">
            {{ t('similar.loading') }}
        </p>
        <p
            v-else-if="error"
            class="similar-panel__status similar-panel__status--error"
            role="alert"
        >
            {{ t('similar.failed', { reason: error }) }}
        </p>
        <p v-else-if="!hasItems" class="similar-panel__empty">{{ emptyText }}</p>
        <template v-else>
            <p class="similar-panel__count">
                {{ t('similar.count', { count: items.length }) }}
            </p>
            <ul class="similar-panel__grid">
                <li v-for="asset in items" :key="asset.id" class="similar-panel__cell">
                    <PxButton
                        class="similar-panel__tile"
                        type="text"
                        :aria-label="asset.filename"
                        @click="emit('select', asset)"
                    >
                        <span class="similar-panel__shot">
                            <img
                                v-if="thumbOf(asset)"
                                class="similar-panel__thumb"
                                :src="thumbOf(asset) ?? ''"
                                alt=""
                                loading="lazy"
                                decoding="async"
                                draggable="false"
                            />
                            <span
                                v-if="scoreOf(asset) !== null"
                                class="similar-panel__badge"
                                aria-hidden="true"
                            >
                                {{ scoreOf(asset) }}%
                            </span>
                        </span>
                        <span class="similar-panel__name">{{ asset.filename || '—' }}</span>
                    </PxButton>
                </li>
            </ul>
        </template>
    </section>
</template>

<style scoped>
.similar-panel {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    overflow-y: auto;
    color: var(--px-color-media-ink-1);
}

.similar-panel__head {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

.similar-panel__title {
    margin: 0;
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-16);
    font-weight: 600;
}

.similar-panel__hint {
    margin: 0;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: 1.5;
}

.similar-panel__count {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.similar-panel__status,
.similar-panel__empty {
    margin: 0;
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.similar-panel__status--error {
    color: var(--px-color-danger-fg);
}

.similar-panel__grid {
    display: grid;
    margin: 0;
    padding: 0;
    gap: var(--px-space-8);
    grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
    list-style: none;
}

.similar-panel__cell {
    min-width: 0;
}

.similar-panel__tile {
    display: flex;
    width: 100%;
    height: auto;
    flex-direction: column;
    align-items: stretch;
    gap: var(--px-space-4);
    padding: var(--px-space-4);
    border: 1px solid transparent;
    border-radius: var(--px-radius-12);
    background: var(--px-color-media-fill) !important;
    color: var(--px-color-media-ink-1) !important;
    line-height: 1.2;
    text-align: start;
}

.similar-panel__tile:hover {
    border: 1px solid var(--px-color-media-line-strong) !important;
    background: var(--px-color-media-fill-hover) !important;
    color: var(--px-color-text-on-accent) !important;
}

.similar-panel__shot {
    position: relative;
    display: block;
    width: 100%;
    overflow: hidden;
    aspect-ratio: 1;
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill-strong);
}

.similar-panel__thumb {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
}

.similar-panel__badge {
    position: absolute;
    right: var(--px-space-4);
    bottom: var(--px-space-4);
    padding: 0 var(--px-space-4);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-panel-soft);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    backdrop-filter: blur(var(--px-media-blur-thin));
}

.similar-panel__name {
    display: block;
    overflow: hidden;
    padding-inline: var(--px-space-4);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

@media (max-width: 599px) {
    .similar-panel {
        padding: var(--px-space-12);
    }
}
</style>
