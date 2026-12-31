<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxTag from '../../design-system/components/PxTag.vue'
import type { PixivUserPage } from '../../contracts'
import PixivAvatar from './PixivAvatar.vue'
import PixivCollectionPage from './PixivCollectionPage.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { loadPixivImageUrl } from './pixiv-images'
import { listPixivRelatedUsers } from '../api/pixiv'
import type { PixivWorkOpenRequest } from '../lib/pixiv-viewer'
import { usePixivAuthorProfile } from '../lib/pixiv-data'
import { usePixivOfflineMode } from '../lib/pixiv-offline'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/**
 * 作者页：资料区 + 跟随全局来源的作品区。
 *
 * 资料来自本地缓存，缺资料时用「补全资料」按钮向上游拉一次；
 * 作品列表不再自带页签：来源一律跟随页面顶栏的「本地 / 在线」开关，
 * 本地只读本地库，在线直接读上游，切换开关即整块重建。
 *
 * 作者键可能是 `name:<昵称>`：库里 user_id 为空的历史数据只能按昵称汇总，
 * 这类作者没有上游 ID，资料补全与在线作品都不可用，只列本地作品。
 */
const props = defineProps<{
    /** 作者键：数字作者 ID，或 `name:<昵称>` 的仅本地键 */
    userId: string
    /** 列表里已知的作者昵称，首帧先显示 */
    userName: string
    /** 列表侧已知的在线能力：false 表示只有本地数据 */
    online: boolean
    /** 数据来源：跟随页面顶栏的「本地 / 在线」开关 */
    source: 'local' | 'online'
    /** 本地列表刷新信号 */
    revision: number
    /** 资料补全信号，递增即强制重抓一次 */
    profileRevision: number
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 返回作品库 */
    back: []
    /** 打开作品查看器：带上当前可见队列与点击项下标 */
    select: [request: PixivWorkOpenRequest]
    /** 批量下载 */
    download: [illustIds: string[]]
    /** 一次性提示 */
    notice: [message: string]
    /** 在线作品列表失败：透传给页面累计连续失败 */
    error: [message: string]
    /** 在线作品列表从失败中恢复：透传给页面清零计数 */
    recovered: []
    /** 打开相关画师的作者页 */
    'related-author': [target: { userId: string; userName: string; online: boolean }]
}>()

/** 本地模式：不请求上游资料与相关画师。 */
const offline = usePixivOfflineMode()

/** 相关画师：与当前作者相似的上游画师，只在在线象限出现。 */
const relatedUsers = ref<PixivUserPage['items']>([])
/** 相关画师请求代次：切本地或换作者后丢弃过期响应。 */
let relatedToken = 0

// 换作者、切来源或登录态变化时重拉相关画师；本地模式与纯本地键直接跳过。
watch(
    () => [props.userId, offline.value] as const,
    async ([userId, isOffline]) => {
        const token = ++relatedToken
        relatedUsers.value = []
        if (isOffline || !/^\d+$/.test(userId.trim())) {
            return
        }
        try {
            const items = (await listPixivRelatedUsers(userId.trim(), { limit: 12 })).items
            if (token === relatedToken) {
                relatedUsers.value = items
            }
        } catch {
            if (token === relatedToken) {
                relatedUsers.value = []
            }
        }
    },
    { immediate: true },
)

/** 作者资料：读取、补全与关注都由数据层承担。 */
const {
    detail,
    error,
    profileBusy,
    load,
    completeProfile: completeProfileData,
    toggleFollow: toggleFollowData,
} = usePixivAuthorProfile({
    userId: () => props.userId,
    profileRevision: () => props.profileRevision,
})

/** 关注写入中。 */
const followBusy = ref(false)

/** 显示用昵称。 */
const displayName = computed<string>(() => detail.value?.userName || props.userName)
/** 头像回退字符：昵称首字，避免头像缺失时留空白方块。 */
const avatarInitial = computed<string>(() => displayName.value.trim().slice(0, 1).toUpperCase())
/** 是否已关注。 */
const following = computed<boolean>(() => detail.value?.following === true)

/** 本次作者页是否已经自动尝试过补全，避免失败后无限重试。 */
const autoCompleteTried = ref(false)

watch(
    () => [props.userId, offline.value, detail.value] as const,
    () => {
        if (
            offline.value ||
            !detail.value ||
            complete.value ||
            profileBusy.value ||
            !onlineAvailable.value
        ) {
            return
        }
        if (autoCompleteTried.value) {
            return
        }
        autoCompleteTried.value = true
        void completeProfileData()
    },
    { immediate: true },
)

watch(
    () => [props.userId, props.source] as const,
    () => {
        autoCompleteTried.value = false
    },
)
/** 资料是否完整。 */
const complete = computed<boolean>(() => detail.value?.complete === true)
/** 该作者是否有上游 ID：详情优先，详情未到时用列表侧给出的判断。 */
const onlineAvailable = computed<boolean>(() => detail.value?.online ?? props.online)
/** 是否处于在线象限；没有上游 ID 时「在线不可用」的提示只在这一象限出现。 */
const onlineSource = computed<boolean>(() => props.source === 'online')

/** 远程封面经代理后的签名地址；本地封面缺失时用它兜底。 */
const remoteCover = ref<string | null>(null)

watch(
    () => [detail.value?.coverThumbUrl, detail.value?.coverRemoteUrl, offline.value] as const,
    ([local, remote, isOffline]) => {
        remoteCover.value = null
        if (local || isOffline || !remote) {
            return
        }
        void loadPixivImageUrl(remote, { usage: 'cover' }).then((url) => {
            remoteCover.value = url
        })
    },
    { immediate: true },
)

/** 作者页背景：优先本地封面，本地缺失时用代理后的远程封面；都缺失时只用主题底色。 */
const headStyle = computed<Record<string, string>>(() => {
    const style: Record<string, string> = {}
    const cover = offline.value ? null : (detail.value?.coverThumbUrl ?? remoteCover.value)
    if (cover) {
        style['--collection-cover'] = `url("${cover}")`
    }
    return style
})

/**
 * 补全作者资料。
 *
 * @returns 无
 */
async function completeProfile(): Promise<void> {
    if (await completeProfileData()) {
        emit('notice', t('pixiv.author.profileUpdated'))
    }
}

/**
 * 切换关注状态。
 *
 * @returns 无
 */
async function toggleFollow(): Promise<void> {
    if (followBusy.value || !detail.value) {
        return
    }
    followBusy.value = true
    try {
        await toggleFollowData(!following.value)
    } catch (caught) {
        emit('notice', describeIpcError(caught, t('common.error')))
    } finally {
        followBusy.value = false
    }
}
</script>

<template>
    <PixivCollectionPage
        class="author"
        :title="displayName"
        :id="props.userId"
        kind="author"
        :source="props.source"
        :revision="props.revision"
        :has-detail="detail !== null"
        :error="error"
        :online-available="onlineAvailable"
        :head-style="headStyle"
        @back="emit('back')"
        @select="emit('select', $event)"
        @download="emit('download', $event)"
        @notice="emit('notice', $event)"
        @retry="load"
        @error="emit('error', $event)"
        @recovered="emit('recovered')"
    >
        <!-- 关注按钮做成右上角图标按钮，在线开关由集合页外壳渲染在其左侧。 -->
        <template #actions>
            <button
                v-if="detail && onlineAvailable"
                type="button"
                class="author__follow"
                :class="{ 'author__follow--on': following }"
                :aria-label="following ? t('pixiv.author.unfollow') : t('pixiv.author.follow')"
                :title="following ? t('pixiv.author.unfollow') : t('pixiv.author.follow')"
                :disabled="followBusy"
                @click="toggleFollow"
            >
                <PxIcon :name="following ? 'heart-filled' : 'heart'" :size="16" />
            </button>
        </template>
        <template #profile>
            <div class="author__profile">
                <div class="author__identity">
                    <span class="author__avatar">
                        <!-- 有头像才取图；本地作者没有上游头像时直接显示昵称首字。 -->
                        <PixivRemoteThumb
                            v-if="detail?.avatarUrl || detail?.avatarLocalUrl"
                            :local-url="detail?.avatarLocalUrl"
                            :remote-url="detail?.avatarUrl"
                            usage="avatar"
                            :retry-label="t('pixiv.thumb.retry')"
                            eager
                        >
                            <template #fallback>
                                <span v-if="avatarInitial" class="author__avatar-initial">
                                    {{ avatarInitial }}
                                </span>
                                <PxIcon v-else name="picture" :size="20" />
                            </template>
                        </PixivRemoteThumb>
                        <span v-else-if="avatarInitial" class="author__avatar-initial">
                            {{ avatarInitial }}
                        </span>
                        <PxIcon v-else name="picture" :size="20" />
                    </span>
                    <div class="author__meta">
                        <div class="author__name-row">
                            <span class="author__name">{{ displayName }}</span>
                            <span v-if="detail?.account" class="author__account">
                                @{{ detail.account }}
                            </span>
                        </div>
                        <div
                            v-if="
                                (!complete && onlineAvailable) || (!onlineAvailable && onlineSource)
                            "
                            class="author__actions"
                        >
                            <!-- 没有上游 ID 时补全资料没有意义，直接说明原因。 -->
                            <PxButton
                                v-if="!complete && onlineAvailable"
                                size="small"
                                :loading="profileBusy"
                                :disabled="profileBusy"
                                @click="completeProfile"
                            >
                                {{ t('pixiv.author.complete') }}
                            </PxButton>
                            <!-- 只有在线象限才提示「没有上游 ID」：本地象限本来就不需要 ID。 -->
                            <span
                                v-if="!onlineAvailable && onlineSource"
                                class="author__offline-note"
                            >
                                {{ t('pixiv.author.localOnlyHint') }}
                            </span>
                        </div>
                    </div>
                </div>
                <p v-if="detail?.comment" class="author__comment" :title="detail.comment">
                    {{ detail.comment }}
                </p>
                <p v-else class="author__comment author__comment--empty">
                    {{ t('pixiv.author.noComment') }}
                </p>
                <div class="author__stats">
                    <PxTag>{{ t('pixiv.author.works', { count: detail?.works ?? 0 }) }}</PxTag>
                    <PxTag>{{ t('pixiv.author.pages', { count: detail?.localPages ?? 0 }) }}</PxTag>
                    <PxTag>{{
                        t('pixiv.author.assets', { count: detail?.assetCount ?? 0 })
                    }}</PxTag>
                    <PxTag v-if="(detail?.totalWorks ?? 0) > 0">
                        {{ t('pixiv.author.totalWorks', { count: detail?.totalWorks ?? 0 }) }}
                    </PxTag>
                </div>
                <!-- 相关画师：与当前作者相似的上游画师，点击直接进入其作者页。 -->
                <div v-if="relatedUsers.length > 0" class="author__related">
                    <p class="author__related-title">{{ t('pixiv.author.relatedAuthors') }}</p>
                    <div v-px-scrollbar class="author__related-row">
                        <button
                            v-for="user in relatedUsers"
                            :key="user.userId"
                            type="button"
                            class="author__related-item"
                            :title="user.userName"
                            @click="
                                emit('related-author', {
                                    userId: user.userId,
                                    userName: user.userName,
                                    online: true,
                                })
                            "
                        >
                            <span class="author__related-avatar">
                                <PixivAvatar
                                    :url="user.avatarUrl"
                                    :name="user.userName"
                                    fallback-class="author__related-initial"
                                />
                            </span>
                            <span class="author__related-name">{{ user.userName }}</span>
                        </button>
                    </div>
                </div>
            </div>
        </template>
    </PixivCollectionPage>
</template>

<style scoped>
.author {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow: hidden;
}

.author__profile {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

/* 身份行：方形大圆角头像 + 昵称/账号。 */
.author__identity {
    display: flex;
    min-width: 0;
    align-items: flex-start;
    gap: var(--px-space-12);
}

.author__avatar {
    position: relative;
    display: flex;
    width: 84px;
    height: 84px;
    flex: 0 0 84px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border: 3px solid var(--px-color-bg-1);
    border-radius: 22px;
    background: var(--px-color-bg-3);
}

/* 头像缺失时用昵称首字占位，不留空白方块。 */
.author__avatar-initial {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-22);
    font-weight: var(--px-font-weight-bold);
    line-height: 1;
}

.author__meta {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-4);
    padding-block-start: var(--px-space-2);
}

.author__name-row {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--px-space-8);
}

.author__name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    line-height: 26px;
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.author__account {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.author__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

/* 关注图标按钮：与封面上的返回按钮同一套玻璃质感，固定在横幅右上角。 */
.author__follow {
    display: inline-flex;
    width: 32px;
    height: 32px;
    flex: 0 0 32px;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid color-mix(in srgb, var(--px-color-media-ink-1) 22%, transparent);
    border-radius: 20px;
    background: color-mix(in srgb, var(--px-color-media-stage) 35%, transparent);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(180%);
    box-shadow:
        inset 0 1px 0 color-mix(in srgb, var(--px-color-media-ink-1) 35%, transparent),
        var(--px-color-media-shadow-1);
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.author__follow:hover {
    background: color-mix(in srgb, var(--px-color-media-stage) 55%, transparent);
}

.author__follow--on {
    color: color-mix(in srgb, var(--px-color-brand) 70%, var(--px-color-media-ink-1));
}

.author__follow:disabled {
    cursor: default;
    opacity: 0.6;
}

/* 仅本地作者的说明：占住操作区，语气是提示而不是错误。 */
.author__offline-note {
    max-width: 320px;
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.author__comment {
    display: -webkit-box;
    max-height: calc(20px * 4);
    margin: 0;
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
    white-space: pre-wrap;
    word-break: break-word;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
}

.author__comment--empty {
    color: var(--px-color-text-4);
}

.author__stats {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.author__related {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    margin-top: var(--px-space-12);
}

.author__related-title {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.author__related-row {
    display: flex;
    gap: var(--px-space-8);
    overflow-x: auto;
}

.author__related-item {
    display: flex;
    width: 72px;
    flex: 0 0 72px;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-4);
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
}

.author__related-avatar {
    position: relative;
    display: block;
    width: 48px;
    height: 48px;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.author__related-initial {
    display: flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-16);
    line-height: 24px;
}

.author__related-name {
    max-width: 100%;
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
    line-height: 16px;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
