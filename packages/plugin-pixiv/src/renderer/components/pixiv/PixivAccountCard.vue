<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { PixivMe } from '@picturex/contracts'
import { PxButton, PxPixivLogo, PxPopover, PxSpin } from '@picturex/ui'
import PixivAvatar from './PixivAvatar.vue'
import { getPixivMe } from '../../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { usePixivProfile } from '../../lib/pixiv-profile'
import { usePixivOfflineMode } from '../../lib/pixiv-offline'

/**
 * Pixiv 页右上角的账号信息卡。
 *
 * 头像即入口：点开后显示昵称、账号、公开作品数，并提供「我的主页 / 同步收藏 / 设置」。
 * 资料只在登录态变化时重读一次，避免每次切页都请求上游。
 */
const props = withDefaults(
    defineProps<{
        /** 是否已登录；未登录时整张卡退化成登录入口 */
        configured: boolean
        /** 已缓存的昵称，资料未回来前先顶上，避免头像旁空一块 */
        fallbackName?: string | null
        /** 登录态变化信号：递增即重新读取账号资料 */
        revision?: number
        /** 浏览器授权进行中：登录入口显示转圈并禁用重复点击 */
        authorizing?: boolean
    }>(),
    { fallbackName: null, revision: 0, authorizing: false },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开自己的主页，可指定初始页签 */
    me: [tab: 'bookmarks' | 'following' | 'followers' | 'history']
    /** 同步收藏资料库 */
    sync: []
    /** 打开设置页登录 */
    settings: []
    /** 打开系统浏览器完成 Pixiv 授权 */
    signin: []
    /** 取消等待中的浏览器授权 */
    cancel: []
}>()

/** 卡片是否展开。 */
const open = ref(false)

/** 本地模式：不请求上游账号资料，只显示宿主缓存的昵称。 */
const offline = usePixivOfflineMode()

/** 账号资料：未登录或本地模式时清空，失败静默（信息卡不是页面主内容）。 */
const {
    profile: me,
    loading,
    reload,
} = usePixivProfile<PixivMe>({
    enabled: () => props.configured && !offline.value,
    load: () => getPixivMe(),
})

/** 展示用昵称：账号资料优先，其次宿主的登录态缓存。 */
const displayName = computed<string>(() => me.value?.userName || props.fallbackName || '')

/** 头像地址；没有资料时为 null。 */
const avatarUrl = computed<string | null>(() => me.value?.avatarUrl ?? null)

/**
 * 从账号卡打开我的主页指定页签。
 *
 * @param tab 页签
 * @returns 无
 */
function openTab(tab: 'bookmarks' | 'following' | 'followers' | 'history'): void {
    // 资料还没回来时先引导去设置登录，避免打开一个必然报错的空主页。
    if (!me.value?.userId) {
        open.value = false
        emit('settings')
        return
    }
    open.value = false
    emit('me', tab)
}

watch(
    () => [props.configured, props.revision, offline.value] as const,
    () => {
        void reload()
    },
)

onMounted(() => {
    void reload()
})
</script>

<template>
    <PxPopover
        v-if="props.configured"
        v-model:open="open"
        :title="t('pixiv.account.title')"
        placement="bottomRight"
    >
        <template #trigger>
            <button type="button" class="account__trigger" :aria-label="t('pixiv.account.title')">
                <PixivAvatar
                    :url="avatarUrl"
                    :name="displayName"
                    placeholder="P"
                    fallback-class="account__initial"
                    :retry-label="t('pixiv.thumb.retry')"
                />
            </button>
        </template>
        <div class="account">
            <div class="account__banner" aria-hidden="true" />
            <div class="account__head">
                <span class="account__avatar">
                    <PixivAvatar
                        :url="avatarUrl"
                        :name="displayName"
                        placeholder="P"
                        fallback-class="account__initial"
                        :retry-label="t('pixiv.thumb.retry')"
                    />
                </span>
                <span class="account__identity">
                    <span class="account__name">{{
                        displayName || t('pixiv.account.unnamed')
                    }}</span>
                    <span v-if="me?.account" class="account__handle">@{{ me.account }}</span>
                    <PxSpin v-if="loading" size="small" />
                </span>
            </div>
            <div v-if="me && me.totalWorks > 0" class="account__stats">
                <span class="account__stat">
                    <span class="account__stat-value">{{ me.totalWorks }}</span>
                    <span class="account__stat-label">{{ t('pixiv.account.works') }}</span>
                </span>
            </div>
            <div class="account__links">
                <button type="button" class="account__link" @click="openTab('bookmarks')">
                    {{ t('pixiv.me.bookmarks') }}
                </button>
                <button type="button" class="account__link" @click="openTab('following')">
                    {{ t('pixiv.me.following') }}
                </button>
                <button type="button" class="account__link" @click="openTab('followers')">
                    {{ t('pixiv.me.followers') }}
                </button>
                <button type="button" class="account__link" @click="openTab('history')">
                    {{ t('pixiv.me.history') }}
                </button>
            </div>
            <div class="account__actions">
                <PxButton size="small" block @click="emit('sync')">
                    {{ t('pixiv.account.sync') }}
                </PxButton>
                <PxButton size="small" block @click="emit('settings')">
                    {{ t('pixiv.account.settings') }}
                </PxButton>
            </div>
        </div>
    </PxPopover>

    <!-- 未登录：头像位置改成登录入口，直接拉起浏览器授权；等待中再点一次即取消。 -->
    <button
        v-else
        type="button"
        class="account__trigger account__trigger--guest"
        :aria-label="props.authorizing ? t('pixiv.authorizeCancel') : t('pixiv.account.signIn')"
        :title="props.authorizing ? t('pixiv.authorizeCancel') : t('pixiv.account.signIn')"
        @click="props.authorizing ? emit('cancel') : emit('signin')"
    >
        <PxSpin v-if="props.authorizing" size="small" />
        <PxPixivLogo v-else :size="20" />
    </button>
</template>

<style scoped>
.account__trigger {
    position: relative;
    display: inline-flex;
    width: var(--px-control-h-md);
    height: var(--px-control-h-md);
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    padding: 0;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-3);
    cursor: pointer;
    aspect-ratio: 1;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.account__trigger:hover {
    border-color: var(--px-color-border);
    background: var(--px-color-bg-3);
}

/* 客人态与登录后共用同一个 40×40 圆角头像位，切换登录状态不挤动页头。 */
.account__trigger--guest {
    background: color-mix(in srgb, var(--px-color-pixiv-brand) 8%, var(--px-color-bg-3));
}

/* 没有头像时用昵称首字顶替，避免头像位出现一块空骨架。 */
.account__initial {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--px-color-brand);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
}

.account {
    display: flex;
    min-width: 260px;
    flex-direction: column;
    gap: var(--px-space-12);
}

/* 顶部品牌色横幅，头像与资料向上叠压，避免卡片像一张纯列表。 */
.account__banner {
    height: 64px;
    margin: calc(var(--px-space-8) * -1) calc(var(--px-space-8) * -1) 0;
    border-radius: var(--px-radius-12);
    background:
        radial-gradient(
            circle at 18% 0%,
            color-mix(in srgb, var(--px-color-brand) 55%, transparent),
            transparent 62%
        ),
        linear-gradient(
            135deg,
            color-mix(in srgb, var(--px-color-brand) 22%, var(--px-color-bg-2)),
            var(--px-color-bg-2)
        );
}

.account__head {
    display: flex;
    align-items: flex-end;
    gap: var(--px-space-12);
    margin-block-start: calc(var(--px-space-24) * -1);
    padding-inline: var(--px-space-4);
}

.account__avatar {
    position: relative;
    display: inline-flex;
    width: 56px;
    height: 56px;
    flex: 0 0 56px;
    overflow: hidden;
    border: 2px solid var(--px-color-bg-1);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-3);
    box-shadow: var(--px-shadow-2);
}

.account__identity {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.account__name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.account__handle {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.account__stats {
    display: flex;
    gap: var(--px-space-16);
    padding-block: var(--px-space-8);
    border-block: 1px solid var(--px-color-border-subtle);
}

.account__stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.account__stat-value {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-variant-numeric: tabular-nums;
    font-weight: var(--px-font-weight-medium);
}

.account__stat-label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.account__links {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--px-space-4);
}

.account__link {
    min-height: 30px;
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
}

.account__link:hover {
    border-color: var(--px-color-brand);
    color: var(--px-color-text-1);
}

.account__actions {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

@media (prefers-reduced-motion: reduce) {
    .account__trigger {
        transition: none;
    }
}
</style>
