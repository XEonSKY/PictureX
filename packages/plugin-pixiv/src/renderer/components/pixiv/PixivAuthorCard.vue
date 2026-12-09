<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PixivAuthorDetail } from '@picturex/contracts'
import { PxButton, PxIcon } from '@xeonsky/app-ui'
import PixivAvatar from './PixivAvatar.vue'
import { getPixivAuthor, refreshPixivAuthorProfile, setPixivFollowing } from '../../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { usePixivProfile } from '../../lib/pixiv-profile'

/**
 * 抽屉里的作者卡片：头像、昵称、账号与关注按钮。
 *
 * 每次换作品都会重新补全一次作者资料：local 记录里的关注状态可能是很久以前写下的，
 * 直接沿用会让按钮显示与账号实际状态不一致。补全带 refresh，强制回源一次上游作者页；
 * 未登录或请求失败时按钮置为不可用并给出可读提示，不把异常抛到界面上。
 * 点击卡片主体走跨视图导航打开作者页，由调用方决定是否收起查看器。
 */
const props = withDefaults(
    defineProps<{
        /** 作者键：数字作者 ID，或 name:<昵称> 的仅本地键 */
        authorKey: string
        /** 当前作品号：同一作者的下一件作品也要重新判定，因此参与刷新条件 */
        illustId: string
        /** 列表或详情里已知的作者昵称，资料未到时先顶着 */
        name?: string
    }>(),
    { name: '' },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 请求打开作者页 */
    navigate: [authorKey: string]
}>()

/** 关注写入中。 */
const followBusy = ref(false)
/** 关注失败文案。 */
const followError = ref<string | null>(null)

/** 作者键是否为上游数字 ID：仅本地键没有账号，在线能力一律关闭。 */
const onlineKey = computed<boolean>(() => /^\d+$/.test(props.authorKey.trim()))

/** 作者资料：数字键强制回源补全，仅本地键只读本地；失败后退回本地资料。 */
const { profile, loading, error, reload } = usePixivProfile<PixivAuthorDetail>({
    enabled: () => props.authorKey.trim() !== '',
    load: () =>
        onlineKey.value
            ? refreshPixivAuthorProfile(props.authorKey.trim(), true)
            : getPixivAuthor(props.authorKey.trim()),
    fallback: () => getPixivAuthor(props.authorKey.trim()),
    describeError: (caught) => {
        if (caught instanceof Error && caught.message.trim() !== '') {
            return caught.message
        }
        return t('common.error')
    },
})

/** 作者昵称：资料优先，其次调用方给的兜底昵称。 */
const displayName = computed<string>(() => {
    const local = profile.value?.userName.trim() ?? ''
    return local !== '' ? local : props.name.trim()
})

/** 上游账号（@handle）；未补全时为空串。 */
const account = computed<string>(() => profile.value?.account.trim() ?? '')

/** 头像本地签名地址；离线优先使用。 */
const avatarLocalUrl = computed<string | null>(() => profile.value?.avatarLocalUrl ?? null)

/** 头像原始地址（pximg）；没有时用首字占位。 */
const avatarUrl = computed<string | null>(() => profile.value?.avatarUrl ?? null)

/** 是否已关注。 */
const following = computed<boolean>(() => profile.value?.following === true)

/** 关注按钮是否可用：有上游作者 ID、资料已刷新且没有错误。 */
const canFollow = computed<boolean>(
    () => onlineKey.value && profile.value !== null && error.value === null,
)

/** 卡片底部的状态提示：加载中、失败原因或仅本地可用的说明。 */
const hint = computed<string | null>(() => {
    if (loading.value) {
        return t('common.loading')
    }
    if (!onlineKey.value) {
        return t('pixiv.viewer.authorLocalOnly')
    }
    if (error.value !== null) {
        // 作品已被上游删除时补全会连带 404：这不是错误状态，说明作者资料也一起不可用即可。
        return t('pixiv.viewer.authorUnavailable')
    }
    return null
})

/**
 * 切换关注状态：先乐观更新，失败时回滚并给出原因。
 *
 * @returns 无
 */
async function toggleFollow(): Promise<void> {
    const current = profile.value
    if (!current || followBusy.value || !canFollow.value) {
        return
    }
    const previous = current.following
    followBusy.value = true
    followError.value = null
    profile.value = { ...current, following: !previous }
    try {
        const result = await setPixivFollowing(props.authorKey.trim(), !previous)
        profile.value = { ...(profile.value ?? current), following: result.following }
    } catch (caught) {
        profile.value = { ...current, following: previous }
        followError.value =
            caught instanceof Error && caught.message
                ? caught.message
                : t('pixiv.author.followFailed')
    } finally {
        followBusy.value = false
    }
}

/**
 * 打开作者页：把作者键交给调用方，由它决定关闭查看器。
 *
 * @returns 无
 */
function openAuthor(): void {
    const key = props.authorKey.trim()
    if (key === '') {
        return
    }
    emit('navigate', key)
}

// 换作品或换作者都重新判定一次：同一作者的下一件作品也要刷新关注状态。
watch(
    () => [props.authorKey, props.illustId] as const,
    () => {
        followError.value = null
        followBusy.value = false
        void reload()
    },
    { immediate: true },
)
</script>

<template>
    <section class="pixiv-author-card">
        <div
            class="pixiv-author-card__main"
            role="button"
            tabindex="0"
            :aria-label="t('pixiv.viewer.openAuthor')"
            @click="openAuthor"
            @keydown.enter.prevent="openAuthor"
            @keydown.space.prevent="openAuthor"
        >
            <span class="pixiv-author-card__avatar">
                <PixivAvatar
                    :local-url="avatarLocalUrl"
                    :url="avatarUrl"
                    :name="displayName"
                    fallback-class="pixiv-author-card__initial"
                />
            </span>
            <span class="pixiv-author-card__meta">
                <span class="pixiv-author-card__name" :title="displayName">
                    {{ displayName || '—' }}
                </span>
                <span v-if="account" class="pixiv-author-card__account">@{{ account }}</span>
            </span>
        </div>
        <div class="pixiv-author-card__actions">
            <!-- 关注 = 次要按钮：未关注中性描边，已关注强调色描边 + 实心星标。 -->
            <PxButton
                class="pixiv-btn pixiv-btn--follow"
                size="small"
                :class="{ 'pixiv-btn--on': following }"
                :loading="followBusy"
                :disabled="!canFollow || followBusy"
                :aria-pressed="following"
                @click="toggleFollow"
            >
                <PxIcon :name="following ? 'star-filled' : 'star'" :size="14" />
                <span class="pixiv-btn__text">
                    {{ following ? t('pixiv.author.unfollow') : t('pixiv.author.follow') }}
                </span>
            </PxButton>
        </div>
        <!-- 失败原因只作为提示条的悬停说明：卡片上直接摊原始报错会把一张正常卡片画成错误块。 -->
        <p v-if="followError" class="pixiv-author-card__alert" role="alert">{{ followError }}</p>
        <p
            v-else-if="hint"
            class="pixiv-author-card__hint"
            role="status"
            :title="error ?? undefined"
        >
            {{ hint }}
        </p>
    </section>
</template>

<style scoped>
.pixiv-author-card {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-glass-inner);
}

html[data-visuals='performance'] .pixiv-author-card {
    background: var(--px-color-media-veil-strong);
}

/* 主体整块可点：头像与文字一起跳作者页，关注按钮单独拦截点击。 */
.pixiv-author-card__main {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    align-items: center;
    gap: var(--px-space-8);
    border-radius: var(--px-radius-8);
    cursor: pointer;
}

.pixiv-author-card__main:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.pixiv-author-card__avatar {
    position: relative;
    display: block;
    overflow: hidden;
    width: 40px;
    height: 40px;
    flex: 0 0 auto;
    border-radius: var(--px-radius-12);
    background: var(--px-color-media-fill);
}

.pixiv-author-card__initial {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-14);
    font-weight: 600;
}

.pixiv-author-card__meta {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv-author-card__name {
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-14);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-author-card__account {
    overflow: hidden;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-author-card__actions {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-4);
}

/* 与抽屉里其余次要按钮同一套描边：不用 primary 实心块。 */
.pixiv-author-card__actions :deep(.pixiv-btn.ant-btn) {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    box-shadow: none;
}

.pixiv-author-card__actions :deep(.pixiv-btn.ant-btn:hover:not(:disabled)) {
    border-color: var(--px-color-media-border-bright);
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

.pixiv-author-card__actions :deep(.pixiv-btn--on.ant-btn) {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 26%, var(--px-color-media-fill));
    color: var(--px-color-media-ink-1);
}

.pixiv-author-card__actions :deep(.pixiv-btn.ant-btn:disabled) {
    border-color: var(--px-color-media-line);
    background: transparent;
    color: var(--px-color-media-ink-2);
    opacity: 0.55;
}

.pixiv-author-card__hint,
.pixiv-author-card__alert {
    margin: 0;
    flex: 1 0 100%;
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.pixiv-author-card__hint {
    color: var(--px-color-media-ink-2);
}

.pixiv-author-card__alert {
    color: var(--px-color-danger-fg);
}
</style>
