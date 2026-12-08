<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { PixivWork, PixivWorkTag } from '@picturex/contracts'
import { PxButton, PxEmpty, PxIcon, PxIconButton, PxInput, PxTag } from '@xeonsky/app-ui'
import ViewerDetailSection from '@picturex/renderer/components/viewer/ViewerDetailSection.vue'
import {
    getAssetPixiv,
    getPixivStatus,
    getPixivWorkTags,
    setPixivWorkTags,
    syncAssetPixiv,
} from '../../api/pixiv'
import PixivAuthorCard from '../pixiv/PixivAuthorCard.vue'
import { formatDateTime } from '@picturex/renderer/lib/format'
import { t } from '@picturex/renderer/lib/i18n'
import { requestView } from '@picturex/renderer/lib/navigation'
import { requestOpenPixivAuthor, requestOpenPixivTag } from '../../lib/pixiv-navigation'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/** 标签一次最多展示的数量，超出部分折成 +N。 */
const MAX_TAGS = 40

/** 分P 槽位：页码从 1 起，seq 为该页在本相册中的资产序号，缺页为 null。 */
type PixivPageSlot = PixivWork['pages'][number]

/** 组件属性。 */
const props = defineProps<{
    /** 相册 ID。 */
    albumId: string
    /** 资产序号。 */
    seq: number
    /** 面板是否打开；关闭时不发请求并丢弃在途结果。 */
    open: boolean
}>()

const emit = defineEmits<{
    /** 请求查看器切换到本相册里该页对应的资产。 */
    'open-page': [seq: number]
    /** 已请求跳转作者页；宿主查看器据此收起自己，避免浮层盖住 Pixiv 页。 */
    'navigate-author': [authorKey: string]
    /** 已请求跳转标签页；宿主查看器据此收起自己。 */
    'navigate-tag': [tag: string]
}>()

/** 本地缓存的作品信息；未关联作品时为 null。 */
const work = ref<PixivWork | null>(null)
/** 是否正在读取本地库。 */
const loading = ref(false)
/** 是否正在同步上游作品信息。 */
const syncing = ref(false)
/** 失败原因；为空表示没有错误。 */
const error = ref<string | null>(null)
/** Pixiv 未登录：直接引导去设置，不展示错误堆栈。 */
const needsLogin = ref(false)

/**
 * 请求序号：面板关闭、切换资产或组件卸载都会自增，
 * 慢请求返回时序号已经过期，结果直接丢弃，不会覆盖新资产的结果。
 */
let loadToken = 0

/**
 * 作者键：数字作者 ID 优先，历史数据没有上游 ID 时退回 `name:<昵称>`。
 *
 * @returns 作者键；无法解析时为空串
 */
const authorKey = computed<string>(() => {
    const item = work.value
    if (!item) {
        return ''
    }
    const id = item.userId.trim()
    if (id !== '') {
        return id
    }
    const name = item.userName.trim()
    return name === '' ? '' : `name:${name}`
})

/**
 * 分P 列表。
 *
 * 引擎按页序给出每一页在本相册里的资产序号，缺页的 seq 为 null；
 * 旧缓存还没有分P 映射时退回按已同步地址的页序构造，此时全部页都不可跳转。
 */
const pages = computed<PixivPageSlot[]>(() => {
    const item = work.value
    if (!item) {
        return []
    }
    if (item.pages.length > 0) {
        return item.pages
    }
    return item.pageUrls.map((_url, index) => ({ pageIndex: index + 1, seq: null }))
})

/** 当前资产所在页在列表里的下标；没有分P 时为 -1。 */
const currentPageIndex = computed(() => {
    const list = pages.value
    if (list.length === 0) {
        return -1
    }
    const index = list.findIndex((page) => page.seq !== null && page.seq === props.seq)
    if (index >= 0) {
        return index
    }
    const fallback = (work.value?.pageIndex ?? 1) - 1
    return Math.min(list.length - 1, Math.max(0, fallback))
})

/** 上游存在但本地完全没有记录的页数。 */
const missingPageCount = computed(() =>
    Math.max(0, (work.value?.pageCount ?? 0) - pages.value.length),
)

/** 没有资产身份、无法跳转的页数。 */
const unavailablePageCount = computed(() => pages.value.filter((page) => page.seq === null).length)

/** 标签条目：原文与译名合成一条，按键名去重。 */
const tagChips = computed<{ key: string; name: string; translated: string }[]>(() => {
    const item = work.value
    if (!item) {
        return []
    }
    const seen = new Set<string>()
    const chips: { key: string; name: string; translated: string }[] = []
    item.tags.forEach((tag, index) => {
        const key = tag.trim().toLowerCase()
        if (!key || seen.has(key)) {
            return
        }
        seen.add(key)
        const translated = item.translatedTags[index] ?? ''
        chips.push({ key, name: tag, translated: translated === tag ? '' : translated })
    })
    // 译名可能比原文多出词条，补在后面，避免漏标签。
    for (const translated of item.translatedTags) {
        const key = translated.trim().toLowerCase()
        if (!key || seen.has(key)) {
            continue
        }
        seen.add(key)
        chips.push({ key, name: translated, translated: '' })
    }
    return chips
})

/** 实际渲染的标签，最多 MAX_TAGS 条。 */
const visibleTags = computed(() => tagChips.value.slice(0, MAX_TAGS))

/** 被截断的标签数量。 */
const hiddenTagCount = computed(() => Math.max(0, tagChips.value.length - MAX_TAGS))

/** 用户为当前作品添加的自定义标签原文。 */
const customTags = ref<string[]>([])
/** 自定义标签输入框内容。 */
const customTagInput = ref('')
/** 自定义标签写入中。 */
const customTagBusy = ref(false)
/** 自定义标签写入失败的文案；成功后清空。 */
const customTagError = ref<string | null>(null)

/**
 * 读取当前作品的自定义标签（纯本地，不联网）。
 *
 * 标签面板打开且作品已定位时才读；失败只记错误，不影响其余区块。
 *
 * @param illustId 作品 ID
 * @returns 无
 */
async function loadCustomTags(illustId: string): Promise<void> {
    try {
        const list = await getPixivWorkTags(illustId)
        customTags.value = list.items
            .filter((item) => item.source === 'custom')
            .map((item) => item.name)
    } catch {
        customTags.value = []
    }
}

/**
 * 覆盖保存自定义标签并刷新本地展示。
 *
 * @param tags 目标标签列表
 * @returns 无
 */
async function saveCustomTags(tags: string[]): Promise<void> {
    const item = work.value
    if (!item) {
        return
    }
    customTagBusy.value = true
    customTagError.value = null
    try {
        const list = await setPixivWorkTags(item.illustId, tags)
        customTags.value = list.items
            .filter((entry: PixivWorkTag) => entry.source === 'custom')
            .map((entry: PixivWorkTag) => entry.name)
    } catch (caught) {
        customTagError.value = describeIpcError(caught, t('pixiv.panel.customTagFailed'))
    } finally {
        customTagBusy.value = false
    }
}

/**
 * 添加输入框里的标签：空白与重复直接忽略，成功后退格清空输入框。
 *
 * @returns 无
 */
async function addCustomTag(): Promise<void> {
    const name = customTagInput.value.trim()
    if (name.length === 0 || customTagBusy.value) {
        return
    }
    const next = customTags.value.includes(name) ? customTags.value : [...customTags.value, name]
    customTagInput.value = ''
    await saveCustomTags(next)
}

/**
 * 移除一个自定义标签。
 *
 * @param name 标签原文
 * @returns 无
 */
async function removeCustomTag(name: string): Promise<void> {
    if (customTagBusy.value) {
        return
    }
    await saveCustomTags(customTags.value.filter((tag) => tag !== name))
}

/** 同步时间，取本地缓存的抓取时间戳。 */
const syncedAt = computed(() => (work.value ? formatDateTime(work.value.fetchedAt) : ''))

/**
 * 请求一次单作品同步；未登录时只提示去设置登录。
 *
 * @param refresh 是否强制重拉上游详情
 * @param token 当前请求令牌
 * @returns 无
 */
async function syncWork(refresh: boolean, token: number): Promise<void> {
    syncing.value = true
    error.value = null
    needsLogin.value = false
    try {
        const status = await getPixivStatus()
        if (token !== loadToken) {
            return
        }
        if (!status.configured || !status.loggedIn) {
            needsLogin.value = true
            return
        }
        const synced = await syncAssetPixiv(props.albumId, props.seq, refresh)
        if (token !== loadToken) {
            return
        }
        work.value = synced
        if (synced === null) {
            error.value = t('pixiv.panel.notSynced')
        }
    } catch (caught) {
        if (token !== loadToken) {
            return
        }
        error.value = caught instanceof Error && caught.message ? caught.message : t('common.error')
    } finally {
        if (token === loadToken) {
            syncing.value = false
        }
    }
}

/**
 * 读取资产在本地的 Pixiv 作品信息；本地为空或只有空壳时自动同步一次。
 *
 * 本地已有完整数据时全程不请求上游，成功同步后不再重复请求。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    if (!props.open) {
        return
    }
    const token = ++loadToken
    loading.value = true
    syncing.value = false
    error.value = null
    needsLogin.value = false
    work.value = null
    try {
        const local = await getAssetPixiv(props.albumId, props.seq)
        if (token !== loadToken) {
            return
        }
        work.value = local
        customTags.value = []
        if (local !== null) {
            void loadCustomTags(local.illustId)
        }
        if (local !== null && local.pageUrls.length > 0) {
            return
        }
        // 本地为空壳时转入同步态，界面显示「同步中」而不是一直加载本地库。
        loading.value = false
        await syncWork(false, token)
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
 * 手动重试自动同步（仍优先使用本地完整缓存）。
 *
 * @returns 无
 */
async function retrySync(): Promise<void> {
    if (syncing.value) {
        return
    }
    const token = ++loadToken
    await syncWork(false, token)
}

/**
 * 强制重新同步：忽略本地缓存重新拉取上游详情。
 *
 * @returns 无
 */
async function resync(): Promise<void> {
    if (syncing.value || loading.value) {
        return
    }
    const token = ++loadToken
    await syncWork(true, token)
}

/**
 * 打开设置页，让用户登录 Pixiv。
 *
 * @returns 无
 */
function gotoSettings(): void {
    requestView('settings')
}

/**
 * 丢弃在途请求并清空上一次的结果。
 *
 * @returns 无
 */
function reset(): void {
    loadToken += 1
    work.value = null
    error.value = null
    loading.value = false
    syncing.value = false
    needsLogin.value = false
}

/**
 * 跳转作者页。
 *
 * 面板挂在查看器里，而查看器是盖满窗口的浮层：只切视图不收起它，
 * 用户会看到「跳过去了但还是停在作品上」。因此先上抛事件让宿主关掉自己，
 * 再写跨视图导航请求。
 *
 * @param key 作者键
 * @returns 无
 */
function openAuthorPage(key?: string): void {
    const value = (key ?? authorKey.value).trim()
    if (value === '') {
        return
    }
    emit('navigate-author', value)
    requestOpenPixivAuthor(value)
}

/**
 * 跳转标签页。
 *
 * @param tag 标签原文
 * @returns 无
 */
function openTagPage(tag: string): void {
    const value = tag.trim()
    if (value === '') {
        return
    }
    requestOpenPixivTag(value)
    emit('navigate-tag', value)
}

/**
 * 跳到某个分P：把该页的资产序号交给查看器切换。
 *
 * 没有资产身份的页在这里直接忽略，按钮本身也是禁用态。
 *
 * @param page 目标分P 槽位
 * @returns 无
 */
function selectPage(page: PixivPageSlot): void {
    if (page.seq === null) {
        return
    }
    emit('open-page', page.seq)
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
    <div class="pixiv-detail">
        <p v-if="loading" class="pixiv-detail__status" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="syncing" class="pixiv-detail__status" role="status">
            {{ t('pixiv.syncing') }}
        </p>
        <div v-else-if="needsLogin" class="pixiv-detail__state">
            <PxEmpty icon="star" :description="t('pixiv.needLogin')">
                <PxButton type="primary" @click="gotoSettings">
                    {{ t('pixiv.gotoSettings') }}
                </PxButton>
            </PxEmpty>
        </div>
        <div v-else-if="error" class="pixiv-detail__state">
            <p class="pixiv-detail__status pixiv-detail__status--error" role="alert">
                {{ t('pixiv.panel.notSynced') }}
            </p>
            <p class="pixiv-detail__hint">{{ error }}</p>
            <PxButton size="small" @click="retrySync">{{ t('common.retry') }}</PxButton>
        </div>
        <PxEmpty v-else-if="!work" icon="tag" :description="t('pixiv.panel.notLinked')" />
        <template v-else>
            <p v-if="work.status === 'missing'" class="pixiv-detail__warn" role="alert">
                {{ t('pixiv.panel.missing') }}
            </p>

            <!-- 作品信息：与 Pixiv 页面信息抽屉同一组字段与排版，不再重复标题。 -->
            <ViewerDetailSection media :title="t('pixiv.detail.title')">
                <template #actions>
                    <PxIconButton
                        type="text"
                        size="small"
                        :label="t('pixiv.sync')"
                        placement="bottom"
                        :disabled="loading || syncing"
                        @click="resync"
                    >
                        <PxIcon name="refresh" :size="16" />
                    </PxIconButton>
                </template>
                <dl class="pixiv-detail__meta">
                    <div class="pixiv-detail__row">
                        <dt>{{ t('pixiv.panel.illustId') }}</dt>
                        <dd class="px-selectable">{{ work.illustId }}</dd>
                    </div>
                    <div class="pixiv-detail__row">
                        <dt>{{ t('pixiv.panel.author') }}</dt>
                        <dd>{{ work.userName || '—' }}</dd>
                    </div>
                    <div class="pixiv-detail__row">
                        <dt>{{ t('pixiv.detail.pageCount') }}</dt>
                        <dd class="px-num">{{ work.pageCount }}</dd>
                    </div>
                    <div class="pixiv-detail__row">
                        <dt>{{ t('pixiv.detail.localPages') }}</dt>
                        <dd class="px-num">
                            {{
                                t('pixiv.panel.pageOf', {
                                    current: pages.length,
                                    total: work.pageCount,
                                })
                            }}
                        </dd>
                    </div>
                </dl>
                <p class="pixiv-detail__line">
                    {{ t('pixiv.panel.syncedAt', { time: syncedAt }) }}
                </p>
            </ViewerDetailSection>

            <PixivAuthorCard
                v-if="authorKey !== ''"
                :author-key="authorKey"
                :illust-id="work.illustId"
                :name="work.userName"
                @navigate="openAuthorPage"
            />

            <ViewerDetailSection media :title="t('pixiv.panel.pageList')">
                <div v-if="pages.length > 0" class="pixiv-detail__pages">
                    <PxButton
                        v-for="(page, index) in pages"
                        :key="page.pageIndex"
                        class="pixiv-detail__page"
                        :type="index === currentPageIndex ? 'primary' : 'text'"
                        size="small"
                        :disabled="page.seq === null"
                        :aria-pressed="index === currentPageIndex"
                        :aria-label="
                            t('pixiv.panel.pageOf', {
                                current: page.pageIndex,
                                total: work.pageCount,
                            })
                        "
                        :title="
                            page.seq === null
                                ? t('pixiv.panel.missingPages', { count: 1 })
                                : t('pixiv.panel.pageOf', {
                                      current: page.pageIndex,
                                      total: work.pageCount,
                                  })
                        "
                        @click="selectPage(page)"
                    >
                        {{ page.pageIndex }}
                    </PxButton>
                </div>
                <p v-else-if="work.status === 'ok'" class="pixiv-detail__hint">
                    {{ t('pixiv.panel.notSynced') }}
                </p>
                <p v-if="unavailablePageCount > 0" class="pixiv-detail__hint">
                    {{ t('pixiv.panel.missingPages', { count: unavailablePageCount }) }}
                </p>
                <p v-if="missingPageCount > 0" class="pixiv-detail__hint">
                    {{ t('pixiv.panel.missingPages', { count: missingPageCount }) }}
                </p>
            </ViewerDetailSection>

            <ViewerDetailSection media :title="t('pixiv.detail.tags')">
                <ul v-if="visibleTags.length > 0" class="pixiv-detail__tags">
                    <li v-for="chip in visibleTags" :key="chip.key">
                        <button
                            type="button"
                            class="pixiv-detail__tag"
                            :title="
                                chip.translated
                                    ? t('pixiv.tag.subtitle', { name: chip.name })
                                    : chip.name
                            "
                            @click="openTagPage(chip.name)"
                        >
                            <span>{{ chip.name }}</span>
                            <span v-if="chip.translated" class="pixiv-detail__tag-translated">
                                {{ chip.translated }}
                            </span>
                        </button>
                    </li>
                    <li v-if="hiddenTagCount > 0">
                        <span class="pixiv-detail__tag pixiv-detail__tag--more">
                            +{{ hiddenTagCount }}
                        </span>
                    </li>
                </ul>
                <p v-else class="pixiv-detail__hint">—</p>
            </ViewerDetailSection>

            <ViewerDetailSection media :title="t('pixiv.panel.customTags')">
                <ul v-if="customTags.length > 0" class="pixiv-detail__tags">
                    <li v-for="name in customTags" :key="name">
                        <PxTag>
                            <span>{{ name }}</span>
                            <button
                                class="pixiv-detail__tag-remove"
                                type="button"
                                :aria-label="t('pixiv.panel.customTagRemove', { name })"
                                :disabled="customTagBusy"
                                @click="removeCustomTag(name)"
                            >
                                ×
                            </button>
                        </PxTag>
                    </li>
                </ul>
                <div class="pixiv-detail__custom-input">
                    <PxInput
                        v-model="customTagInput"
                        size="small"
                        :placeholder="t('pixiv.panel.customTagPlaceholder')"
                        :disabled="customTagBusy"
                        @keydown.enter.prevent="addCustomTag"
                    />
                    <PxButton
                        size="small"
                        :disabled="customTagBusy || customTagInput.trim().length === 0"
                        @click="addCustomTag"
                    >
                        {{ t('pixiv.panel.customTagAdd') }}
                    </PxButton>
                </div>
                <p v-if="customTagError" class="pixiv-detail__error" role="alert">
                    {{ customTagError }}
                </p>
            </ViewerDetailSection>

            <p class="pixiv-detail__foot">{{ t('pixiv.panel.localOnly') }}</p>
        </template>
    </div>
</template>

<style scoped>
/*
 * 面板内容由查看器的详情外壳承载，这里只排字段，不再叠第二层边框与底色。
 * 颜色全部取 media 组 Token，与 Pixiv 页面信息抽屉保持一致。
 */
.pixiv-detail {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    padding-bottom: var(--px-space-4);
}

.pixiv-detail__state {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    align-items: flex-start;
}

.pixiv-detail__status,
.pixiv-detail__hint,
.pixiv-detail__line,
.pixiv-detail__foot {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.pixiv-detail__status--error {
    color: var(--px-color-danger-fg);
}

/* 空态落在深色玻璃上：AntdvNext 的默认描述文字是深色，这里压到 media-ink。 */
.pixiv-detail :deep(.ant-empty),
.pixiv-detail :deep(.ant-empty-description) {
    color: var(--px-color-media-ink-2);
}

.pixiv-detail__warn {
    margin: 0;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-8);
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.pixiv-detail__meta {
    display: flex;
    margin: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.pixiv-detail__row {
    display: flex;
    align-items: baseline;
    gap: var(--px-space-8);
    font-size: var(--px-font-size-12);
    line-height: 1.5;
}

.pixiv-detail__row dt {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
}

.pixiv-detail__row dd {
    margin: 0;
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-detail__pages {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

.pixiv-detail__pages :deep(.ant-btn) {
    min-width: 32px;
    padding-inline: var(--px-space-8);
    border-color: var(--px-color-media-line);
    color: var(--px-color-media-ink-1);
    font-variant-numeric: tabular-nums;
}

/* 缺页（没有资产身份）的按钮保持禁用态：降低对比度但不下调为纯黑。 */
.pixiv-detail__pages :deep(.ant-btn:disabled) {
    border-color: var(--px-color-media-line);
    color: var(--px-color-media-ink-2);
    opacity: 0.45;
}

.pixiv-detail__tags {
    display: flex;
    margin: 0;
    padding: 0;
    flex-wrap: wrap;
    gap: var(--px-space-4);
    list-style: none;
}

/* 标签与 Pixiv 页面信息抽屉同一套胶囊按钮：可点击跳转标签页。 */
.pixiv-detail__tag {
    display: inline-flex;
    height: 26px;
    align-items: center;
    gap: var(--px-space-4);
    padding: 0 var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-veil-flat);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-detail__tag:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-media-fill-hover);
}

.pixiv-detail__tag:focus-visible {
    border-color: var(--px-color-brand);
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.pixiv-detail__tag--more {
    cursor: default;
}

.pixiv-detail__tag-translated {
    color: var(--px-color-media-ink-2);
}

.pixiv-detail__tags :deep(.ant-tag) {
    display: inline-flex;
    margin: 0;
    align-items: baseline;
    gap: var(--px-space-4);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
}

.pixiv-detail__custom-input {
    display: flex;
    gap: var(--px-space-8);
    align-items: center;
}

.pixiv-detail__custom-input :deep(.ant-input) {
    border: 1px solid var(--px-color-media-line-strong);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
}

.pixiv-detail__custom-input :deep(.ant-input::placeholder) {
    color: var(--px-color-media-ink-2);
}

.pixiv-detail__tag-remove {
    padding: 0 var(--px-space-4);
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
    font-size: var(--px-font-size-12);
}

.pixiv-detail__tag-remove:disabled {
    cursor: not-allowed;
    opacity: 0.5;
}

.pixiv-detail__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.pixiv-detail__foot {
    margin-top: auto;
}
</style>
