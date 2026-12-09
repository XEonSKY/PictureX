<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { PixivSpotlight, PixivUserPage } from '@picturex/contracts'
import { PxIcon } from '@xeonsky/app-ui'
import { listPixivRecommendedUsers, listPixivSpotlight } from '../../api/pixiv'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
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

/**
 * 读取官方特辑与推荐画师。
 *
 * 两块数据互不影响，任一失败只隐藏自己；本地模式直接跳过，避免发出在线请求。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    if (offline.value) {
        return
    }
    const [userResult, spotlightResult] = await Promise.allSettled([
        listPixivRecommendedUsers({ limit: 12 }),
        listPixivSpotlight({ limit: 6 }),
    ])
    if (userResult.status === 'fulfilled') {
        users.value = userResult.value.items
    }
    if (spotlightResult.status === 'fulfilled') {
        spotlights.value = spotlightResult.value.items
    }
}

watch(offline, (isOffline) => {
    if (isOffline) {
        users.value = []
        spotlights.value = []
        return
    }
    void load()
})

onMounted(() => {
    void load()
})

/**
 * 打开特辑原文：交给系统浏览器，不在应用内嵌网页。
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
</style>
