<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import type { SystemMessage } from '../contracts'
import PxButton from '../design-system/components/PxButton.vue'
import PxEmpty from '../design-system/components/PxEmpty.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxPageHeader from '../design-system/components/PxPageHeader.vue'
import PxStatePanel from '../design-system/components/PxStatePanel.vue'
import PxSwitch from '../design-system/components/PxSwitch.vue'
import {
    deleteSystemMessage,
    listSystemMessages,
    markSystemMessagesRead,
} from '../util/api/messages'
import { refreshMessagesUnread, useMessagesStore } from '../util/messages-store'
import { isShellView, requestView } from '../util/navigation'
import { formatDateTime } from '../util/format'
import { localizeMessageText } from '../util/system-message'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'
import { resetScrollTop, useNavHome } from '../util/use-nav-home'

/**
 * 系统消息中心。
 *
 * 消息来自引擎的任务结果、更新提示与维护提醒：支持未读筛选、逐条/全部已读、
 * 删除与分页加载；点击带 link 的消息会先标记已读再跳转对应页面。
 */
const emit = defineEmits<{
    /** 请求切换视图 */
    navigate: [view: 'tasks' | 'settings' | 'pixiv' | 'albums']
}>()

/** 消息列表整页滚动容器：侧栏回到首页时复位到顶部。 */
const pageRef = ref<HTMLElement | null>(null)

/** 消息列表。 */
const items = ref<SystemMessage[]>([])
/** 下一页游标。 */
const nextCursor = ref<string | null>(null)
/** 未读数（以接口为准，同步到侧栏角标）。 */
const { unread } = useMessagesStore()
/** 只看未读。 */
const unreadOnly = ref(false)
/** 首屏加载中。 */
const loading = ref(false)
/** 追加页加载中。 */
const loadingMore = ref(false)
/** 错误文案。 */
const error = ref<string | null>(null)
/** 操作提示。 */
const notice = ref<string | null>(null)
/** 请求序号：筛选切换后丢弃旧响应。 */
let requestId = 0
/** 提示自动消失定时器。 */
let noticeTimer: number | undefined
/** 引擎事件订阅句柄。 */
let unsubscribeEvents: (() => void) | undefined
/** 任务事件后的刷新防抖。 */
let refreshTimer: number | undefined

/** 是否还有更多。 */
const hasMore = computed<boolean>(() => nextCursor.value !== null)

/**
 * 格式化时间。
 *
 * @param value 时间戳
 * @returns 本地日期时间
 */
function formatTime(value: number): string {
    return formatDateTime(value)
}

/**
 * 读取第一页。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    const current = ++requestId
    loading.value = true
    error.value = null
    try {
        const page = await listSystemMessages({
            limit: 30,
            ...(unreadOnly.value ? { unreadOnly: true } : {}),
        })
        if (current !== requestId) {
            return
        }
        items.value = page.items
        nextCursor.value = page.nextCursor
        unread.value = page.unread
    } catch (caught) {
        if (current === requestId) {
            error.value = describeIpcError(caught, t('common.error'))
        }
    } finally {
        if (current === requestId) {
            loading.value = false
        }
    }
}

/**
 * 追加下一页。
 *
 * @returns 无
 */
async function loadMore(): Promise<void> {
    const cursor = nextCursor.value
    if (!cursor || loadingMore.value || loading.value) {
        return
    }
    const current = requestId
    loadingMore.value = true
    try {
        const page = await listSystemMessages({
            limit: 30,
            cursor,
            ...(unreadOnly.value ? { unreadOnly: true } : {}),
        })
        if (current !== requestId) {
            return
        }
        items.value = [...items.value, ...page.items]
        nextCursor.value = page.nextCursor
        unread.value = page.unread
    } catch (caught) {
        // 过期请求（切页/刷新后）不得再写提示（UI-25）。
        if (current !== requestId) {
            return
        }
        flash(describeIpcError(caught, t('common.error')))
    } finally {
        if (current === requestId) {
            loadingMore.value = false
        }
    }
}

/**
 * 显示一次性提示。
 *
 * @param text 文案
 * @returns 无
 */
function flash(text: string): void {
    notice.value = text
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
    }
    noticeTimer = window.setTimeout(() => {
        notice.value = null
        noticeTimer = undefined
    }, 2400)
}

/**
 * 逐条标记已读。
 *
 * @param message 目标消息
 * @returns 无
 */
async function markRead(message: SystemMessage): Promise<void> {
    if (message.read) {
        return
    }
    try {
        const result = await markSystemMessagesRead({ ids: [message.id] })
        message.read = true
        message.readAt = Date.now()
        unread.value = result.unread
    } catch {
        // 标记失败不阻塞跳转，下次进入列表会重新拉取。
    }
}

/**
 * 全部标记已读。
 *
 * @returns 无
 */
async function markAllRead(): Promise<void> {
    try {
        const result = await markSystemMessagesRead({ all: true })
        for (const message of items.value) {
            message.read = true
            message.readAt = message.readAt ?? Date.now()
        }
        unread.value = result.unread
        flash(t('messages.allRead'))
    } catch (caught) {
        flash(describeIpcError(caught, t('common.error')))
    }
}

/**
 * 点击消息：标记已读并按 link 跳转。
 *
 * @param message 目标消息
 * @returns 无
 */
function openMessage(message: SystemMessage): void {
    void markRead(message)
    // 旧消息里可能仍保存着已合并的 library 链接：统一落到相册页的全局相册。
    const target = message.link === 'library' ? 'albums' : message.link
    if (
        target &&
        isShellView(target) &&
        (target === 'tasks' || target === 'settings' || target === 'pixiv' || target === 'albums')
    ) {
        requestView(target)
        emit('navigate', target)
    }
}

/**
 * 删除一条消息。
 *
 * @param message 目标消息
 * @returns 无
 */
async function removeMessage(message: SystemMessage): Promise<void> {
    try {
        await deleteSystemMessage(message.id)
        items.value = items.value.filter((item) => item.id !== message.id)
        await refreshMessagesUnread()
        flash(t('messages.removed'))
    } catch (caught) {
        flash(describeIpcError(caught, t('common.error')))
    }
}

/**
 * 消息级别对应的图标。
 *
 * @param level 级别
 * @returns 图标名
 */
function levelIcon(level: SystemMessage['level']): 'info' | 'warning' | 'star-filled' {
    if (level === 'error' || level === 'warning') {
        return 'warning'
    }
    return level === 'success' ? 'star-filled' : 'info'
}

watch(unreadOnly, () => {
    void load()
})

// 侧栏点击「消息」：回到消息列表顶部。
useNavHome({
    view: 'messages',
    reset: () => resetScrollTop(() => pageRef.value),
})

/**
 * 订阅引擎任务事件（防抖刷新列表）。
 *
 * @returns 退订句柄
 */
function subscribeTaskEvents(): () => void {
    return window.picturex.engine.onEvent((event) => {
        if (event.type !== 'task.status') {
            return
        }
        if (refreshTimer !== undefined) {
            window.clearTimeout(refreshTimer)
        }
        // 任务刚结束写消息与查询可能同拍，延后一拍再刷新。
        refreshTimer = window.setTimeout(() => {
            refreshTimer = undefined
            void load()
        }, 500)
    })
}

onMounted(() => {
    void load()
    unsubscribeEvents = subscribeTaskEvents()
})

onActivated(() => {
    // KeepAlive 复用时重新拉取并恢复事件订阅；首次挂载由 onMounted 负责。
    if (unsubscribeEvents !== undefined) {
        return
    }
    requestId += 1
    void load()
    unsubscribeEvents = subscribeTaskEvents()
})

onDeactivated(() => {
    // 隐藏期间不再响应任务事件与续期提示。
    unsubscribeEvents?.()
    unsubscribeEvents = undefined
    requestId += 1
    // 失活时清掉挂起的刷新定时器，避免隐藏页继续触发拉取（UI-25）。
    if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer)
        refreshTimer = undefined
    }
})

onBeforeUnmount(() => {
    unsubscribeEvents?.()
    unsubscribeEvents = undefined
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
        noticeTimer = undefined
    }
    if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer)
        refreshTimer = undefined
    }
})
</script>

<template>
    <section ref="pageRef" class="messages px-page-scroll">
        <PxPageHeader :title="t('messages.title')">
            <template #subtitle>
                {{ t('messages.subtitle', { unread: unread ?? 0 }) }}
            </template>
            <template #actions>
                <label class="messages__filter">
                    <PxSwitch v-model="unreadOnly" />
                    <span>{{ t('messages.unreadOnly') }}</span>
                </label>
                <PxButton size="small" :disabled="(unread ?? 0) === 0" @click="markAllRead">
                    {{ t('messages.markAll') }}
                </PxButton>
                <PxIconButton :label="t('common.refresh')" :loading="loading" @click="load">
                    <PxIcon name="refresh" :size="16" />
                </PxIconButton>
            </template>
        </PxPageHeader>

        <p v-if="notice" class="messages__notice" role="status">{{ notice }}</p>
        <PxStatePanel
            v-if="error && items.length === 0"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <div v-else-if="loading && items.length === 0" class="messages__loading" role="status">
            {{ t('common.loading') }}
        </div>
        <div v-else-if="items.length === 0" class="px-empty-fill">
            <PxEmpty icon="star" :description="t('messages.empty')" />
        </div>
        <ul v-else class="messages__list" role="list">
            <li
                v-for="message in items"
                :key="message.id"
                class="message"
                :class="{ 'message--unread': !message.read }"
            >
                <button type="button" class="message__hit" @click="openMessage(message)">
                    <span class="message__icon" :class="`message__icon--${message.level}`">
                        <PxIcon :name="levelIcon(message.level)" :size="16" />
                    </span>
                    <span class="message__body">
                        <span class="message__head">
                            <span class="message__title">{{
                                localizeMessageText(message.title)
                            }}</span>
                            <span v-if="!message.read" class="message__dot" aria-hidden="true" />
                            <span class="message__time">{{ formatTime(message.createdAt) }}</span>
                        </span>
                        <span v-if="message.body" class="message__text">{{
                            localizeMessageText(message.body)
                        }}</span>
                    </span>
                </button>
                <PxIconButton
                    class="message__remove"
                    size="small"
                    type="text"
                    :label="t('messages.remove')"
                    @click="removeMessage(message)"
                >
                    <PxIcon name="trash" :size="14" />
                </PxIconButton>
            </li>
        </ul>

        <div v-if="hasMore" class="messages__more">
            <PxButton size="small" :loading="loadingMore" @click="loadMore">
                {{ t('common.more') }}
            </PxButton>
        </div>
    </section>
</template>

<style scoped>
.messages {
    gap: var(--px-space-12);
}

.messages__filter {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.messages__notice {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.messages__loading {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.messages__list {
    display: flex;
    margin: 0;
    padding: 0;
    flex-direction: column;
    gap: var(--px-space-8);
    list-style: none;
}

.message {
    position: relative;
    display: flex;
    align-items: stretch;
    gap: var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
    transition: border-color var(--px-motion-fast) var(--px-ease-standard);
}

.message:hover {
    border-color: var(--px-color-border);
}

.message--unread {
    border-color: color-mix(in srgb, var(--px-color-brand) 28%, var(--px-color-border-subtle));
    background: color-mix(in srgb, var(--px-color-brand) 4%, var(--px-color-bg-1));
}

.message__hit {
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: flex-start;
    gap: var(--px-space-12);
    padding: var(--px-space-12) var(--px-space-16);
    border: 0;
    border-radius: var(--px-radius-16);
    background: transparent;
    color: inherit;
    cursor: pointer;
    font-family: inherit;
    text-align: start;
}

.message__icon {
    display: inline-flex;
    width: 32px;
    height: 32px;
    flex: 0 0 32px;
    align-items: center;
    justify-content: center;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
}

.message__icon--success {
    background: color-mix(in srgb, var(--px-color-success) 16%, transparent);
    color: var(--px-color-success-fg);
}

.message__icon--warning {
    background: color-mix(in srgb, var(--px-color-warning) 16%, transparent);
    color: var(--px-color-warning-fg);
}

.message__icon--error {
    background: color-mix(in srgb, var(--px-color-danger) 16%, transparent);
    color: var(--px-color-danger-fg);
}

.message__body {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-4);
}

.message__head {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: var(--px-space-8);
}

.message__title {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.message__dot {
    width: 6px;
    height: 6px;
    flex: 0 0 6px;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
}

.message__time {
    margin-inline-start: auto;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.message__text {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
    overflow-wrap: anywhere;
}

.message__remove {
    flex: 0 0 auto;
    align-self: center;
    margin-inline-end: var(--px-space-8);
}

.messages__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-8);
}
</style>
