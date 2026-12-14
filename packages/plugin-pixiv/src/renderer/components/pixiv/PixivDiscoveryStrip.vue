<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PixivSpotlight, PixivSpotlightArticle, PixivUserPage } from '@picturex/contracts'
import { PxIcon } from '@xeonsky/app-ui'
import {
    getPixivSpotlightArticle,
    listPixivRecommendedUsers,
    listPixivSpotlight,
} from '../../api/pixiv'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import PixivSpotlightArticleLayer from './PixivSpotlightArticle.vue'
import { t } from '@picturex/renderer/lib/i18n'
import { notifyError, notifyInfo } from '@picturex/renderer/lib/notify'
import { spotlightArticleUrl } from '../../lib/pixiv-links'
import { usePixivOfflineMode } from '../../lib/pixiv-offline'

/**
 * 首页发现条：官方特辑与推荐画师。
 *
 * 两块数据互不影响，任一失败只隐藏自己；未登录时推荐画师失败，
 * 仍保留特辑入口（特辑不需要登录）。
 */
const props = withDefaults(
    defineProps<{
        /** 是否允许发起在线请求；宿主首屏稳定且可见后才置为 true */
        enabled?: boolean
    }>(),
    { enabled: true },
)

const emit = defineEmits<{
    /** 点击推荐画师：交给宿主打开作者页 */
    author: [target: { userId: string; userName: string; online: boolean }]
}>()

/** 推荐画师。 */
const users = ref<PixivUserPage['items']>([])
/** 官方特辑。 */
const spotlights = ref<PixivSpotlight[]>([])
/** 本地模式：整个发现条不请求、不渲染。 */
const offline = usePixivOfflineMode()
/** 当前在应用内打开的特辑文章；为空时不显示文章层。 */
const article = ref<PixivSpotlightArticle | null>(null)
/** 特辑文章加载中：避免连点重复请求。 */
const articleLoading = ref(false)
/** 文章请求代次：关闭文章或卸载后，迟到结果直接丢弃。 */
let articleGeneration = 0
/** 请求代次：禁用、切离线或卸载后，迟到结果直接丢弃。 */
let generation = 0

/**
 * 读取官方特辑与推荐画师。
 *
 * 两块数据互不影响，任一失败只隐藏自己；未启用或本地模式直接跳过，
 * 避免在线请求与首页统计抢同一批 IPC/代理。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    if (!props.enabled || offline.value) {
        return
    }
    const token = ++generation
    const [userResult, spotlightResult] = await Promise.allSettled([
        listPixivRecommendedUsers({ limit: 12 }),
        listPixivSpotlight({ limit: 6 }),
    ])
    if (token !== generation || offline.value) {
        return
    }
    if (userResult.status === 'fulfilled') {
        users.value = userResult.value.items
    }
    if (spotlightResult.status === 'fulfilled') {
        spotlights.value = spotlightResult.value.items
    }
}

watch(offline, (isOffline) => {
    generation += 1
    if (isOffline) {
        users.value = []
        spotlights.value = []
        return
    }
    void load()
})

watch(
    () => props.enabled,
    (enabled) => {
        if (!enabled) {
            generation += 1
            return
        }
        void load()
    },
)

onMounted(() => {
    if (props.enabled) {
        void load()
    }
})

onBeforeUnmount(() => {
    generation += 1
    articleGeneration += 1
})

/**
 * 是否运行在浏览器宿主。
 *
 * Web 端无法在应用内抓取文章，跨域 iframe 也会被站点策略拒绝，因此直接外链。
 *
 * @returns 浏览器宿主时为 true
 */
function isWebHost(): boolean {
    return typeof window !== 'undefined' && window.picturex?.platform === 'web'
}

/**
 * 交给系统浏览器打开，失败时退回复制链接。
 *
 * @param url 目标地址
 * @returns 无
 */
async function openExternalUrl(url: string): Promise<void> {
    try {
        await window.picturex.app.openExternal(url)
    } catch {
        // 浏览器打开失败时至少让用户拿到地址：优先复制到剪贴板，再退回提示。
        try {
            await navigator.clipboard.writeText(url)
            notifyInfo(t('pixiv.spotlight.copied'), { detail: url })
        } catch {
            notifyError(t('pixiv.spotlight.failed'), { detail: url })
        }
    }
}

/**
 * 关闭应用内文章层。
 *
 * @returns 无
 */
function closeArticle(): void {
    articleGeneration += 1
    articleLoading.value = false
    article.value = null
}

/**
 * 打开特辑：桌面端先尝试应用内解析，失败回退系统浏览器。
 *
 * 文章由引擎抓取并解析成内容块，渲染层不直连网页；Web 宿主直接外链。
 *
 * @param item 特辑条目
 * @returns 无
 */
async function openSpotlight(item: PixivSpotlight): Promise<void> {
    const url = spotlightArticleUrl(item)
    if (url === null) {
        notifyError(t('pixiv.spotlight.invalid'))
        return
    }
    if (isWebHost()) {
        await openExternalUrl(url)
        return
    }
    if (articleLoading.value) {
        return
    }
    const token = ++articleGeneration
    articleLoading.value = true
    try {
        const parsed = await getPixivSpotlightArticle(url)
        if (token !== articleGeneration) {
            return
        }
        article.value = parsed
    } catch {
        // 解析失败不改动首页状态：回退到与旧版一致的系统浏览器打开。
        if (token === articleGeneration) {
            await openExternalUrl(url)
        }
    } finally {
        // 并发由上面的 loading 短路挡住，这里无条件复位，避免关闭文章层后一直卡在加载态。
        articleLoading.value = false
    }
}
</script>

<template>
    <div v-if="spotlights.length > 0" class="discovery">
        <h2 class="discovery__title">{{ t('pixiv.home.spotlight') }}</h2>
        <div class="discovery__row">
            <button
                v-for="item in spotlights"
                :key="item.id"
                type="button"
                class="discovery__spotlight"
                :title="item.title"
                :aria-busy="articleLoading"
                @click="openSpotlight(item)"
            >
                <span class="discovery__spotlight-cover">
                    <PixivRemoteThumb
                        v-if="item.thumbnail"
                        :remote-url="item.thumbnail"
                        usage="cover"
                        :show-ring="false"
                        eager
                    >
                        <template #fallback>
                            <PxIcon name="picture" :size="20" />
                        </template>
                    </PixivRemoteThumb>
                    <PxIcon v-else name="picture" :size="20" />
                </span>
                <span class="discovery__spotlight-title">{{ item.title }}</span>
            </button>
        </div>
    </div>

    <div v-if="users.length > 0" class="discovery">
        <h2 class="discovery__title">{{ t('pixiv.home.authors') }}</h2>
        <div class="discovery__row">
            <button
                v-for="user in users"
                :key="user.userId"
                type="button"
                class="discovery__author"
                :title="user.userName"
                @click="
                    emit('author', {
                        userId: user.userId,
                        userName: user.userName,
                        online: true,
                    })
                "
            >
                <span class="discovery__avatar">
                    <PixivAvatar
                        :url="user.avatarUrl"
                        :name="user.userName"
                        fallback-class="discovery__initial"
                    />
                </span>
                <span class="discovery__name">{{ user.userName }}</span>
            </button>
        </div>
    </div>

    <!-- 应用内文章层：内容由引擎解析，图片仍走图片代理；关闭后首页状态不丢。 -->
    <PixivSpotlightArticleLayer
        v-if="article"
        :article="article"
        @close="closeArticle"
        @external="openExternalUrl"
    />
</template>

<style scoped>
.discovery {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.discovery__title {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
}

.discovery__row {
    display: flex;
    gap: var(--px-space-8);
    padding-bottom: var(--px-space-4);
    overflow-x: auto;
}

.discovery__spotlight {
    display: flex;
    width: 168px;
    flex: 0 0 168px;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
    text-align: left;
    transition: transform var(--px-motion-fast) var(--px-ease-standard);
}

.discovery__spotlight:hover {
    transform: translateY(-1px);
}

.discovery__spotlight:focus-visible,
.discovery__author:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.discovery__spotlight-cover {
    position: relative;
    display: flex;
    width: 100%;
    aspect-ratio: 16 / 9;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
}

.discovery__spotlight-title {
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.discovery__author {
    display: flex;
    width: 84px;
    flex: 0 0 84px;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-4);
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
    transition: transform var(--px-motion-fast) var(--px-ease-standard);
}

.discovery__author:hover {
    transform: translateY(-1px);
}

.discovery__avatar {
    position: relative;
    display: block;
    width: 56px;
    height: 56px;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.discovery__initial {
    display: flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-16);
}

.discovery__name {
    max-width: 100%;
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
    .discovery__spotlight,
    .discovery__author {
        transition: none;
    }

    .discovery__spotlight:hover,
    .discovery__author:hover {
        transform: none;
    }
}
</style>
