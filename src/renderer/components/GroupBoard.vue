<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AssetGroup, AssetSummary } from '../contracts'
import { PxButton, PxDialog, PxEmpty, PxStatePanel } from '../design-system'
import ViewerOverlay from './viewer/ViewerOverlay.vue'
import AssetThumb from './asset-view/AssetThumb.vue'
import {
    cleanupDuplicateGroup,
    listDuplicateGroups,
    listSimilarGroups,
    warmThumbnails,
} from '../util/engine'
import { t } from '../util/i18n'
import { usePreferences } from '../util/preferences'
import { describeIpcError } from '../util/ipc-error'

/** 分组方式：重复项或相似。 */
type Mode = 'duplicates' | 'similar'

/** 一键保留最佳的逐组清理调用。 */
interface KeepBestCall {
    /** 分组内全部资产序号 */
    seqs: number[]
    /** 需要保留的资产序号 */
    keepSeq: number
}

/** 一键保留最佳的汇总方案。 */
interface KeepBestPlan {
    /** 逐组调用清单 */
    calls: KeepBestCall[]
    /** 参与处理的分组数 */
    groups: number
    /** 预计移入回收站的张数 */
    removed: number
}

const props = defineProps<{
    /** 目标相册 ID。 */
    albumId: string
}>()

const emit = defineEmits<{
    changed: []
}>()

const { confirmBeforeDelete } = usePreferences()

/** 当前二级标签；由相册页头的切换器控制。 */
const mode = defineModel<Mode>('mode', { default: 'duplicates' })

const groups = ref<AssetGroup[]>([])
/** 命中分组总数；可能大于当前展示的分组数。 */
const groupTotal = ref(0)
/** 是否因为数量上限只展示了前一部分分组。 */
const truncated = ref(false)
/** 当前渲染的分组数：一次挂 300 组 × 12 张会生成上千个节点。 */
const groupLimit = ref(60)

/** 实际渲染的分组。 */
const visibleGroups = computed<AssetGroup[]>(() => groups.value.slice(0, groupLimit.value))

/** 是否还有未渲染的分组。 */
const hasHiddenGroups = computed<boolean>(() => groups.value.length > groupLimit.value)

/**
 * 继续渲染下一批分组。
 *
 * @returns 无
 */
function showMoreGroups(): void {
    groupLimit.value += 60
}
const keepSeqs = ref<Record<string, number>>({})
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
/** 正在清理的分组键；同一时刻可能有多个分组在处理。 */
const cleaningKeys = ref(new Set<string>())
/** 等待删除确认的分组。 */
const pendingGroup = ref<AssetGroup | null>(null)
/** 一键保留最佳的待确认方案；非空即打开二次确认对话框。 */
const batchPlan = ref<KeepBestPlan | null>(null)
/** 一键保留最佳是否正在执行。 */
const batchRunning = ref(false)
/** 一键保留最佳失败时的错误文案，与加载错误分开以免盖住列表。 */
const batchError = ref<string | null>(null)
/** 缩略图版本号：预热补齐后递增，让失败的瓦片重新取图。 */
const thumbRevision = ref(0)
/** 预热轮次标记，重新加载列表时作废旧轮次，避免继续补已不在列表里的图。 */
let warmToken = 0
/** 大图预览队列：当前分组内的全部资产。 */
const previewItems = ref<AssetSummary[]>([])
/** 大图预览当前下标；null 表示关闭。 */
const previewIndex = ref<number | null>(null)

/**
 * 用查看器打开分组内图片。
 *
 * @param group 当前分组
 * @param asset 被点击的资产
 * @returns 无
 */
function openPreview(group: AssetGroup, asset: AssetSummary): void {
    const index = group.findIndex((item) => item.seq === asset.seq)
    if (index < 0) {
        return
    }
    previewItems.value = [...group]
    previewIndex.value = index
}
/**
 * 加载请求序号。
 *
 * 切换二级标签会连续发起请求，先发出的请求可能后返回；用自增序号标记归属，
 * 只有序号仍是当前值时响应才允许写入状态。
 */
let requestId = 0

/** 待确认分组是否需要按当前偏好弹出确认。 */
const confirmOpen = computed(() => pendingGroup.value !== null)

/** 是否存在多于一张的分组；没有时一键按钮无意义。 */
const hasKeepBest = computed(() => groups.value.some((group) => group.length > 1))

/** 空状态图标随分组方式变化，区分重复项与相似场景。 */
const emptyIcon = computed<'picture' | 'star'>(() =>
    mode.value === 'duplicates' ? 'picture' : 'star',
)

/** 分组键缓存：模板每轮渲染会对同一分组多次取键，按数组身份缓存避免重复 join。 */
const groupKeyCache = new WeakMap<AssetGroup, string>()

/**
 * 分组的稳定键。
 *
 * @param group 资产分组
 * @returns 分组键
 */
function groupKey(group: AssetGroup): string {
    let key = groupKeyCache.get(group)
    if (key === undefined) {
        key = group.map((asset) => String(asset.seq)).join('-')
        groupKeyCache.set(group, key)
    }
    return key
}

/**
 * 分组当前保留的资产序号。
 *
 * @param group 资产分组
 * @returns 保留的序号
 */
function keepSeqOf(group: AssetGroup): number {
    return keepSeqs.value[groupKey(group)] ?? group[0]?.seq ?? 0
}

/**
 * 资产是否为所属分组的保留项。
 *
 * @param group 资产分组
 * @param asset 资产摘要
 * @returns 是否保留
 */
function isKept(group: AssetGroup, asset: AssetSummary): boolean {
    return keepSeqOf(group) === asset.seq
}

/**
 * 选择分组内要保留的资产。
 *
 * @param group 资产分组
 * @param asset 资产摘要
 * @returns 无
 */
function selectKeep(group: AssetGroup, asset: AssetSummary): void {
    keepSeqs.value = { ...keepSeqs.value, [groupKey(group)]: asset.seq }
}

/**
 * 判断资产是否优于当前最佳。
 *
 * 优先级：分辨率（宽乘高）更大 > 文件字节更大 > 入库时间（缺失时退回序号）更晚。
 *
 * @param candidate 候选资产
 * @param current 当前最佳资产
 * @returns 候选是否更优
 */
function isBetter(candidate: AssetSummary, current: AssetSummary): boolean {
    const candidateArea = candidate.width * candidate.height
    const currentArea = current.width * current.height
    if (candidateArea !== currentArea) {
        return candidateArea > currentArea
    }
    if (candidate.size !== current.size) {
        return candidate.size > current.size
    }
    const candidateTime = candidate.addedAt ?? candidate.seq
    const currentTime = current.addedAt ?? current.seq
    if (candidateTime !== currentTime) {
        return candidateTime > currentTime
    }
    // 时间也相同时用序号兜底，保证选择结果稳定。
    return candidate.seq > current.seq
}

/**
 * 在分组内挑出最佳资产。
 *
 * @param group 资产分组
 * @returns 最佳资产；空分组返回 null
 */
function pickBest(group: AssetGroup): AssetSummary | null {
    const [first, ...rest] = group
    if (!first) {
        return null
    }
    let best = first
    for (const asset of rest) {
        if (isBetter(asset, best)) {
            best = asset
        }
    }
    return best
}

/**
 * 汇总一键保留最佳的执行计划。
 *
 * @returns 执行计划；没有可处理的分组时返回 null
 */
function buildKeepBestPlan(): KeepBestPlan | null {
    const calls: KeepBestCall[] = []
    let removed = 0
    for (const group of groups.value) {
        // 单张分组无需清理；正在逐组清理的分组交给原流程收尾，避免重复提交。
        if (group.length < 2 || cleaningKeys.value.has(groupKey(group))) {
            continue
        }
        const best = pickBest(group)
        if (!best) {
            continue
        }
        calls.push({
            seqs: group.map((asset) => asset.seq),
            keepSeq: best.seq,
        })
        removed += group.length - 1
    }
    if (calls.length === 0) {
        return null
    }
    return { calls, groups: calls.length, removed }
}

/**
 * 打开一键保留最佳的二次确认。
 *
 * @returns 无
 */
function requestKeepBest(): void {
    if (batchRunning.value) {
        return
    }
    batchError.value = null
    batchPlan.value = buildKeepBestPlan()
}

/**
 * 逐组执行「保留最佳、其余清理」。
 *
 * 逐组串行调用既有清理接口；任一组失败即停止后续组并保留已完成部分的统计。
 *
 * @returns 无
 */
async function runKeepBest(): Promise<void> {
    const plan = batchPlan.value
    batchPlan.value = null
    if (!plan) {
        return
    }
    // 记录发起时的请求序号，用于判断期间列表是否已被重新加载替换。
    const current = requestId
    batchRunning.value = true
    batchError.value = null
    notice.value = null
    let kept = 0
    let removed = 0
    let failure: string | null = null
    try {
        for (const call of plan.calls) {
            try {
                const result = await cleanupDuplicateGroup(props.albumId, call.seqs, call.keepSeq)
                removed += result.removed
                kept += 1
            } catch (caught) {
                failure = describeIpcError(caught, t('common.error'))
                break
            }
        }
    } finally {
        batchRunning.value = false
    }
    // 列表已另行加载时不再回写，避免覆盖新结果。
    if (current !== requestId) {
        return
    }
    await load()
    batchError.value = failure
    // 一组都没处理成功时只报错误，避免再叠一条「已保留 0 组」的提示。
    notice.value =
        failure !== null && kept === 0 ? null : t('groups.keepBestDone', { kept, removed })
    emit('changed')
}

// 换分组方式后旧的批量方案与瞬时提示都已失效；v-model 直接驱动，不再由宿主调方法。
watch(mode, () => {
    notice.value = null
    pendingGroup.value = null
    batchPlan.value = null
    batchError.value = null
})

/**
 * 读取分组内的缩略图地址。
 *
 * 预热补齐后带上版本参数，浏览器才会重新请求刚生成的缩略图。
 *
 * @param asset 资产摘要
 * @returns 缩略图地址；引擎尚未给出地址时为 null
 */
function thumbSrc(asset: AssetSummary): string | null {
    if (!asset.thumbUrl) {
        return null
    }
    return thumbRevision.value > 0
        ? `${asset.thumbUrl}&v=${String(thumbRevision.value)}`
        : asset.thumbUrl
}

/**
 * 补齐分组内缺失的缩略图。
 *
 * 重复与相似页不走资产网格的视口预热，未就绪的缩略图会一直显示空占位；
 * 这里按批请求预热，每完成一批就递增版本号，让对应瓦片重新取图。
 *
 * @returns 无
 */
async function warmGroupThumbs(): Promise<void> {
    const token = ++warmToken
    const seqs = [...new Set(groups.value.flatMap((group) => group.map((asset) => asset.seq)))]
    // 分组可能很多，单次进页面先补前 240 张；其余等下次切换或重新加载时继续。
    const limit = Math.min(seqs.length, 240)
    let generated = 0
    for (let offset = 0; offset < limit; offset += 40) {
        if (token !== warmToken) {
            return
        }
        try {
            const result = await warmThumbnails(props.albumId, 256, seqs.slice(offset, offset + 40))
            generated += result.queued
        } catch {
            return
        }
        if (generated > 0) {
            thumbRevision.value += 1
        }
    }
}

/**
 * 按当前分组方式加载列表。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    // 先占号再请求：之后每次状态写入都要确认自己仍是最新一次加载。
    const current = ++requestId
    // 列表重建后旧缩略图地址失效，回到不带版本的地址，避免沿用上一轮的补图结果。
    warmToken += 1
    thumbRevision.value = 0
    loading.value = true
    error.value = null
    notice.value = null
    // 列表即将替换，待确认的批量方案不再对应任何现有分组。
    batchPlan.value = null
    try {
        const result =
            mode.value === 'duplicates'
                ? await listDuplicateGroups(props.albumId)
                : await listSimilarGroups(props.albumId)
        // 过期响应直接丢弃，既不覆盖列表，也不改动保留项与提示。
        if (current !== requestId) {
            return
        }
        groups.value = result.items
        groupTotal.value = result.total ?? result.items.length
        truncated.value = result.truncated === true
        groupLimit.value = 60
        const nextKeep: Record<string, number> = {}
        for (const group of result.items) {
            const first = group[0]
            if (first) {
                nextKeep[groupKey(group)] = first.seq
            }
        }
        keepSeqs.value = nextKeep
        void warmGroupThumbs()
    } catch (caught) {
        // 过期请求的错误同样丢弃，避免旧失败盖住新列表。
        if (current !== requestId) {
            return
        }
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        // 只有最新请求负责收尾 loading，过期请求不得提前结束新请求的加载态。
        if (current === requestId) {
            loading.value = false
        }
    }
}

/**
 * 清理分组前按偏好询问确认。
 *
 * @param group 资产分组
 * @returns 无
 */
function requestCleanup(group: AssetGroup): void {
    if (cleaningKeys.value.has(groupKey(group))) {
        return
    }
    if (!confirmBeforeDelete.value) {
        void cleanup(group)
        return
    }
    pendingGroup.value = group
}

/**
 * 删除分组内除保留项以外的资产。
 *
 * @param group 资产分组
 * @returns 无
 */
async function cleanup(group: AssetGroup): Promise<void> {
    const key = groupKey(group)
    // 记录发起清理时的请求序号，用于判断清理回来时列表是否已被重新加载替换。
    const current = requestId
    cleaningKeys.value = new Set(cleaningKeys.value).add(key)
    error.value = null
    try {
        const result = await cleanupDuplicateGroup(
            props.albumId,
            group.map((asset) => asset.seq),
            keepSeqOf(group),
        )
        // 始终按分组键剔除当前列表项，保证只作用于本条记录而不覆盖其它结果。
        groups.value = groups.value.filter((item) => groupKey(item) !== key)
        // 提示只属于发起清理时的那一份列表，序号已变说明列表另行加载过，不再提示。
        if (current === requestId) {
            notice.value = t('groups.removed', { count: result.removed })
        }
        emit('changed')
    } catch (caught) {
        if (current === requestId) {
            error.value = describeIpcError(caught, t('common.error'))
        }
    } finally {
        const next = new Set(cleaningKeys.value)
        next.delete(key)
        cleaningKeys.value = next
    }
}

/**
 * 确认待处理的清理并关闭对话框。
 *
 * @returns 无
 */
function confirmCleanup(): void {
    const group = pendingGroup.value
    pendingGroup.value = null
    if (group) {
        void cleanup(group)
    }
}

watch(
    () => [props.albumId, mode.value] as const,
    () => {
        void load()
    },
    { immediate: true },
)
</script>

<template>
    <section v-px-scrollbar class="group-board">
        <div v-if="!loading && !error && groups.length > 0" class="group-board__toolbar">
            <PxButton
                size="small"
                :loading="batchRunning"
                :disabled="!hasKeepBest"
                :title="t('groups.keepBestHint')"
                @click="requestKeepBest"
            >
                {{ t('groups.keepBest') }}
            </PxButton>
            <p class="group-board__hint">{{ t('groups.keepBestHint') }}</p>
        </div>

        <p v-if="!loading && !error && truncated" class="group-board__hint" role="status">
            {{ t('groups.truncated', { total: groupTotal, shown: groups.length }) }}
        </p>
        <p v-if="batchError" class="group-board__batch-error" role="alert">{{ batchError }}</p>
        <p v-if="notice" class="group-board__notice" role="status">{{ notice }}</p>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />
        <div v-else-if="groups.length === 0" class="px-empty-fill">
            <PxEmpty :icon="emptyIcon" :description="t('groups.empty')" />
        </div>
        <div v-else class="group-board__list">
            <article
                v-for="group in visibleGroups"
                :key="groupKey(group)"
                class="group-card px-panel"
            >
                <header class="group-card__head">
                    <h3 class="group-card__title">
                        {{ t('groups.count', { count: group.length }) }}
                    </h3>
                    <PxButton
                        size="small"
                        :loading="cleaningKeys.has(groupKey(group))"
                        :disabled="batchRunning"
                        @click="requestCleanup(group)"
                    >
                        {{ t('groups.cleanup') }}
                    </PxButton>
                </header>
                <div class="group-card__items">
                    <div
                        v-for="asset in group"
                        :key="asset.seq"
                        class="group-item"
                        :class="{ 'group-item--kept': isKept(group, asset) }"
                    >
                        <button
                            type="button"
                            class="group-item__thumb"
                            :aria-label="t('groups.openLarge')"
                            @click="openPreview(group, asset)"
                        >
                            <AssetThumb :src="thumbSrc(asset)" :animate="false" contain />
                        </button>
                        <PxButton
                            class="group-item__keep"
                            size="small"
                            block
                            :type="isKept(group, asset) ? 'primary' : 'default'"
                            :aria-pressed="isKept(group, asset)"
                            @click="selectKeep(group, asset)"
                        >
                            {{ t('groups.keep') }}
                        </PxButton>
                    </div>
                </div>
            </article>
            <div v-if="hasHiddenGroups" class="group-board__more">
                <PxButton size="small" @click="showMoreGroups">
                    {{ t('groups.showMore', { count: groups.length - groupLimit }) }}
                </PxButton>
            </div>
        </div>

        <ViewerOverlay
            v-if="previewIndex !== null"
            :items="previewItems"
            :index="previewIndex"
            @update:index="previewIndex = $event"
            @close="previewIndex = null"
        />

        <PxDialog
            :open="confirmOpen"
            :title="t('groups.cleanup')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            @confirm="confirmCleanup"
            @cancel="pendingGroup = null"
        >
            <p class="group-board__confirm">
                {{
                    t('groups.cleanupConfirm', {
                        count: Math.max(0, (pendingGroup?.length ?? 1) - 1),
                    })
                }}
            </p>
        </PxDialog>

        <PxDialog
            :open="batchPlan !== null"
            :title="t('groups.keepBest')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            @confirm="runKeepBest"
            @cancel="batchPlan = null"
        >
            <p class="group-board__confirm">
                {{
                    t('groups.keepBestConfirm', {
                        groups: batchPlan?.groups ?? 0,
                        removed: batchPlan?.removed ?? 0,
                    })
                }}
            </p>
        </PxDialog>
    </section>
</template>

<style scoped>
.group-board {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-page-gutter);
    overflow-y: auto;
}

/* 二级标签：沿用一级页签的下划线指示，仅用描边与明度差分层。 */
.group-board__modes {
    display: flex;
    gap: var(--px-space-4);
    border-bottom: 1px solid var(--px-color-border-subtle);
}

.group-board__mode {
    position: relative;
    padding: var(--px-space-8) var(--px-space-12);
    border: 0;
    background: transparent;
    color: var(--px-color-text-2);
    font-family: inherit;
    font-size: var(--px-font-size-14);
    cursor: pointer;
    transition: color var(--px-motion-fast);
}

.group-board__mode:hover {
    color: var(--px-color-text-1);
}

/* 指示条默认透明，选中后由品牌色填充，不使用投影。 */
.group-board__mode::after {
    position: absolute;
    right: var(--px-space-12);
    bottom: -1px;
    left: var(--px-space-12);
    height: 2px;
    background: transparent;
    content: '';
    transition: background var(--px-motion-fast);
}

.group-board__mode--active,
.group-board__mode--active:hover {
    color: var(--px-color-brand);
}

.group-board__mode--active::after {
    background: var(--px-color-brand);
}

.group-board__mode:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

.group-board__toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-12);
}

.group-board__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.group-board__batch-error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.group-board__notice {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.group-board__more {
    display: flex;
    justify-content: center;
    padding: var(--px-space-12) 0;
}

.group-board__confirm {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

/* 分组列表：每组一行，缩略图横向排列，信息密度优先。 */
.group-board__list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.group-card {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
}

.group-card__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.group-card__title {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-weight: 500;
}

.group-card__items {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.group-item {
    display: flex;
    width: 104px;
    flex: 0 0 104px;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: var(--px-space-2);
    border: 1px solid transparent;
    border-radius: var(--px-radius-12);
}

.group-item--kept {
    border-color: var(--px-color-brand);
}

/* 对比重复项时保留完整画面，用 contain 而不是裁切；3:4 贴近竖图长边。 */
.group-item__thumb {
    position: relative;
    width: 100%;
    overflow: hidden;
    aspect-ratio: 3 / 4;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-3);
    cursor: zoom-in;
    transition: border-color var(--px-motion-fast) var(--px-ease-standard);
}

.group-item__thumb:hover,
.group-item__thumb:focus-visible {
    border-color: var(--px-color-brand);
    outline: none;
}

@media (max-width: 599px) {
    .group-board {
        padding: var(--px-space-12);
    }

    /* 窄屏只留按钮，说明文字靠 title 提示，避免挤压工具栏。 */
    .group-board__hint {
        display: none;
    }
}
</style>
