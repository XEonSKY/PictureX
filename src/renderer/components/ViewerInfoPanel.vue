<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { AssetInfo } from '../contracts'
import type { PixivViewerPanel } from '../pixiv/module'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxInput from '../design-system/components/PxInput.vue'
import { getAssetInfo, renameAsset } from '../util/engine'
import { formatBytes, formatDateTime } from '../util/format'
import { t } from '../util/i18n'
import { matchedPixivViewerPanels } from '../pixiv/module'
import PanelBoundary from './PanelBoundary.vue'
import ViewerDetailPanel from './viewer/ViewerDetailPanel.vue'
import ViewerDetailSection from './viewer/ViewerDetailSection.vue'
import ViewerHistogram from './viewer/ViewerHistogram.vue'
import type { ViewerInfoPage } from '../util/viewer/info-page'
import ViewerInfoSlider from './viewer/ViewerInfoSlider.vue'
import type { Histogram } from '../util/viewer/histogram'
import { computeHistogramAsync } from '../util/viewer/histogram-client'

/** 本地详情页的页键。 */
const LOCAL_PAGE = 'local'

/** Component props. */
const props = withDefaults(
    defineProps<{
        /** Album identifier. */
        albumId: number
        /** Asset sequence. */
        seq: number
        /** Optional preview image. */
        thumbUrl?: string | null
        /** 资产文件名，用于匹配 Pixiv 扩展页 */
        filename?: string
        /** 资产种类 */
        kind?: string
        /** 期望默认打开的扩展页键；为空时停在本地详情 */
        preferredPage?: string
    }>(),
    { thumbUrl: null, filename: '', kind: undefined, preferredPage: undefined },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 关闭详情面板 */
    close: []
    /** 请求查看器切到本相册里某一分P 的资产 */
    'open-page': [seq: number]
    /** 已请求跳转作者页；宿主查看器据此收起自己 */
    'navigate-author': [authorKey: string]
    /** 已请求跳转标签页；宿主查看器据此收起自己 */
    'navigate-tag': [tag: string]
}>()

/** A flattened metadata entry. */
interface MetaEntry {
    label: string
    value: string
}

const info = ref<AssetInfo | null>(null)
const loading = ref(false)
const error = ref('')

/** 详情面板副标题：优先文件名，尚未读完时显示加载提示。 */
const panelSubtitle = computed<string>(
    () => info.value?.filename ?? (loading.value ? t('common.loading') : ''),
)

/** 重命名弹窗是否可见。 */
const renameOpen = ref(false)

/** 重命名草稿，打开弹窗时回填当前显示名。 */
const renameDraft = ref('')

/** 是否正在提交重命名。 */
const renaming = ref(false)

/** 重命名失败文案。 */
const renameError = ref('')

/** 重命名成功提示，短暂显示后自动收起。 */
const renamedNotice = ref('')

/** 成功提示的收尾定时器。 */
let renamedTimer: number | undefined

/** 重命名输入框，打开弹窗后自动聚焦。 */
const renameInput = ref<InstanceType<typeof PxInput> | null>(null)

/** 内置模块页在滑块里的条目：把面板的多子页摊平成独立页。 */
interface PanelPageOption extends ViewerInfoPage {
    /** 所属内置面板 */
    readonly panel: PixivViewerPanel
    /** 面板内子页键；未声明子页时为 null */
    readonly pageKey: string | null
}

/** 当前资产匹配的 Pixiv 扩展页。 */
const matchedPanels = computed(() =>
    matchedPixivViewerPanels({
        albumId: props.albumId,
        seq: props.seq,
        filename: props.filename,
        kind: props.kind,
    }),
)

/**
 * 无子页面板的模块信息：直接并入本地基础信息页展示，不再单独占一个滑块页。
 *
 * Pixiv 作品信息与本地文件基础信息属于同一张详情卡，合并后切换资产时不丢上下文。
 */
const inlinePanels = computed(() =>
    matchedPanels.value.filter((panel) => (panel.pages?.length ?? 0) === 0),
)

/** 带独立子页的模块页；仅这类面板保留滑块分页。 */
const moduleSubPanels = computed(() =>
    matchedPanels.value.filter((panel) => (panel.pages?.length ?? 0) > 0),
)

/** 内置模块的滑块页：只展开声明了独立子页的面板。 */
const modulePages = computed<PanelPageOption[]>(() =>
    moduleSubPanels.value.flatMap((panel): PanelPageOption[] => {
        const pages = [...(panel.pages ?? [])].sort(
            (left, right) => (left.order ?? 0) - (right.order ?? 0),
        )
        return pages.map((page) => ({
            key: `${panel.key}:${page.key}`,
            label: t(page.labelKey),
            panel,
            pageKey: page.key,
        }))
    }),
)

/** 滑块页：本地详情 + 带独立子页的扩展页。 */
const pageOptions = computed<ViewerInfoPage[]>(() => [
    { key: LOCAL_PAGE, label: t('viewer.info.basic') },
    ...modulePages.value.map((entry) => ({ key: entry.key, label: entry.label })),
])

/** 当前显示的页；每次切换资产都按入口场景重新决定。 */
const page = ref<string>(LOCAL_PAGE)

/** 当前扩展页条目；为空表示本地详情。 */
const activePageEntry = computed<PanelPageOption | null>(
    () => modulePages.value.find((entry) => entry.key === page.value) ?? null,
)

/**
 * 把入口场景给的页键解析成实际滑块页。
 *
 * 允许直接用面板键打开该面板的第一页，也允许指定具体子页键；
 * 对已并入基础信息的无子页面板（如 Pixiv），保持停在本地页并直接展示合并内容。
 * 都匹配不到时停在本地详情。
 *
 * @param preferred 期望打开的页键
 * @returns 实际页键
 */
function resolvePreferredPage(preferred: string | undefined): string {
    if (!preferred) {
        return LOCAL_PAGE
    }
    if (inlinePanels.value.some((panel) => panel.key === preferred)) {
        return LOCAL_PAGE
    }
    if (modulePages.value.some((entry) => entry.key === preferred)) {
        return preferred
    }
    const byPanel = modulePages.value.find((entry) => entry.panel.key === preferred)
    return byPanel?.key ?? LOCAL_PAGE
}

onBeforeUnmount(() => {
    if (renamedTimer !== undefined) {
        window.clearTimeout(renamedTimer)
        renamedTimer = undefined
    }
})

let requestId = 0

/** 媒体类型的中文名；未知类型原样显示。 */
const kindLabel = computed<string>(() => {
    const kind = info.value?.kind ?? ''
    if (kind === 'image') {
        return t('viewer.info.kindImage')
    }
    if (kind === 'video') {
        return t('viewer.info.kindVideo')
    }
    return kind === '' ? '—' : kind
})

const megapixels = computed(() => {
    if (!info.value || info.value.width <= 0 || info.value.height <= 0) {
        return '—'
    }
    return `${((info.value.width * info.value.height) / 1_000_000).toFixed(1)} MP`
})

const aspect = computed(() => {
    if (!info.value || info.value.width <= 0 || info.value.height <= 0) {
        return ''
    }
    return `${(info.value.width / info.value.height).toFixed(2)} : 1`
})

const metaEntries = computed<MetaEntry[]>(() => {
    const output: MetaEntry[] = []
    flattenMeta(info.value?.meta, '', output, 0)
    return output.slice(0, 80)
})

/**
 * Flatten nested metadata into label/value pairs.
 *
 * @param value Raw metadata value
 * @param prefix Current path prefix
 * @param output Collected entries
 * @param depth Current nesting depth
 * @returns Nothing
 */
function flattenMeta(value: unknown, prefix: string, output: MetaEntry[], depth: number): void {
    if (value === null || value === undefined || output.length >= 80) {
        return
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        if (prefix) {
            output.push({ label: prefix, value: String(value) })
        }
        return
    }
    if (Array.isArray(value)) {
        const joined = value
            .filter((item) => typeof item === 'string' || typeof item === 'number')
            .map((item) => String(item))
            .join(', ')
        if (prefix && joined) {
            output.push({ label: prefix, value: joined })
        }
        return
    }
    if (typeof value === 'object' && depth < 4) {
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            // 以下划线开头的键是内部标记（如 _probed），不展示给用户。
            if (key.startsWith('_')) {
                continue
            }
            flattenMeta(child, prefix ? `${prefix}.${key}` : key, output, depth + 1)
        }
    }
}

/**
 * 把毫秒时间戳格式化为详情里的日期时间。
 *
 * @param value 时间戳或 null
 * @returns 本地化日期时间或短横线
 */
function formatTime(value: number | null): string {
    return formatDateTime(value)
}

/**
 * Load the asset information for the current asset.
 *
 * @returns Nothing
 */
async function load(): Promise<void> {
    const id = ++requestId
    loading.value = true
    error.value = ''
    info.value = null
    try {
        const result = await getAssetInfo(props.albumId, props.seq)
        if (id !== requestId) {
            return
        }
        info.value = result
    } catch (cause) {
        if (id !== requestId) {
            return
        }
        error.value = cause instanceof Error && cause.message ? cause.message : t('common.error')
    } finally {
        if (id === requestId) {
            loading.value = false
        }
    }
}

/** 打开重命名弹窗，并回填当前显示名。 */
function openRename(): void {
    if (!info.value) {
        return
    }
    renameDraft.value = info.value.filename
    renameError.value = ''
    renameOpen.value = true
    void nextTick(() => {
        renameInput.value?.focus()
    })
}

/**
 * 提交单图重命名，成功后重新读取资产并就地显示新文件名。
 *
 * 只修改显示名，不做任何磁盘操作。
 *
 * @returns 无
 */
async function submitRename(): Promise<void> {
    const filename = renameDraft.value.trim()
    if (!info.value || renaming.value || !filename) {
        return
    }
    renaming.value = true
    renameError.value = ''
    try {
        const updated = await renameAsset(props.albumId, props.seq, filename)
        renameOpen.value = false
        // 接口返回的就是刷新后的资产摘要，直接就地替换文件名，避免重载造成闪烁。
        if (info.value) {
            info.value = { ...info.value, filename: updated.filename }
        }
        renamedNotice.value = t('assets.renameDone')
        if (renamedTimer !== undefined) {
            window.clearTimeout(renamedTimer)
        }
        renamedTimer = window.setTimeout(() => {
            renamedTimer = undefined
            renamedNotice.value = ''
        }, 2500)
    } catch (cause) {
        renameError.value =
            cause instanceof Error && cause.message ? cause.message : t('common.error')
    } finally {
        renaming.value = false
    }
}

watch(
    [() => props.albumId, () => props.seq, () => props.filename],
    () => {
        void load()
    },
    { immediate: true },
)

// 默认页只在切换资产时决定：指定了扩展页且当前资产匹配时打开该页，否则停在本地详情。
watch(
    [() => props.albumId, () => props.seq, () => props.preferredPage],
    () => {
        page.value = resolvePreferredPage(props.preferredPage)
    },
    { immediate: true },
)

// 扩展页不可用后回到本地详情，避免停在空白面板。
watch(modulePages, (pages) => {
    if (page.value !== LOCAL_PAGE && !pages.some((entry) => entry.key === page.value)) {
        page.value = LOCAL_PAGE
    }
})

/**
 * 滑块切页。
 *
 * @param next 目标页
 * @returns 无
 */
function onPageChange(next: string): void {
    if (next !== LOCAL_PAGE && !modulePages.value.some((entry) => entry.key === next)) {
        return
    }
    page.value = next
}

/** 直方图：由缩略图采样得到，取不到像素时保持 null 不占位。 */
const histogram = ref<Histogram | null>(null)
/** 直方图请求令牌：切图后丢弃上一条迟到的结果，避免把旧图统计写进新图。 */
let histogramToken = 0

/**
 * 采样缩略图并计算直方图。
 *
 * canvas 只画到 256px 内的缩略图，避免解大图；统计交给 Worker，失败时同步回退。
 *
 * @param url 缩略图地址
 * @returns 无
 */
async function loadHistogram(url: string | null): Promise<void> {
    const token = (histogramToken += 1)
    histogram.value = null
    if (!url) {
        return
    }
    const image = new Image()
    image.decoding = 'async'
    image.src = url
    try {
        await image.decode()
        if (token !== histogramToken) {
            return
        }
        const width = Math.min(256, image.naturalWidth)
        const height = Math.min(256, image.naturalHeight)
        if (width === 0 || height === 0) {
            return
        }
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d', { willReadFrequently: true })
        if (!context) {
            return
        }
        context.drawImage(image, 0, 0, width, height)
        const pixels = context.getImageData(0, 0, width, height).data
        const result = await computeHistogramAsync(pixels)
        if (token !== histogramToken) {
            return
        }
        histogram.value = result
    } catch {
        // 跨源或解码失败：直方图分区不出现，其它字段照常显示。
    }
}

watch(
    () => props.thumbUrl,
    (url) => void loadHistogram(url),
    { immediate: true },
)
</script>

<template>
    <ViewerDetailPanel
        media
        :title="t('viewer.info')"
        :subtitle="panelSubtitle"
        :close-label="t('common.close')"
        @close="emit('close')"
    >
        <template #nav>
            <ViewerInfoSlider
                v-if="pageOptions.length > 1"
                class="info-panel__slider"
                :page="page"
                :pages="pageOptions"
                @update:page="onPageChange"
            />
        </template>

        <template #preview>
            <img v-if="props.thumbUrl" class="info-panel__preview" :src="props.thumbUrl" alt="" />
            <div v-else class="info-panel__preview" />
        </template>

        <!-- Pixiv 扩展页：宿主提供设备上下文与通用事件转发，多子页由 Pixiv 面板自己渲染。 -->
        <PanelBoundary
            v-if="activePageEntry"
            :panel-id="activePageEntry.panel.key"
            class="info-panel__module"
        >
            <component
                :is="activePageEntry.panel.component"
                :album-id="props.albumId"
                :seq="props.seq"
                :open="true"
                :page="activePageEntry.pageKey ?? undefined"
                @open-page="emit('open-page', $event)"
                @navigate-author="emit('navigate-author', $event)"
                @navigate-tag="emit('navigate-tag', $event)"
            />
        </PanelBoundary>

        <template v-else>
            <p v-if="error" class="info-panel__status info-panel__status--error" role="alert">
                {{ error }}
            </p>

            <p
                v-if="renamedNotice"
                class="info-panel__status info-panel__status--done"
                role="status"
            >
                {{ renamedNotice }}
            </p>

            <template v-if="info">
                <ViewerDetailSection media :title="t('viewer.info.basic')">
                    <dl class="info-panel__list">
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.filename') }}</dt>
                            <dd class="info-panel__value info-panel__value--file">
                                <span class="info-panel__filename">{{ info.filename }}</span>
                                <PxIconButton
                                    class="info-panel__rename"
                                    size="small"
                                    type="text"
                                    :label="t('assets.rename')"
                                    @click="openRename"
                                >
                                    <PxIcon name="edit" :size="14" />
                                </PxIconButton>
                            </dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.format') }}</dt>
                            <dd class="info-panel__value">
                                {{ info.ext.toUpperCase() }} · {{ info.mime }}
                            </dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.kind') }}</dt>
                            <dd class="info-panel__value">{{ kindLabel }}</dd>
                        </div>
                        <div v-if="info.colorSpace" class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.colorSpace') }}</dt>
                            <dd class="info-panel__value">{{ info.colorSpace }}</dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.dimensions') }}</dt>
                            <dd class="info-panel__value px-numeric">
                                {{ info.width }} × {{ info.height }}
                                <span v-if="aspect" class="info-panel__muted">({{ aspect }})</span>
                            </dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.megapixels') }}</dt>
                            <dd class="info-panel__value px-numeric">{{ megapixels }}</dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.size') }}</dt>
                            <dd class="info-panel__value">{{ formatBytes(info.size) }}</dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.taken') }}</dt>
                            <dd class="info-panel__value">{{ formatTime(info.takenAt) }}</dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.added') }}</dt>
                            <dd class="info-panel__value">{{ formatTime(info.addedAt) }}</dd>
                        </div>
                    </dl>
                </ViewerDetailSection>

                <!-- Pixiv 等无独立子页的模块信息与基础信息合并展示。 -->
                <PanelBoundary
                    v-for="panel in inlinePanels"
                    :key="panel.key"
                    :panel-id="panel.key"
                    class="info-panel__module info-panel__module--inline"
                >
                    <component
                        :is="panel.component"
                        :album-id="props.albumId"
                        :seq="props.seq"
                        :open="true"
                        @open-page="emit('open-page', $event)"
                        @navigate-author="emit('navigate-author', $event)"
                        @navigate-tag="emit('navigate-tag', $event)"
                    />
                </PanelBoundary>

                <ViewerDetailSection media :title="t('viewer.info.identity')">
                    <dl class="info-panel__list">
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.id') }}</dt>
                            <dd class="info-panel__value info-panel__value--mono">{{ info.id }}</dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.album') }}</dt>
                            <dd class="info-panel__value info-panel__value--mono">
                                {{ info.albumId }}
                            </dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.seq') }}</dt>
                            <dd class="info-panel__value info-panel__value--mono">
                                {{ info.seq }}
                            </dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.hash') }}</dt>
                            <dd class="info-panel__value info-panel__value--mono">
                                {{ info.sha256 ?? '—' }}
                            </dd>
                        </div>
                        <div class="info-panel__row">
                            <dt class="info-panel__label">{{ t('viewer.info.phash') }}</dt>
                            <dd class="info-panel__value info-panel__value--mono">
                                {{ info.phash ?? '—' }}
                            </dd>
                        </div>
                    </dl>
                </ViewerDetailSection>

                <ViewerDetailSection media :title="t('viewer.info.meta')">
                    <dl v-if="metaEntries.length > 0" class="info-panel__list">
                        <div
                            v-for="entry in metaEntries"
                            :key="entry.label"
                            class="info-panel__row"
                        >
                            <dt class="info-panel__label">{{ entry.label }}</dt>
                            <dd class="info-panel__value">{{ entry.value }}</dd>
                        </div>
                    </dl>
                    <p v-else class="info-panel__status">{{ t('viewer.info.noMeta') }}</p>
                </ViewerDetailSection>
            </template>
        </template>

        <ViewerDetailSection v-if="histogram" media :title="t('viewer.info.histogram')">
            <ViewerHistogram media :histogram="histogram" :label="t('viewer.info.histogram')" />
        </ViewerDetailSection>

        <PxDialog
            :open="renameOpen"
            :title="t('assets.renameTitle')"
            :ok-text="t('assets.rename')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="renaming"
            tone="media"
            @confirm="submitRename"
            @cancel="renameOpen = false"
        >
            <div class="rename" @keydown.enter.prevent="submitRename">
                <p class="rename__hint">{{ t('assets.renameHint') }}</p>
                <PxInput
                    ref="renameInput"
                    v-model="renameDraft"
                    :placeholder="t('viewer.info.filename')"
                    :disabled="renaming"
                />
                <p v-if="renameError" class="rename__error" role="alert">{{ renameError }}</p>
            </div>
        </PxDialog>
    </ViewerDetailPanel>
</template>

<style scoped>
/*
 * 面板配色跟随查看器：查看器本身是压暗 + 模糊的沉浸舞台，
 * 详情因此只用 media 组 token（白色前景 + 玻璃底板），与胶囊、抽屉同一套材质，
 * 不再提供独立的明暗切换——切换会与身后的照片和沉浸光感打架。
 */
.info-panel__slider {
    flex: 0 0 auto;
}

/* 模块页内嵌面板：面板自带内边距，这里只负责撑满剩余高度。 */
.info-panel__module {
    flex: 1;
    min-height: 0;
    padding: 0;
}

/* 并入基础信息页的模块内容按自身高度排布，不再抢占整块滚动区。 */
.info-panel__module--inline {
    flex: 0 0 auto;
}

.info-panel__preview {
    width: 72px;
    height: 72px;
    flex: 0 0 auto;
    overflow: hidden;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-fill);
    object-fit: cover;
}

.info-panel__status {
    margin: 0;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-media-line-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-media-fill);
    color: var(--px-detail-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.info-panel__status--error {
    color: var(--px-color-danger-on-media);
}

.info-panel__status--done {
    color: var(--px-color-success-fg);
}

.info-panel__list {
    display: flex;
    margin: 0;
    flex-direction: column;
}

/* 字段行：固定标签列 + 自适应值列，长文本可换行，行间用发丝线分隔。 */
.info-panel__row {
    display: grid;
    grid-template-columns: 84px minmax(0, 1fr);
    align-items: start;
    gap: var(--px-space-12);
    padding-block: 7px;
    border-bottom: 1px solid var(--px-color-media-line-subtle);
}

.info-panel__row:last-child {
    border-bottom: 0;
    padding-block-end: 0;
}

.info-panel__row:first-child {
    padding-block-start: 0;
}

.info-panel__label {
    min-width: 0;
    color: var(--px-detail-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
}

.info-panel__value {
    min-width: 0;
    margin: 0;
    color: var(--px-detail-ink-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    overflow-wrap: anywhere;
}

.info-panel__value--mono {
    font-family: ui-monospace, monospace;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    user-select: text;
    -webkit-user-select: text;
}

.info-panel__muted {
    color: var(--px-detail-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

/* 文件名行：名称过长时省略，重命名按钮固定在右侧。 */
.info-panel__value--file {
    display: flex;
    align-items: center;
    gap: var(--px-space-4);
}

.info-panel__filename {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.info-panel__rename {
    display: inline-flex;
    width: 28px;
    height: 28px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: var(--px-radius-8);
    color: var(--px-detail-ink-2);
}

.info-panel__rename:hover,
.info-panel__rename:focus-visible {
    color: var(--px-detail-ink-1);
}

.info-panel__rename:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

/* 重命名弹窗内容：纵向表单，扁平描边，无阴影。 */
.rename {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.rename__hint {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

/* 输入框跟着弹窗换到 media 材质：深底 + 发丝描边 + 主文字色。 */
.rename :deep(.ant-input) {
    border: 1px solid var(--px-color-media-line-strong);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
}

.rename :deep(.ant-input::placeholder) {
    color: var(--px-color-media-ink-2);
}

.rename__error {
    margin: 0;
    color: var(--px-color-danger-on-media);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
