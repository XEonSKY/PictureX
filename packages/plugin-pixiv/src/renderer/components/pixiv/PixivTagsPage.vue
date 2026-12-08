<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PixivTagSummary } from '@picturex/contracts'
import { PxButton, PxEmpty, PxIcon, PxInput, PxStatePanel } from '@xeonsky/app-ui'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { listPixivTags } from '../../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/** 组件属性。 */
const props = defineProps<{
    /** 外部刷新信号 */
    revision: number
    /** 数据来源：本地模式只显示本地代表图，在线模式可回源封面 */
    source: 'local' | 'online'
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开标签详情 */
    select: [tag: string]
}>()

/** 标签列表。 */
const tags = ref<PixivTagSummary[]>([])
/** 完整总数。 */
const total = ref(0)
/** 下一页游标。 */
const cursor = ref<string | null>(null)
/** 搜索关键词。 */
const search = ref('')
/** 加载中。 */
const loading = ref(true)
/** 追加中。 */
const loadingMore = ref(false)
/** 失败文案。 */
const error = ref<string | null>(null)
/** 搜索防抖定时器。 */
let searchTimer: number | undefined

/** 是否还有下一页。 */
const hasMore = computed<boolean>(() => cursor.value !== null)

/**
 * 读取第一页标签。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        const page = await listPixivTags({
            limit: 60,
            ...(search.value.trim() ? { search: search.value.trim() } : {}),
        })
        tags.value = page.items
        total.value = page.total
        cursor.value = page.nextCursor
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 追加下一页。
 *
 * @returns 无
 */
async function loadMore(): Promise<void> {
    if (loadingMore.value || cursor.value === null) {
        return
    }
    loadingMore.value = true
    try {
        const page = await listPixivTags({
            cursor: cursor.value,
            limit: 60,
            ...(search.value.trim() ? { search: search.value.trim() } : {}),
        })
        tags.value = [...tags.value, ...page.items]
        total.value = page.total
        cursor.value = page.nextCursor
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loadingMore.value = false
    }
}

/**
 * 搜索输入：250ms 防抖后重读第一页。
 *
 * @returns 无
 */
function onSearchInput(): void {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
    }
    searchTimer = window.setTimeout(() => {
        searchTimer = undefined
        void load()
    }, 250)
}

onMounted(() => {
    void load()
})

watch(
    () => props.revision,
    () => {
        void load()
    },
)

onBeforeUnmount(() => {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
    }
})
</script>

<template>
    <section class="pixiv-tags" :aria-label="t('pixiv.section.tags')">
        <header class="pixiv-tags__head">
            <div>
                <h2 class="pixiv-tags__title">{{ t('pixiv.section.tags') }}</h2>
                <p class="pixiv-tags__hint">{{ t('pixiv.tags.total', { count: total }) }}</p>
            </div>
            <div class="pixiv-tags__search">
                <PxInput
                    v-model="search"
                    size="small"
                    :placeholder="t('pixiv.filter.tagSearch')"
                    @update:model-value="onSearchInput"
                />
                <PxButton size="small" :loading="loading" @click="load">
                    {{ t('common.refresh') }}
                </PxButton>
            </div>
        </header>

        <PxStatePanel
            v-if="error && tags.length === 0"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />

        <div v-else-if="tags.length === 0" class="pixiv-tags__empty">
            <PxEmpty icon="tag" :description="t('pixiv.filter.tagsEmpty')" />
        </div>

        <template v-else>
            <div class="pixiv-tags__grid">
                <button
                    v-for="entry in tags"
                    :key="entry.tag"
                    type="button"
                    class="pixiv-tag-card"
                    :title="entry.translatedName || entry.tag"
                    @click="emit('select', entry.tag)"
                >
                    <span class="pixiv-tag-card__cover">
                        <PixivRemoteThumb
                            :local-url="props.source === 'local' ? entry.coverLocalUrl : null"
                            :remote-url="
                                props.source === 'online'
                                    ? entry.coverRemoteUrl
                                    : entry.coverRemoteUrl
                            "
                            usage="cover"
                            :show-ring="false"
                        >
                            <template #fallback>
                                <PxIcon name="tag" :size="20" />
                            </template>
                        </PixivRemoteThumb>
                    </span>
                    <span class="pixiv-tag-card__name">{{ entry.tag }}</span>
                    <span v-if="entry.translatedName" class="pixiv-tag-card__translated">
                        {{ entry.translatedName }}
                    </span>
                    <span class="pixiv-tag-card__count">
                        {{ t('pixiv.filter.works', { count: entry.works }) }}
                    </span>
                </button>
            </div>
            <div v-if="hasMore" class="pixiv-tags__more">
                <PxButton size="small" :loading="loadingMore" @click="loadMore">
                    {{ t('pixiv.filter.more') }}
                </PxButton>
            </div>
        </template>
    </section>
</template>

<style scoped>
.pixiv-tags {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-16);
    padding: var(--px-space-12) 0 var(--px-page-gutter);
    overflow-y: auto;
}

.pixiv-tags__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--px-space-16);
    flex-wrap: wrap;
}

.pixiv-tags__title {
    margin: 0;
    font-size: var(--px-font-size-22);
    font-weight: var(--px-font-weight-bold);
}

.pixiv-tags__hint {
    margin: var(--px-space-4) 0 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.pixiv-tags__search {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.pixiv-tags__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
    gap: var(--px-space-12);
}

.pixiv-tag-card {
    display: flex;
    align-items: center;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    cursor: pointer;
    text-align: center;
    transition:
        transform var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-tag-card:hover {
    border-color: var(--px-color-brand);
    transform: translateY(-2px);
}

.pixiv-tag-card__cover {
    position: relative;
    display: flex;
    width: 100%;
    aspect-ratio: 16 / 10;
    align-items: center;
    justify-content: center;
    margin-bottom: var(--px-space-4);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    overflow: hidden;
}

.pixiv-tag-card__name {
    max-width: 100%;
    overflow: hidden;
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-tag-card__translated {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.pixiv-tag-card__count {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
}

.pixiv-tags__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-8);
}

.pixiv-tags__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
}
</style>
