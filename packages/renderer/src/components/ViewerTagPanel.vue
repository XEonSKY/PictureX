<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { GlobalTag, TagSummary } from '@picturex/contracts'
import { PxButton, PxDialog, PxIcon, PxIconButton, PxInput, PxTag } from '@picturex/ui'
import { deleteTag, getAssetTags, listGlobalTags, setAssetTags } from '../lib/engine'
import { invalidateGlobalTags } from '../lib/global-tags'
import { APP_EVENTS, dispatchAppEvent } from '../lib/app-events'
import { t } from '../lib/i18n'

/** 双击标签后广播给宿主页面的筛选事件名。 */
const FILTER_TAG_EVENT = APP_EVENTS.filterTag

/** 组件属性。 */
const props = defineProps<{
    /** 相册 ID。 */
    albumId: string
    /** 资产序号。 */
    seq: number
}>()

const emit = defineEmits<{
    'tags-changed': []
}>()

const bound = ref<TagSummary[]>([])
const globals = ref<GlobalTag[]>([])
const draft = ref('')
const loading = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const deleteTarget = ref<GlobalTag | null>(null)

/** 防止过期响应覆盖新资产的标签。 */
let loadToken = 0

/** 已绑定标签的键集合，用于去重与过滤全局候选。 */
const boundNames = computed(
    () =>
        new Set(
            bound.value.flatMap((tag) => [tag.name.toLowerCase(), tag.displayName.toLowerCase()]),
        ),
)

/** 全局候选：排除已绑定标签，并按关键词过滤。 */
const candidates = computed(() => {
    const keyword = draft.value.trim().toLowerCase()
    return globals.value.filter((tag) => {
        if (boundNames.value.has(tag.name.toLowerCase())) {
            return false
        }
        if (!keyword) {
            return true
        }
        return (
            tag.displayName.toLowerCase().includes(keyword) ||
            tag.name.toLowerCase().includes(keyword)
        )
    })
})

/**
 * 双击标签：请求关闭查看器并按该标签筛选当前视图。
 *
 * 查看器与宿主页面不在同一条组件链上，用 window 自定义事件把筛选意图交给页面，
 * 由页面负责关闭查看器、切到资产页签并显示筛选条。
 *
 * @param event 鼠标事件
 * @param tag 目标标签
 * @returns 无
 */
function requestFilter(event: MouseEvent, tag: TagSummary): void {
    // 双击到关闭图标时只移除标签，不触发筛选。
    if (event.target instanceof Element && event.target.closest('.ant-tag-close-icon')) {
        return
    }
    dispatchAppEvent(FILTER_TAG_EVENT, {
        albumId: props.albumId,
        tagId: tag.id,
        tagName: tag.displayName || tag.name,
    })
}

/**
 * 读取当前资产标签与全局标签库。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    const token = ++loadToken
    loading.value = true
    error.value = null
    try {
        const [assetTags, globalTags] = await Promise.all([
            getAssetTags(props.albumId, props.seq),
            listGlobalTags(),
        ])
        if (token !== loadToken) {
            return
        }
        bound.value = assetTags.items
        globals.value = globalTags.items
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
 * 用最新的标签名列表覆盖资产标签并刷新面板。
 *
 * @param names 完整标签名列表
 * @returns 无
 */
async function persist(names: string[]): Promise<void> {
    if (busy.value) {
        return
    }
    busy.value = true
    error.value = null
    try {
        const result = await setAssetTags(props.albumId, props.seq, names)
        bound.value = result.items
        // 资产数量变化会影响全局标签统计，通知共享缓存失效。
        invalidateGlobalTags()
        globals.value = (await listGlobalTags()).items
        emit('tags-changed')
    } catch (caught) {
        error.value = caught instanceof Error && caught.message ? caught.message : t('common.error')
    } finally {
        busy.value = false
    }
}

/**
 * 绑定一个标签名；已绑定时直接忽略。
 *
 * @param name 标签名
 * @returns 无
 */
async function bind(name: string): Promise<void> {
    const next = name.trim()
    if (!next || boundNames.value.has(next.toLowerCase()) || busy.value) {
        draft.value = ''
        return
    }
    const names = [...bound.value.map((tag) => tag.name), next]
    draft.value = ''
    await persist(names)
}

/**
 * 回车创建并绑定当前输入。
 *
 * @returns 无
 */
async function submitDraft(): Promise<void> {
    await bind(draft.value)
}

/**
 * 从当前资产移除一个标签。
 *
 * @param name 标签名
 * @returns 无
 */
async function unbind(name: string): Promise<void> {
    if (busy.value) {
        return
    }
    await persist(bound.value.filter((tag) => tag.name !== name).map((tag) => tag.name))
}

/**
 * 打开全局标签删除确认。
 *
 * @param tag 目标标签
 * @returns 无
 */
function requestDelete(tag: GlobalTag): void {
    deleteTarget.value = tag
}

/**
 * 删除全局标签并刷新候选。
 *
 * @returns 无
 */
async function submitDelete(): Promise<void> {
    const target = deleteTarget.value
    if (!target || busy.value) {
        return
    }
    busy.value = true
    error.value = null
    try {
        await deleteTag(target.id)
        deleteTarget.value = null
        invalidateGlobalTags()
        await load()
        emit('tags-changed')
    } catch (caught) {
        error.value = caught instanceof Error && caught.message ? caught.message : t('common.error')
    } finally {
        busy.value = false
    }
}

watch(
    () => [props.albumId, props.seq] as const,
    () => {
        draft.value = ''
        void load()
    },
    { immediate: true },
)
</script>

<template>
    <!-- 面板自身不滚动：整列固定高度，只有下方全局标签列表内部滚动，避免双滚动条。 -->
    <section class="tag-panel">
        <header class="tag-panel__head">
            <h2 class="tag-panel__title">{{ t('tags.panel') }}</h2>
            <p class="tag-panel__hint">{{ t('tags.panelHint') }}</p>
            <p class="tag-panel__hint">{{ t('tags.filterHint') }}</p>
        </header>

        <section class="tag-panel__section">
            <h3 class="tag-panel__section-title">{{ t('tags.assetTags') }}</h3>
            <div v-if="bound.length > 0" class="tag-panel__chips">
                <PxTag
                    v-for="tag in bound"
                    :key="tag.id"
                    :closable="!busy"
                    @close="unbind(tag.name)"
                    @dblclick="requestFilter($event, tag)"
                >
                    {{ tag.displayName }}
                </PxTag>
            </div>
            <p v-else-if="!loading" class="tag-panel__empty">{{ t('tags.emptyAsset') }}</p>
        </section>

        <div class="tag-panel__input">
            <PxInput
                v-model="draft"
                :placeholder="t('tags.namePlaceholder')"
                :disabled="loading || busy"
                @keydown.enter.prevent="submitDraft"
            />
        </div>

        <!-- 全局标签区吃掉剩余高度：标签再多也不撑高面板，只在内部滚动。 -->
        <section class="tag-panel__section tag-panel__section--fill">
            <h3 class="tag-panel__section-title">{{ t('tags.suggestions') }}</h3>
            <ul v-if="candidates.length > 0" v-px-scrollbar class="tag-panel__list">
                <li v-for="tag in candidates" :key="tag.id" class="tag-panel__candidate">
                    <PxButton
                        class="tag-panel__bind"
                        type="text"
                        :disabled="busy"
                        @click="bind(tag.displayName)"
                    >
                        <span class="tag-panel__name">{{ tag.displayName }}</span>
                        <span class="tag-panel__count">{{ tag.assetCount }}</span>
                    </PxButton>
                    <PxIconButton
                        class="tag-panel__remove"
                        type="text"
                        :label="t('tags.delete')"
                        :disabled="busy"
                        @click="requestDelete(tag)"
                    >
                        <PxIcon name="trash" :size="14" />
                    </PxIconButton>
                </li>
            </ul>
            <p v-else-if="!loading" class="tag-panel__empty">{{ t('common.empty') }}</p>
        </section>

        <p v-if="error" class="tag-panel__status" role="alert">{{ error }}</p>

        <PxDialog
            :open="deleteTarget !== null"
            :title="t('tags.delete')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            tone="media"
            @confirm="submitDelete"
            @cancel="deleteTarget = null"
        >
            <p class="tag-panel__dialog-hint">{{ t('tags.deleteConfirm') }}</p>
        </PxDialog>
    </section>
</template>

<style scoped>
/* 整列 flex：高度吃满抽屉，自身不滚动，剩余高度全部交给全局标签列表。 */
.tag-panel {
    display: flex;
    height: 100%;
    min-height: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    overflow: hidden;
    color: var(--px-color-media-ink-1);
}

/* 标题与提示按内容高度，缩放窗口时先压缩下面的列表。 */
.tag-panel__head {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: var(--px-space-4);
}

.tag-panel__title {
    margin: 0;
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-16);
    font-weight: 600;
}

.tag-panel__hint {
    margin: 0;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: 1.5;
}

.tag-panel__section {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-fill);
}

/* 全局标签区：占满剩余高度，内部滚动，不再固定 max-height。 */
.tag-panel__section--fill {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
}

.tag-panel__section-title {
    margin: 0;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    font-weight: 600;
    letter-spacing: 0.04em;
}

.tag-panel__chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
    user-select: none;
}

.tag-panel__chips :deep(.ant-tag) {
    margin: 0;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill-raised);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
}

.tag-panel__chips :deep(.ant-tag-close-icon) {
    color: var(--px-color-media-ink-2);
}

.tag-panel__chips :deep(.ant-tag-close-icon:hover) {
    color: var(--px-color-text-on-accent);
}

.tag-panel__empty {
    margin: 0;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
}

.tag-panel__input {
    flex: 0 0 auto;
    min-width: 0;
}

.tag-panel__input :deep(.ant-input) {
    border: 1px solid var(--px-color-media-border-bright);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill-raised);
    color: var(--px-color-text-on-accent);
}

.tag-panel__list {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    margin: 0;
    padding: 0;
    flex-direction: column;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    list-style: none;
}

.tag-panel__candidate {
    display: flex;
    /* 行高固定：父容器变矮时只出现滚动条，不压缩每一行。 */
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-4);
    border-bottom: 1px solid var(--px-color-media-line-subtle);
}

.tag-panel__candidate:last-child {
    border-bottom: 0;
}

.tag-panel__bind {
    display: flex;
    height: auto;
    min-width: 0;
    flex: 1;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
    padding: var(--px-space-8);
    border: 0;
    background: transparent;
    color: var(--px-color-media-ink-1);
    text-align: start;
}

.tag-panel__bind:hover {
    border: 0 !important;
    background: var(--px-color-media-fill-hover) !important;
    color: var(--px-color-text-on-accent) !important;
}

.tag-panel__name {
    min-width: 0;
    overflow: hidden;
    font-size: var(--px-font-size-14);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.tag-panel__count {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.tag-panel__remove {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
}

.tag-panel__remove:hover {
    border: 0 !important;
    background: var(--px-color-media-fill-hover) !important;
    color: var(--px-color-danger-fg) !important;
}

.tag-panel__status {
    margin: 0;
    flex: 0 0 auto;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.tag-panel__dialog-hint {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-14);
    line-height: 1.6;
}

@media (max-width: 599px) {
    .tag-panel {
        padding: var(--px-space-12);
    }
}

/* 窄高度（例如 720p 窗口里打开的查看器）：压掉说明文案与间距，保住列表可用高度。 */
@media (max-height: 519px) {
    .tag-panel {
        gap: var(--px-space-8);
        padding: var(--px-space-12);
    }

    .tag-panel__hint {
        display: none;
    }

    .tag-panel__section {
        gap: var(--px-space-4);
        padding: var(--px-space-8);
    }
}
</style>
