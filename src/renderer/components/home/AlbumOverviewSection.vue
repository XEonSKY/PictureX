<script setup lang="ts">
import { computed } from 'vue'
import type { AlbumSummary } from '../../contracts'
import { formatDateTime } from '../../util/format'
import { t } from '../../util/i18n'
import { PixivAlbumModeRow } from '../../pixiv/module'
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

/** 可达状态文案：命中 0.1.0 旧布局时给出升级提示。 */
const stateLabel = computed<string>(() => {
    if (props.album.statusReason === 'legacy-layout') {
        return t('album.settings.state.legacyLayout')
    }
    return online.value ? t('album.settings.state.online') : t('album.settings.state.offline')
})

/** 媒体构成文案：图片与视频分开计数。 */
const mediaText = computed<string>(() =>
    t('album.settings.mediaCountValue', {
        images: props.album.imageCount,
        videos: props.album.videoCount,
    }),
)

/** 最后更新时间文案。 */
const updatedText = computed<string>(() => formatDateTime(props.album.updatedAt))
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
        <SettingsRow :label="t('album.settings.updatedAt')">
            <span class="overview__value">{{ updatedText }}</span>
        </SettingsRow>
        <SettingsRow :label="t('album.settings.albumId')">
            <code class="overview__code px-selectable">{{ props.album.id }}</code>
        </SettingsRow>
        <PixivAlbumModeRow :album="props.album" @updated="emit('updated', $event)" />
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
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
