<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { AlbumSummary } from '@picturex/contracts'
import { t } from '../../lib/i18n'
import { pluginAlbumPanels } from '../../lib/plugin-registry'
import SettingsCategoryNav from '../settings/SettingsCategoryNav.vue'
import AlbumDangerSection from './AlbumDangerSection.vue'
import AlbumIdentitySection from './AlbumIdentitySection.vue'
import AlbumIndexSection from './AlbumIndexSection.vue'
import AlbumOverviewSection from './AlbumOverviewSection.vue'
import AlbumPipelineSection from './AlbumPipelineSection.vue'
import AlbumSourceSection from './AlbumSourceSection.vue'
import AlbumSyncSection from './AlbumSyncSection.vue'

/** 内置相册设置分区标识。 */
type BuiltinAlbumSettingsCategory =
    'overview' | 'identity' | 'source' | 'pipeline' | 'index' | 'sync' | 'danger'

/** 内置分区顺序，同时决定左侧导航与窄屏页签的排列。 */
const builtinCategories: readonly BuiltinAlbumSettingsCategory[] = [
    'overview',
    'identity',
    'source',
    'pipeline',
    'index',
    'sync',
    'danger',
]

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

/** 当前相册匹配的插件分区。 */
const pluginPanels = computed(() =>
    pluginAlbumPanels.value.filter((panel) => panel.match(props.album)),
)

/** 当前分区。 */
const category = ref<string>('overview')

/** 分区顺序：内置分区夹住末尾的插件分区，危险操作始终最后。 */
const categories = computed<string[]>(() => [
    ...builtinCategories.slice(0, -1),
    ...pluginPanels.value.map((panel) => panel.key),
    'danger',
])

/** 当前分区对应的插件面板。 */
const activePanel = computed(
    () => pluginPanels.value.find((panel) => panel.key === category.value) ?? null,
)

/** 滚动容器；切换分区后回到顶部，避免停在上一分区的滚动位置。 */
const scroller = ref<HTMLElement | null>(null)

/** 「解除关联」由来源分区发起，交给危险操作分区弹出确认框。 */
const pendingRemove = ref<boolean>(false)

/**
 * 取分区标题：内置按约定拼接，插件自带语言键。
 *
 * @param id 分区标识
 * @returns 本地化标题
 */
function categoryLabel(id: string): string {
    const panel = pluginPanels.value.find((entry) => entry.key === id)
    return panel ? t(panel.labelKey) : t(`album.settings.category.${id}`)
}

/** 导航项：标识与已经本地化的分区名。 */
const navItems = computed<{ id: string; label: string }[]>(() =>
    categories.value.map((id) => ({ id, label: categoryLabel(id) })),
)

/** 当前分区的一句话说明。 */
const intro = computed<string>(() =>
    activePanel.value ? '' : t(`album.settings.intro.${category.value}`),
)

/**
 * 切换分区。
 *
 * @param id 分区标识
 * @returns 无
 */
function selectCategory(id: string): void {
    if (categories.value.includes(id)) {
        category.value = id
    }
}

/** 请求移除相册：切到危险操作分区并弹出确认框。 */
function requestRemove(): void {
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
</script>

<template>
    <div class="album-settings">
        <SettingsCategoryNav
            class="album-settings__nav"
            variant="rail"
            :items="navItems"
            :model-value="category"
            :label="t('settings.title')"
            @update:model-value="selectCategory"
        />

        <div ref="scroller" v-px-scrollbar class="album-settings__pane">
            <div class="album-settings__content">
                <p class="album-settings__intro">{{ intro }}</p>

                <div class="album-settings__grid">
                    <AlbumOverviewSection v-if="category === 'overview'" :album="props.album" />
                    <AlbumIdentitySection
                        v-else-if="category === 'identity'"
                        :album="props.album"
                        @updated="emit('updated', $event)"
                    />
                    <AlbumSourceSection
                        v-else-if="category === 'source'"
                        :album="props.album"
                        @updated="emit('updated', $event)"
                        @remove="requestRemove"
                    />
                    <AlbumPipelineSection
                        v-else-if="category === 'pipeline'"
                        :album="props.album"
                        :ready="props.ready"
                    />
                    <AlbumIndexSection
                        v-else-if="category === 'index'"
                        :album="props.album"
                        :ready="props.ready"
                    />
                    <AlbumSyncSection v-else-if="category === 'sync'" :album="props.album" />
                    <component
                        :is="activePanel.component"
                        v-else-if="activePanel"
                        :album="props.album"
                        @updated="emit('updated', $event)"
                    />
                    <AlbumDangerSection
                        v-else
                        :album="props.album"
                        :auto-open="pendingRemove"
                        @remove-opened="onRemoveOpened"
                        @removed="emit('removed', $event)"
                    />
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* 相册设置与全局设置同构：宽屏左侧等高导航 + 独立滚动正文，窄屏顶部横滑页签 + 单列内容。
 * 菜单列宽取自同一个 Token，两处切页时侧栏不会错位。 */
.album-settings {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    gap: var(--px-space-24);
    padding: 0 var(--px-page-gutter) var(--px-page-gutter);
    overflow: hidden;
}

.album-settings__nav {
    flex: 0 0 var(--px-settings-nav-width);
    width: var(--px-settings-nav-width);
    min-height: 0;
    overflow-y: auto;
}

.album-settings__pane {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
}

.album-settings__content {
    display: flex;
    width: 100%;
    max-width: 1080px;
    min-height: 100%;
    flex-direction: column;
    gap: var(--px-section-body-gap);
    margin-inline: auto;
    padding: 0;
    padding-block-start: var(--px-space-16);
}

.fill-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-16);
    padding: var(--px-section-padding);
}

.fill-card__text {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.fill-card__title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-bold);
}

.fill-card__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.fill-card__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.album-settings__intro {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-normal);
}

/* 分区内恒定单列：一个分区内的卡片从上到下读，不做左右分栏。
 * 卡片之间的距离走 --px-section-gap，与系统设置完全一致。 */
.album-settings__grid {
    display: flex;
    flex-direction: column;
    gap: var(--px-section-gap);
}

/* 窄屏：导航回到顶部的横滑页签，正文改为普通单列。 */
@media (max-width: 839px) {
    .album-settings {
        flex-direction: column;
        gap: var(--px-space-12);
    }

    .album-settings__nav {
        width: 100%;
        flex: 0 0 auto;
        overflow: visible;
        padding: 0;
    }

    .album-settings__content {
        max-width: none;
        padding-block-start: 0;
    }
}
</style>
