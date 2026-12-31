<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AlbumInfoStats, AlbumSummary, EngineEvent } from '../../contracts'
import { getAlbumInfoStats } from '../../util/engine'
import { formatDateTime } from '../../util/format'
import { t } from '../../util/i18n'
import SettingsRow from '../settings/SettingsRow.vue'
import SettingsSection from '../settings/SettingsSection.vue'

/** 组件属性。 */
const props = defineProps<{
    /** 当前相册。 */
    album: AlbumSummary
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 相册信息更新。 */
    updated: [album: AlbumSummary]
}>()

/** 相册目录当前是否可达。 */
const online = computed<boolean>(() => props.album.status === 'online')

/** 相册形态文案：相册包或关联文件夹。 */
const kindLabel = computed<string>(() =>
    t(props.album.kind === 'owned' ? 'album.settings.state.owned' : 'album.settings.state.linked'),
)

/** 可达状态文案。 */
const stateLabel = computed<string>(() =>
    online.value ? t('album.settings.state.online') : t('album.settings.state.offline'),
)

/** 媒体构成文案：图片与视频分开计数。 */
const mediaText = computed<string>(() =>
    t('album.settings.mediaCountValue', {
        images: props.album.imageCount,
        videos: props.album.videoCount,
    }),
)

/** 最后更新时间文案。 */
const updatedText = computed<string>(() => formatDateTime(props.album.updatedAt))

/** 最近一次读取的统计；未返回前按 0 / 总数占位。 */
const stats = ref<AlbumInfoStats | null>(null)
/** 读取序号：切换相册后丢弃过期响应。 */
let statsToken = 0
/** 引擎事件订阅取消函数。 */
let unsubscribe: (() => void) | undefined
/** 统计刷新合并定时器。 */
let statsTimer: ReturnType<typeof setTimeout> | undefined
/** 分析任务运行时统计频繁变化，合并到固定间隔刷新。 */
const statsRefreshMs = 800

/** 读取当前相册的统计。 */
async function loadStats(): Promise<void> {
    const token = ++statsToken
    try {
        const next = await getAlbumInfoStats(props.album.id)
        if (token === statsToken) {
            stats.value = next
        }
    } catch {
        // 统计读取失败不影响相册信息其它行；保留上一次的值。
    }
}

/** 合并短时间内的多次刷新请求。 */
function scheduleStatsRefresh(): void {
    if (statsTimer !== undefined) {
        return
    }
    statsTimer = setTimeout(() => {
        statsTimer = undefined
        void loadStats()
    }, statsRefreshMs)
}

/**
 * 监听分析任务与图库变化，及时刷新已完成分析数。
 *
 * @param event 引擎事件
 * @returns 无
 */
function onEngineEvent(event: EngineEvent): void {
    if (event.type === 'library.changed') {
        if (event.albumId === props.album.id) {
            scheduleStatsRefresh()
        }
        return
    }
    if (
        (event.type === 'task.progress' || event.type === 'task.status') &&
        event.taskType === 'analyze'
    ) {
        scheduleStatsRefresh()
    }
}

/** 已完成分析文案。 */
const analyzedText = computed<string>(() =>
    t('album.settings.progressValue', {
        done: stats.value?.analyzed.done ?? 0,
        total: stats.value?.analyzed.total ?? props.album.assetCount,
    }),
)

/** 本地 Pixiv 数据文案。 */
const localPixivText = computed<string>(() =>
    t('album.settings.progressValue', {
        done: stats.value?.localPixiv.done ?? 0,
        total: stats.value?.localPixiv.total ?? props.album.assetCount,
    }),
)

watch(
    () => props.album.id,
    () => {
        stats.value = null
        void loadStats()
    },
)

onMounted(() => {
    void loadStats()
    unsubscribe = window.picturex.engine.onEvent(onEngineEvent)
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = undefined
    if (statsTimer !== undefined) {
        clearTimeout(statsTimer)
        statsTimer = undefined
    }
})
</script>

<template>
    <SettingsSection :title="t('album.settings.info')">
        <header class="overview__head">
            <h3 class="overview__name">{{ props.album.name }}</h3>
            <div class="overview__badges">
                <span class="overview__badge">{{ kindLabel }}</span>
                <span
                    class="overview__badge"
                    :class="online ? 'overview__badge--ok' : 'overview__badge--bad'"
                >
                    {{ stateLabel }}
                </span>
            </div>
        </header>

        <SettingsRow :label="t('album.settings.assets')">
            <span class="overview__value">
                {{ t('album.items', { count: props.album.assetCount }) }}
            </span>
        </SettingsRow>
        <SettingsRow :label="t('album.settings.mediaCount')">
            <span class="overview__value">{{ mediaText }}</span>
        </SettingsRow>
        <SettingsRow :label="t('album.settings.analyzed')">
            <span class="overview__value px-num">{{ analyzedText }}</span>
        </SettingsRow>
        <SettingsRow :label="t('album.settings.localPixiv')">
            <span class="overview__value px-num">{{ localPixivText }}</span>
        </SettingsRow>
        <SettingsRow :label="t('album.settings.updatedAt')">
            <span class="overview__value">{{ updatedText }}</span>
        </SettingsRow>
        <SettingsRow :label="t('album.settings.albumId')">
            <code class="overview__code px-selectable">{{ props.album.id }}</code>
        </SettingsRow>
    </SettingsSection>
</template>

<style scoped>
.overview__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8) var(--px-space-12);
}

.overview__name {
    margin: 0;
    min-width: 0;
    flex: 1 1 200px;
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    line-height: 26px;
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.overview__badges {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.overview__badge {
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
}

.overview__badge--ok {
    background: color-mix(in srgb, var(--px-color-success) 12%, transparent);
    color: var(--px-color-success-fg);
}

.overview__badge--bad {
    background: color-mix(in srgb, var(--px-color-danger) 12%, transparent);
    color: var(--px-color-danger-fg);
}

.overview__value {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.overview__code {
    overflow: hidden;
    max-width: 100%;
    padding: var(--px-space-2) var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-family: ui-monospace, monospace;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
