<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import Button from 'antdv-next/dist/button/index'
import type { PixivMe } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxPixivLogo from '../../design-system/components/PxPixivLogo.vue'
import PxPopover from '../../design-system/components/PxPopover.vue'
import PxSpin from '../../design-system/components/PxSpin.vue'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { getPixivMe } from '../api/pixiv'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'
import { usePixivProfile } from '../lib/pixiv-profile'
import { usePixivOfflineMode } from '../lib/pixiv-offline'

/**
 * Pixiv 账号资料卡（页头右上角）。
 *
 * 参考 Pixiv 官方个人资料弹层：顶部封面横幅、叠压的圆形头像、昵称与 @账号、
 * 关注 / 粉丝 / 作品统计，随后是四个主页入口与「切换账号 / 退出登录」。
 * 头像与封面都经图片代理取本地缓存优先；资料只在登录态变化时重读一次，
 * 读取中给转圈，失败给可读原因与重试。切换与退出属破坏性操作，交宿主确认后执行。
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
    /** 打开系统浏览器完成 Pixiv 授权 */
    signin: []
    /** 取消等待中的浏览器授权 */
    cancel: []
    /** 切换账号：宿主退出当前登录后拉起新账号授权 */
    switch: []
    /** 退出登录：宿主确认后清除本地凭据 */
    logout: []
}>()

/** 卡片是否展开。 */
const open = ref(false)

/** 本地模式：不请求上游账号资料，只显示宿主缓存的昵称。 */
const offline = usePixivOfflineMode()

/**
 * 账号资料：未登录时清空；失败收敛成可读文案并提供重试。
 *
 * 头像与封面属于账号身份，不受「本地 / 在线」库浏览开关影响，因此本地模式同样拉取；
 * getPixivMe 会把头像/封面落进 pack 并返回本地签名地址，之后离线也能直接显示。
 */
const {
    profile: me,
    loading,
    error,
    reload,
} = usePixivProfile<PixivMe>({
    enabled: () => props.configured,
    load: () => getPixivMe(),
    describeError: (caught) => describeIpcError(caught, t('pixiv.account.loadFailed')),
})

/** 展示用昵称：账号资料优先，其次宿主的登录态缓存，最后占位。 */
const displayName = computed<string>(
    () => me.value?.userName || props.fallbackName || t('pixiv.account.unnamed'),
)

/** 上游账号（@handle）；未返回时为空串。 */
const account = computed<string>(() => me.value?.account ?? '')

/** 头像地址；没有资料时为 null。 */
const avatarUrl = computed<string | null>(() => me.value?.avatarUrl ?? null)
/** 已落盘的头像签名地址；离线与网络失败时优先使用。 */
const avatarLocalUrl = computed<string | null>(() => me.value?.avatarLocalUrl ?? null)
/** 封面原始地址；经图片代理展示。 */
const coverUrl = computed<string | null>(() => me.value?.coverUrl ?? null)
/** 已落盘的封面签名地址。 */
const coverLocalUrl = computed<string | null>(() => me.value?.coverLocalUrl ?? null)

/**
 * 统计条目：关注、粉丝与作品数；上游未返回的项自动省略。
 */
const stats = computed<{ value: number; label: string }[]>(() => {
    const source = me.value
    if (!source) {
        return []
    }
    const items: { value: number; label: string }[] = []
    if (source.followingCount !== null) {
        items.push({ value: source.followingCount, label: t('pixiv.account.followingLabel') })
    }
    if (source.followerCount !== null) {
        items.push({ value: source.followerCount, label: t('pixiv.account.followerLabel') })
    }
    if (source.totalWorks > 0) {
        items.push({ value: source.totalWorks, label: t('pixiv.account.worksLabel') })
    }
    return items
})

/**
 * 打开我的主页指定页签，并收起浮层。
 *
 * @param tab 页签
 * @returns 无
 */
function openTab(tab: 'bookmarks' | 'following' | 'followers' | 'history'): void {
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
    <PxPopover v-if="props.configured" v-model:open="open" placement="bottomRight">
        <template #trigger>
            <button type="button" class="account__trigger" :aria-label="t('pixiv.account.title')">
                <PixivAvatar
                    :url="avatarUrl"
                    :local-url="avatarLocalUrl"
                    :name="displayName"
                    placeholder="P"
                    fallback-class="account__initial"
                    :retry-label="t('pixiv.thumb.retry')"
                />
            </button>
        </template>
        <div class="account">
            <!-- 封面横幅：官方资料卡顶图，经代理取本地缓存优先，缺图给占位图标。 -->
            <div class="account__cover">
                <PixivRemoteThumb
                    :local-url="coverLocalUrl"
                    :remote-url="coverUrl"
                    usage="cover"
                    :show-ring="false"
                >
                    <template #fallback>
                        <PxIcon name="picture" :size="24" />
                    </template>
                </PixivRemoteThumb>
            </div>

            <!-- 身份：头像叠压封面下沿，右侧昵称与 @账号。 -->
            <div class="account__head">
                <span class="account__avatar">
                    <PixivAvatar
                        :url="avatarUrl"
                        :local-url="avatarLocalUrl"
                        :name="displayName"
                        placeholder="P"
                        fallback-class="account__initial"
                        :retry-label="t('pixiv.thumb.retry')"
                    />
                </span>
                <span class="account__meta">
                    <span class="account__name">{{ displayName }}</span>
                    <span v-if="account" class="account__handle">@{{ account }}</span>
                    <PxSpin v-else-if="loading" size="small" />
                    <span v-else-if="error" class="account__status account__status--error">
                        {{ error }}
                    </span>
                </span>
            </div>

            <!-- 关注 / 粉丝 / 作品统计。 -->
            <div v-if="stats.length > 0" class="account__stats">
                <span v-for="item in stats" :key="item.label" class="account__stat">
                    <span class="account__stat-value">{{ item.value }}</span>
                    <span class="account__stat-label">{{ item.label }}</span>
                </span>
            </div>

            <!-- 四个主页入口：2×2 网格，复用 AntdvNext Button 并定制为轻量底板。 -->
            <div class="account__links">
                <Button class="account__link" @click="openTab('bookmarks')">
                    {{ t('pixiv.me.bookmarks') }}
                </Button>
                <Button class="account__link" @click="openTab('following')">
                    {{ t('pixiv.me.following') }}
                </Button>
                <Button class="account__link" @click="openTab('followers')">
                    {{ t('pixiv.me.followers') }}
                </Button>
                <Button class="account__link" @click="openTab('history')">
                    {{ t('pixiv.me.history') }}
                </Button>
            </div>

            <!-- 操作：读取失败先给重试；切换与退出均为破坏性，交宿主确认。 -->
            <div class="account__actions">
                <PxButton v-if="error && !loading" type="text" size="small" @click="reload">
                    {{ t('common.retry') }}
                </PxButton>
                <PxButton type="text" size="small" @click="emit('switch')">
                    {{ t('pixiv.account.switch') }}
                </PxButton>
                <PxButton type="text" size="small" danger @click="emit('logout')">
                    {{ t('pixiv.logout') }}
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
    font-weight: var(--px-font-weight-medium);
}

.account {
    display: flex;
    width: 300px;
    flex-direction: column;
    gap: var(--px-space-12);
}

/* 封面横幅：16:6 比例，圆角与卡片一致；缩略图组件绝对定位铺满。 */
.account__cover {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 16 / 6;
    overflow: hidden;
    border-radius: var(--px-radius-16);
    background: linear-gradient(
        120deg,
        color-mix(in srgb, var(--px-color-brand) 20%, var(--px-color-bg-2)) 0%,
        var(--px-color-bg-2) 52%,
        color-mix(in srgb, var(--px-color-pixiv-brand) 18%, var(--px-color-bg-2)) 100%
    );
    color: var(--px-color-text-3);
}

/* 头像叠压封面下沿：负上边距把头像提到横幅与身份行交界处。 */
.account__head {
    display: flex;
    align-items: flex-end;
    gap: var(--px-space-12);
    margin-block-start: calc(var(--px-space-12) * -1);
    padding-inline: var(--px-space-4);
}

.account__avatar {
    position: relative;
    display: inline-flex;
    width: 60px;
    height: 60px;
    flex: 0 0 60px;
    overflow: hidden;
    border: 3px solid var(--px-color-bg-1);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-3);
    box-shadow: var(--px-shadow-2);
}

.account__meta {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
    padding-block-end: var(--px-space-2);
}

.account__name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-bold);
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

.account__status {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.account__status--error {
    color: var(--px-color-danger-fg);
}

/* 统计行：三块等宽轻量底板，数值加粗、标签弱化。 */
.account__stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--px-space-8);
}

.account__stat {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: color-mix(in srgb, var(--px-color-bg-2) 72%, transparent);
}

.account__stat-value {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-variant-numeric: tabular-nums;
    font-weight: var(--px-font-weight-bold);
    line-height: var(--px-line-height-tight);
}

.account__stat-label {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.account__links {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--px-space-8);
}

/* 主页入口：复用 AntdvNext Button，定制为轻量底板，悬停才点亮品牌色。 */
.account__link.ant-btn {
    display: inline-flex;
    height: auto;
    min-height: 38px;
    align-items: center;
    justify-content: center;
    padding: 0 var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    box-shadow: none;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.account__link.ant-btn:hover {
    border-color: color-mix(in srgb, var(--px-color-brand) 42%, transparent);
    background: color-mix(in srgb, var(--px-color-brand) 8%, var(--px-color-bg-1));
    color: var(--px-color-brand);
}

.account__link.ant-btn:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

/* 操作页脚：顶部分隔线，右对齐的文字按钮，弱化存在感。 */
.account__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--px-space-4);
    padding-block-start: var(--px-space-4);
    border-block-start: 1px solid var(--px-color-border-subtle);
}

@media (prefers-reduced-motion: reduce) {
    .account__trigger,
    .account__link {
        transition: none;
    }
}
</style>
