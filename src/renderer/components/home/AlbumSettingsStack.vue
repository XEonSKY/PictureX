<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AlbumSummary } from '../../contracts'
import { PxIcon, PxIconButton } from '../../design-system'
import { t } from '../../util/i18n'
import { PixivSyncPanel } from '../../pixiv/module'
import SettingsCategoryNav from '../settings/SettingsCategoryNav.vue'
import AlbumDangerSection from './AlbumDangerSection.vue'
import AlbumIdentitySection from './AlbumIdentitySection.vue'
import AlbumOverviewSection from './AlbumOverviewSection.vue'
import AlbumPipelineSection from './AlbumPipelineSection.vue'
import AlbumSourceSection from './AlbumSourceSection.vue'

/** 内置相册设置分区标识。 */
type BuiltinAlbumSettingsCategory = 'basic' | 'pipeline' | 'danger'

/** 内置分区顺序，同时决定左侧导航与窄屏列表的排列。 */
const builtinCategories: readonly BuiltinAlbumSettingsCategory[] = ['basic', 'pipeline', 'danger']

/** 窄屏分区列表图标：与软件设置的分区列表同一套图标尺寸。 */
const categoryIcons = {
    basic: 'album',
    pipeline: 'refresh',
    danger: 'warning',
} as const

/** 分区图标名联合类型。 */
type CategoryIcon = (typeof categoryIcons)[keyof typeof categoryIcons] | 'settings'

/**
 * 取分区图标名。
 *
 * @param id 分区标识
 * @returns 图标名
 */
function categoryIconOf(id: string): CategoryIcon {
    return (categoryIcons as Record<string, CategoryIcon>)[id] ?? 'settings'
}

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 当前相册。 */
        album: AlbumSummary
        /** 引擎是否就绪；未就绪时处理进度显示占位说明。 */
        ready?: boolean
    }>(),
    { ready: true },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 相册信息更新。 */
    updated: [album: AlbumSummary]
    /** 相册已移除。 */
    removed: [albumId: string]
}>()

/** 当前分区。 */
const category = ref<BuiltinAlbumSettingsCategory>('basic')

/** 导航项：标识与已经本地化的分区名。 */
const navItems = computed<{ id: string; label: string }[]>(() =>
    builtinCategories.map((id) => ({ id, label: t(`album.settings.category.${id}`) })),
)

/** 窄屏是否处于分区列表主页。 */
const mobileList = ref(true)

/** 是否处于窄屏形态（<840）：与软件设置一致，列表主页点入分区详情。 */
const compactQuery = window.matchMedia('(width < 840px)')
const compact = ref(compactQuery.matches)

/** 滚动容器；切换分区后回到顶部，避免停在上一分区的滚动位置。 */
const scroller = ref<HTMLElement | null>(null)

/** 「解除关联」由目录来源卡片发起，交给危险操作分区弹出确认框。 */
const pendingRemove = ref<boolean>(false)

/**
 * 断点变化时同步窄屏标记。
 *
 * @param event 媒体查询事件
 * @returns 无
 */
function onCompactChange(event: MediaQueryListEvent): void {
    compact.value = event.matches
}

/**
 * 切换分区。
 *
 * @param id 分区标识
 * @returns 无
 */
function selectCategory(id: BuiltinAlbumSettingsCategory): void {
    category.value = id
}

/**
 * 导航选择分区：窄屏选择后进入分区详情并收起列表。
 *
 * @param id 分区标识
 * @returns 无
 */
function selectCategoryFromNav(id: string): void {
    const next = builtinCategories.find((item) => item === id)
    if (!next) {
        return
    }
    mobileList.value = false
    selectCategory(next)
}

/** 请求移除相册：切到危险操作分区并弹出确认框。 */
function requestRemove(): void {
    mobileList.value = false
    category.value = 'danger'
    pendingRemove.value = true
}

/** 确认框已打开，清掉待处理标记，避免再次进入分区时重复弹出。 */
function onRemoveOpened(): void {
    pendingRemove.value = false
}

/** 切换分区后把内容滚回顶部。 */
watch(category, () => {
    void nextTick(() => {
        scroller.value?.scrollTo({ top: 0 })
    })
})

onMounted(() => {
    compactQuery.addEventListener('change', onCompactChange)
})

onBeforeUnmount(() => {
    compactQuery.removeEventListener('change', onCompactChange)
})
</script>

<template>
    <div class="album-settings">
        <!-- 宽屏：与软件设置同构的等高左侧导航 + 独立滚动正文。 -->
        <SettingsCategoryNav
            v-if="!compact"
            class="album-settings__nav"
            variant="rail"
            :items="navItems"
            :model-value="category"
            :label="t('tab.settings')"
            @update:model-value="selectCategoryFromNav"
        />

        <div ref="scroller" v-px-scrollbar class="album-settings__pane">
            <div class="album-settings__container">
                <!-- 窄屏详情页：只保留返回分区列表的入口，外层页头已是当前页名。 -->
                <div v-if="compact && !mobileList" class="album-settings__mobile-head">
                    <PxIconButton
                        class="album-settings__back"
                        type="text"
                        :label="t('common.back')"
                        @click="mobileList = true"
                    >
                        <PxIcon name="chevron-left" :size="20" />
                    </PxIconButton>
                    <span class="album-settings__mobile-title">
                        {{ t(`album.settings.category.${category}`) }}
                    </span>
                </div>

                <!-- 窄屏主页：分区列表，点进去才显示分区内容。 -->
                <div v-if="compact && mobileList" class="album-settings__sections">
                    <button
                        v-for="item in navItems"
                        :key="item.id"
                        type="button"
                        class="album-settings__section"
                        @click="selectCategoryFromNav(item.id)"
                    >
                        <PxIcon
                            class="album-settings__section-icon"
                            :name="categoryIconOf(item.id)"
                            :size="20"
                        />
                        <span class="album-settings__section-label">{{ item.label }}</span>
                        <PxIcon
                            class="album-settings__section-arrow"
                            name="chevron-right"
                            :size="16"
                        />
                    </button>
                </div>

                <div v-else class="album-settings__body">
                    <div class="album-settings__content">
                        <Transition name="album-settings-swap" mode="out-in">
                            <div :key="category" class="album-settings__grid">
                                <template v-if="category === 'basic'">
                                    <AlbumOverviewSection
                                        :album="props.album"
                                        @updated="emit('updated', $event)"
                                    />
                                    <AlbumIdentitySection
                                        :album="props.album"
                                        @updated="emit('updated', $event)"
                                    />
                                </template>

                                <template v-else-if="category === 'pipeline'">
                                    <AlbumPipelineSection
                                        :album="props.album"
                                        :ready="props.ready"
                                    />
                                    <PixivSyncPanel
                                        v-if="props.album.pixivMode"
                                        :album="props.album"
                                    />
                                </template>

                                <template v-else>
                                    <AlbumSourceSection
                                        :album="props.album"
                                        @updated="emit('updated', $event)"
                                        @remove="requestRemove"
                                    />
                                    <AlbumDangerSection
                                        :album="props.album"
                                        :auto-open="pendingRemove"
                                        @remove-opened="onRemoveOpened"
                                        @removed="emit('removed', $event)"
                                    />
                                </template>
                            </div>
                        </Transition>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* 相册设置与软件设置同构：宽屏左侧等高导航 + 独立滚动正文，窄屏分区列表 + 可返回的分区详情。
 * 菜单列宽取自同一个 Token，两处切页时侧栏不会错位。 */
.album-settings {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
}

.album-settings__nav {
    flex: 0 0 var(--px-settings-nav-width);
    min-height: 0;
}

.album-settings__pane {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
    padding: var(--px-page-gutter);
}

/* 正文占满相册页的内容宽度，与上方页签和其它相册视图两侧对齐。 */
.album-settings__container {
    display: flex;
    width: 100%;
    flex-direction: column;
    gap: var(--px-page-gap);
}

.album-settings__body {
    display: block;
    width: 100%;
}

.album-settings__content {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-section-body-gap);
}

/* 分区内恒定单列：一个分区内的卡片从上到下读，不做左右分栏。
 * 卡片之间的距离走 --px-section-gap，与软件设置完全一致。 */
.album-settings__grid {
    display: flex;
    flex-direction: column;
    gap: var(--px-section-gap);
}

/* 分区切换：先出后进，高度不同的两组卡片不会在过渡期间叠在一起。 */
.album-settings-swap-enter-active,
.album-settings-swap-leave-active {
    transition:
        opacity var(--px-motion-base) var(--px-ease-standard),
        transform var(--px-motion-base) var(--px-ease-standard);
}

.album-settings-swap-leave-active {
    transition-duration: var(--px-motion-fast), var(--px-motion-fast);
}

.album-settings-swap-enter-from {
    opacity: 0;
    transform: translate3d(0, 6px, 0);
}

.album-settings-swap-leave-to {
    opacity: 0;
    transform: translate3d(0, -4px, 0);
}

@media (prefers-reduced-motion: reduce) {
    .album-settings-swap-enter-active,
    .album-settings-swap-leave-active {
        transition: opacity var(--px-motion-fast) linear;
    }

    .album-settings-swap-enter-from,
    .album-settings-swap-leave-to {
        transform: none;
    }
}

/* 返回键：无边框透明按钮，只用符号表示层级，与软件设置返回键一致。 */
.album-settings__mobile-head {
    display: flex;
    align-items: center;
    gap: var(--px-space-4);
}

.album-settings__mobile-title {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
}

.album-settings__back {
    padding: 0 var(--px-space-4);
    border: 0;
    background: transparent;
}

.album-settings__back:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 8%, transparent);
}

/* 窄屏分区列表：与软件设置同一套列表语言——14 号字、52 行高、发丝分隔。 */
.album-settings__sections {
    display: flex;
    width: 100%;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
}

.album-settings__section {
    display: flex;
    width: 100%;
    min-height: 52px;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-8) var(--px-space-16);
    border: 0;
    border-block-end: 1px solid var(--px-color-border-subtle);
    background: transparent;
    color: var(--px-color-text-1);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-14);
    text-align: start;
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.album-settings__section:last-child {
    border-block-end: 0;
}

.album-settings__section:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 5%, transparent);
}

.album-settings__section:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

.album-settings__section-icon {
    flex: 0 0 auto;
    color: var(--px-color-text-2);
}

.album-settings__section-label {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.album-settings__section-arrow {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
}

@media (max-width: 839px) {
    .album-settings__pane {
        padding: var(--px-space-16);
    }
}
</style>
