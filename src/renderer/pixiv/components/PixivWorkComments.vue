<script setup lang="ts">
import type { PixivComment } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxInput from '../../design-system/components/PxInput.vue'
import { t } from '../../util/i18n'
import ViewerDetailSection from '../../components/viewer/ViewerDetailSection.vue'
import PixivAvatar from './PixivAvatar.vue'
import { formatCommentTime } from '../lib/pixiv-viewer/use-work-comments'

/**
 * 作品评论区块：只渲染评论列表、翻页与输入框。
 *
 * 评论状态由父组件里的 useWorkComments 持有，这里通过 props/emits 交互，
 * 抽屉关闭再打开时不会丢掉已加载的评论。
 */
const props = defineProps<{
    /** 当前作品的评论 */
    comments: PixivComment[]
    /** 下一页游标；null 表示没有更多 */
    cursor: string | null
    /** 首屏加载中 */
    loading: boolean
    /** 翻页加载中 */
    more: boolean
    /** 加载或发布失败原因 */
    error: string | null
    /** 发送中 */
    posting: boolean
}>()

const emit = defineEmits<{
    /** 加载下一页 */
    'load-more': []
    /** 发送顶层评论 */
    post: []
}>()

/** 评论输入框内容；由父组件持有，抽屉重开时保留未发送草稿。 */
const draft = defineModel<string>('draft', { default: '' })
</script>

<template>
    <ViewerDetailSection media :title="t('pixiv.comments.title')">
        <p v-if="props.loading" class="pixiv-drawer__hint">
            {{ t('common.loading') }}
        </p>
        <p v-else-if="props.error" class="pixiv-drawer__hint" role="alert">
            {{ props.error }}
        </p>
        <ul v-else-if="props.comments.length > 0" class="pixiv-drawer__comments">
            <li v-for="item in props.comments" :key="item.id" class="pixiv-drawer__comment">
                <span class="pixiv-drawer__comment-avatar">
                    <PixivAvatar
                        :url="item.avatarUrl"
                        :name="item.userName"
                        fallback-class="pixiv-drawer__comment-initial"
                    />
                </span>
                <div class="pixiv-drawer__comment-body">
                    <span class="pixiv-drawer__comment-head">
                        <span class="pixiv-drawer__comment-name">{{ item.userName }}</span>
                        <time v-if="item.created" class="pixiv-drawer__comment-time">
                            {{ formatCommentTime(item.created) }}
                        </time>
                    </span>
                    <p class="pixiv-drawer__comment-text">{{ item.content }}</p>
                </div>
            </li>
        </ul>
        <p v-else class="pixiv-drawer__hint">{{ t('pixiv.comments.empty') }}</p>
        <div v-if="props.cursor !== null" class="pixiv-drawer__actions">
            <PxButton size="small" type="text" :loading="props.more" @click="emit('load-more')">
                {{ t('pixiv.comments.more') }}
            </PxButton>
        </div>
        <div class="pixiv-drawer__composer">
            <PxInput
                v-model="draft"
                :placeholder="t('pixiv.comments.placeholder')"
                @keydown.enter="emit('post')"
            />
            <PxButton
                size="small"
                :loading="props.posting"
                :disabled="draft.trim() === ''"
                @click="emit('post')"
            >
                {{ t('pixiv.comments.send') }}
            </PxButton>
        </div>
    </ViewerDetailSection>
</template>

<style scoped>
.pixiv-drawer__hint {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.pixiv-drawer__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

/* 评论：头像 28px 固定，正文可换行。 */
.pixiv-drawer__comments {
    display: flex;
    margin: 0;
    padding: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    list-style: none;
}

.pixiv-drawer__comment {
    display: flex;
    align-items: flex-start;
    gap: var(--px-space-8);
}

.pixiv-drawer__comment-avatar {
    position: relative;
    display: block;
    width: 28px;
    height: 28px;
    flex: 0 0 28px;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill);
}

.pixiv-drawer__comment-initial {
    display: flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-drawer__comment-body {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv-drawer__comment-head {
    display: flex;
    align-items: baseline;
    gap: var(--px-space-8);
}

.pixiv-drawer__comment-name {
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-drawer__comment-time {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-11);
    line-height: 16px;
}

.pixiv-drawer__comment-text {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    overflow-wrap: anywhere;
}

.pixiv-drawer__composer {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    margin-top: var(--px-space-8);
}
</style>
