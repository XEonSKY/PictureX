<script setup lang="ts">
import { computed, nextTick, onActivated, onMounted, ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import { listLibraryAssets } from '../../util/engine'
import { t } from '../../util/i18n'
import { pickThumbnailSize, pickThumbUrl, useDevicePixelRatio } from '../../util/thumbnail-lod'

/** 每条横滑带最多展示的照片数。 */
const STRIP_LIMIT = 16

const emit = defineEmits<{
    /** 打开一张照片所属的相册并定位到它。 */
    'open-asset': [payload: { albumId: number; seq: number }]
    /** 打开全部媒体。 */
    'open-library': []
}>()

const devicePixelRatio = useDevicePixelRatio()

/** 横滑封面档位：略高于小卡尺寸，兼顾清晰度与请求量。 */
const thumbSize = computed(() => pickThumbnailSize(devicePixelRatio.value, 160))

/** 最近照片，按拍摄或导入时间倒序。 */
const recent = ref<AssetSummary[]>([])
/** 收藏照片，时间同序。 */
const favorites = ref<AssetSummary[]>([])
/** 当前是否正在读取；用于避免重复请求。 */
const loading = ref(false)
/** 请求序号，丢弃过期响应。 */
let requestId = 0

/** 首页内容分区：最近照片与我的收藏。 */
interface DiscoverSection {
    /** 分区键 */
    key: 'recent' | 'favorites'
    /** 分区标题 */
    title: string
    /** 标题图标 */
    icon: 'recent' | 'star-filled'
    /** 该分区的照片 */
    items: AssetSummary[]
}

/** 有内容的分区；空分区整体不渲染。 */
const sections = computed<DiscoverSection[]>(() =>
    [
        {
            key: 'recent' as const,
            title: t('home.recent'),
            icon: 'recent' as const,
            items: recent.value,
        },
        {
            key: 'favorites' as const,
            title: t('home.favorites'),
            icon: 'star-filled' as const,
            items: favorites.value,
        },
    ].filter((section) => section.items.length > 0),
)

/**
 * 读取首页内容分区所需的照片。
 *
 * 两次查询都走全局图库：一次取最近的媒体，一次取最近收藏。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    if (loading.value) {
        pendingRefresh = true
        return
    }
    loading.value = true
    const id = ++requestId
    try {
        const [recentPage, favoritePage] = await Promise.all([
            // 横滑条只展示 16 条，limit 直接收窄，避免整页 200 条的取数与签名开销。
            listLibraryAssets({ limit: STRIP_LIMIT }),
            listLibraryAssets({ favorite: true, limit: STRIP_LIMIT }),
        ])
        if (id !== requestId) {
            return
        }
        recent.value = recentPage.items.slice(0, STRIP_LIMIT)
        favorites.value = favoritePage.items.slice(0, STRIP_LIMIT)
    } catch {
        // 首页分区是增强内容，读取失败时静默留空，不影响相册列表。
    } finally {
        if (id === requestId) {
            loading.value = false
            if (pendingRefresh) {
                pendingRefresh = false
                void load()
            }
        }
    }
}

/** 加载期间收到刷新请求：本轮结束后补跑一次，避免丢弃刷新。 */
let pendingRefresh = false

/**
 * 取当前 DPI 档位的缩略图地址。
 *
 * @param asset 资产摘要
 * @returns 缩略图地址；没有封面时为 null
 */
function thumbSrc(asset: AssetSummary): string | null {
    return pickThumbUrl(asset, thumbSize.value)
}

/** 已解码完成的缩略图：加载后才播放进入动画。 */
const loadedThumbs = ref<Set<string>>(new Set())

/**
 * 标记缩略图解码完成。
 *
 * @param assetId 资产 ID
 * @returns 无
 */
function markThumbLoaded(assetId: string): void {
    if (loadedThumbs.value.has(assetId)) {
        return
    }
    const next = new Set(loadedThumbs.value)
    next.add(assetId)
    loadedThumbs.value = next
}

/**
 * 打开照片所属相册并定位到该照片。
 *
 * @param asset 资产摘要
 * @returns 无
 */
function openAsset(asset: AssetSummary): void {
    emit('open-asset', { albumId: asset.albumId, seq: asset.seq })
}

onMounted(() => {
    void load()
})

onActivated(() => {
    // 从相册详情返回时刷新：刚导入或删除的照片能及时反映到分区。
    void nextTick(load)
})

defineExpose({
    /**
     * 手动刷新两个分区。
     *
     * @returns 无
     */
    refresh: (): void => {
        void load()
    },
})
</script>

<template>
    <section v-if="sections.length > 0" class="discover">
        <div v-for="section in sections" :key="section.key" class="discover__section">
            <header class="discover__head">
                <h2 class="discover__title">
                    <span class="discover__icon">
                        <PxIcon :name="section.icon" :size="16" />
                    </span>
                    {{ section.title }}
                </h2>
                <PxButton type="text" size="small" @click="emit('open-library')">
                    {{ t('home.viewAll') }}
                </PxButton>
            </header>
            <div class="discover__strip" role="list">
                <button
                    v-for="asset in section.items"
                    :key="asset.id"
                    class="discover__tile"
                    type="button"
                    role="listitem"
                    :aria-label="asset.filename || t('common.open')"
                    @click="openAsset(asset)"
                >
                    <img
                        v-if="thumbSrc(asset)"
                        class="discover__image"
                        :class="{ 'discover__image--in': loadedThumbs.has(asset.id) }"
                        :src="thumbSrc(asset) ?? undefined"
                        alt=""
                        loading="lazy"
                        decoding="async"
                        draggable="false"
                        @load="markThumbLoaded(asset.id)"
                    />
                    <span v-else class="discover__empty">
                        <PxIcon :name="asset.kind === 'video' ? 'video' : 'picture'" :size="20" />
                    </span>
                    <span v-if="asset.kind === 'video'" class="discover__badge">
                        <PxIcon name="play" :size="12" />
                    </span>
                </button>
            </div>
        </div>
    </section>
</template>

<style scoped>
.discover {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-16);
    padding: 0 var(--px-page-gutter);
}

.discover__section {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.discover__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.discover__title {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    line-height: 24px;
    font-weight: var(--px-font-weight-medium);
}

.discover__icon {
    display: inline-flex;
    color: var(--px-color-text-2);
}

/* 横滑带：不显示滚动条，靠拖拽与触控板横滑浏览。 */
.discover__strip {
    display: flex;
    gap: var(--px-space-8);
    overflow-x: auto;
    padding-bottom: var(--px-space-4);
    scrollbar-width: none;
}

.discover__strip::-webkit-scrollbar {
    display: none;
}

.discover__tile {
    position: relative;
    flex: 0 0 auto;
    width: 120px;
    height: 120px;
    overflow: hidden;
    padding: 0;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    cursor: pointer;
}

.discover__tile:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.discover__image {
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: transform var(--px-motion-fast) var(--px-ease-standard);
}

/* 解码完成再淡入，避免横向带在滚动时整排刷新闪烁。 */
.discover__image--in {
    opacity: 1;
    animation: discover-image-in var(--px-motion-base) var(--px-ease-emphasized) both;
}

@keyframes discover-image-in {
    from {
        opacity: 0;
        transform: scale(1.02);
    }

    to {
        opacity: 1;
        transform: none;
    }
}

.discover__tile:hover .discover__image {
    transform: scale(1.04);
}

.discover__empty {
    display: flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    color: var(--px-color-text-4);
}

.discover__badge {
    position: absolute;
    right: var(--px-space-8);
    bottom: var(--px-space-8);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: var(--px-radius-full);
    background: color-mix(in srgb, var(--px-color-bg-1) 78%, transparent);
    color: var(--px-color-text-1);
}

@media (min-width: 600px) {
    .discover__tile {
        width: 140px;
        height: 140px;
    }
}

@media (min-width: 840px) {
    .discover__tile {
        width: 160px;
        height: 160px;
    }
}

@media (prefers-reduced-motion: reduce) {
    .discover__image {
        transition: none;
    }

    .discover__image--in {
        animation: none;
    }

    .discover__tile:hover .discover__image {
        transform: none;
    }
}
</style>
