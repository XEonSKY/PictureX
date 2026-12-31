<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import type { PixivMe } from '../../contracts'
import PxPixivLogo from '../../design-system/components/PxPixivLogo.vue'
import PxSpin from '../../design-system/components/PxSpin.vue'
import PixivAvatar from './PixivAvatar.vue'
import { getPixivMe } from '../api/pixiv'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'
import { usePixivProfile } from '../lib/pixiv-profile'
import { usePixivOfflineMode } from '../lib/pixiv-offline'

/**
 * Pixiv 页头右上角账号头像入口。
 *
 * 已登录时点击头像直接进入个人页面，不再弹出账号资料卡；
 * 未登录时头像位变成登录入口，直接拉起浏览器授权，等待中再点一次即取消。
 */
const props = withDefaults(
    defineProps<{
        /** 是否已登录；未登录时退化成登录入口 */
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
    /** 打开自己的个人页面 */
    me: []
    /** 打开系统浏览器完成 Pixiv 授权 */
    signin: []
    /** 取消等待中的浏览器授权 */
    cancel: []
}>()

/** 本地模式：不请求上游账号资料，只显示宿主缓存的昵称。 */
const offline = usePixivOfflineMode()

/**
 * 账号资料：只取头像与昵称；头像与封面属于账号身份，不受本地/在线开关影响。
 */
const { profile: me, reload } = usePixivProfile<PixivMe>({
    enabled: () => props.configured,
    load: () => getPixivMe(),
    describeError: (caught) => describeIpcError(caught, t('pixiv.account.loadFailed')),
})

/** 展示用昵称：账号资料优先，其次宿主的登录态缓存，最后占位。 */
const displayName = computed<string>(
    () => me.value?.userName || props.fallbackName || t('pixiv.account.unnamed'),
)

/** 头像地址；没有资料时为 null。 */
const avatarUrl = computed<string | null>(() => me.value?.avatarUrl ?? null)
/** 已落盘的头像签名地址；离线与网络失败时优先使用。 */
const avatarLocalUrl = computed<string | null>(() => me.value?.avatarLocalUrl ?? null)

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
    <button
        v-if="props.configured"
        type="button"
        class="account__trigger"
        :aria-label="t('pixiv.account.title')"
        :title="displayName"
        @click="emit('me')"
    >
        <PixivAvatar
            :url="avatarUrl"
            :local-url="avatarLocalUrl"
            :name="displayName"
            placeholder="P"
            fallback-class="account__initial"
            :retry-label="t('pixiv.thumb.retry')"
        />
    </button>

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
    transition: border-color var(--px-motion-fast) var(--px-ease-standard);
}

.account__trigger:hover {
    border-color: var(--px-color-border);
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
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

@media (prefers-reduced-motion: reduce) {
    .account__trigger {
        transition: none;
    }
}
</style>
