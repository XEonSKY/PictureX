<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxTag from '../../design-system/components/PxTag.vue'
import PixivCollectionPage from './PixivCollectionPage.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import type { PixivWorkOpenRequest } from '../lib/pixiv-viewer'
import { usePixivTagProfile } from '../lib/pixiv-data'
import { usePixivOfflineMode } from '../lib/pixiv-offline'
import { t } from '../../util/i18n'

/**
 * 标签页：标签资料 + 跟随全局来源的作品区。
 *
 * 资料只做本地聚合与译名补全，作品列表与作者页完全同构：不再自带页签，
 * 来源一律跟随页面顶栏的「本地 / 在线」开关，切换即整块重建。
 */
const props = defineProps<{
    /** 标签原文 */
    tag: string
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
}>()

/** 本地模式：只用本地代表图，不回源在线推荐图与资料。 */
const offline = usePixivOfflineMode()

/** 标签资料、代表图与补全动作由数据层承担。 */
const {
    detail,
    error,
    profileBusy,
    coverLocalUrl,
    coverRemoteUrl,
    load,
    completeProfile: completeProfileData,
} = usePixivTagProfile({
    tag: () => props.tag,
    profileRevision: () => props.profileRevision,
})

/** 是否已补全。 */
const complete = computed<boolean>(() => detail.value?.complete === true)

/**
 * 是否还缺标签详情图标。
 *
 * 旧版本只用标签搜索补过译名/搜索首图：这类记录 `coverFetchedAt` 为 0，
 * 需要再用标签详情接口补一次图标；已抓取但上游没有配图的标签时间戳非 0，不再重试。
 */
const iconPending = computed<boolean>(
    () =>
        detail.value !== null &&
        detail.value.coverSource === 'placeholder' &&
        detail.value.coverFetchedAt === 0,
)

/** 本次标签页是否已经自动尝试过补全，避免失败后无限重试。 */
const autoCompleteTried = ref(false)

watch(
    () => [props.tag, offline.value, detail.value] as const,
    () => {
        if (
            offline.value ||
            !detail.value ||
            (complete.value && !iconPending.value) ||
            profileBusy.value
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
    () => [props.tag, props.source] as const,
    () => {
        autoCompleteTried.value = false
    },
)
/** 译名：来自标签资料表。 */
const translated = computed<string>(() => detail.value?.translatedName ?? '')

/**
 * 补全标签资料。
 *
 * @returns 无
 */
async function completeProfile(): Promise<void> {
    if (await completeProfileData()) {
        emit('notice', t('pixiv.tag.profileUpdated'))
    }
}
</script>

<template>
    <PixivCollectionPage
        class="tag-page"
        :title="props.tag"
        :id="props.tag"
        kind="tag"
        :source="props.source"
        :revision="props.revision"
        :has-detail="detail !== null"
        :error="error"
        @back="emit('back')"
        @select="emit('select', $event)"
        @download="emit('download', $event)"
        @notice="emit('notice', $event)"
        @retry="load"
        @error="emit('error', $event)"
        @recovered="emit('recovered')"
    >
        <template #actions>
            <PxButton
                v-if="detail && !complete"
                size="small"
                :loading="profileBusy"
                :disabled="profileBusy"
                @click="completeProfile"
            >
                {{ t('pixiv.tag.complete') }}
            </PxButton>
        </template>
        <template #profile>
            <!-- 资料区：代表图 + 译名（有译名时与原文并列），下面一行是本地统计。 -->
            <div class="tag-page__profile">
                <span class="tag-page__cover">
                    <PixivRemoteThumb
                        :local-url="coverLocalUrl"
                        :remote-url="coverRemoteUrl"
                        usage="cover"
                        :retry-label="t('pixiv.thumb.retry')"
                        eager
                    >
                        <template #fallback>
                            <PxIcon name="tag" :size="20" />
                        </template>
                    </PixivRemoteThumb>
                </span>
                <div class="tag-page__info">
                    <p class="tag-page__names">
                        <span class="tag-page__origin">{{ props.tag }}</span>
                        <span v-if="translated" class="tag-page__translated">
                            {{ translated }}
                        </span>
                    </p>
                    <div class="tag-page__stats">
                        <PxTag>{{ t('pixiv.author.works', { count: detail?.works ?? 0 }) }}</PxTag>
                        <PxTag>{{
                            t('pixiv.author.pages', { count: detail?.localPages ?? 0 })
                        }}</PxTag>
                        <PxTag>{{
                            t('pixiv.author.assets', { count: detail?.assetCount ?? 0 })
                        }}</PxTag>
                    </div>
                </div>
            </div>
        </template>
    </PixivCollectionPage>
</template>

<style scoped>
.tag-page {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow: hidden;
}

.tag-page__profile {
    display: flex;
    align-items: flex-start;
    gap: var(--px-space-12);
}

/* 代表图固定 64px：与作者页头像同尺寸，两页切换时版面不跳。 */
.tag-page__cover {
    position: relative;
    display: flex;
    width: 64px;
    height: 64px;
    flex: 0 0 64px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-3);
}

.tag-page__info {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-8);
}

.tag-page__origin {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

.tag-page__translated {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.tag-page__stats {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}
</style>
