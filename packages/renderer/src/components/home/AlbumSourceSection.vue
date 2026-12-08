<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AlbumSummary } from '@picturex/contracts'
import { PxButton, PxIcon } from '@xeonsky/app-ui'
import { rescanLinkedAlbum } from '../../lib/engine'
import { t } from '../../lib/i18n'
import SettingsRow from '../settings/SettingsRow.vue'
import SettingsSection from '../settings/SettingsSection.vue'
import { describeIpcError } from '../../lib/ipc-error'

/** 组件属性。 */
const props = defineProps<{
    /** 当前相册。 */
    album: AlbumSummary
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 相册信息更新。 */
    updated: [album: AlbumSummary]
    /** 请求移除相册（解除关联），确认框由危险操作分区负责。 */
    remove: []
}>()

/** 是否为关联文件夹相册；相册包的媒体在相册目录内。 */
const linked = computed<boolean>(() => props.album.kind === 'linked')

/** 重新扫描进行中。 */
const rescanning = ref<boolean>(false)

/** 重新扫描结果或失败提示。 */
const rescanNotice = ref<string | null>(null)

/**
 * 重新扫描关联相册的源目录。
 *
 * @returns 无
 */
async function rescan(): Promise<void> {
    if (rescanning.value) {
        return
    }
    rescanning.value = true
    rescanNotice.value = null
    try {
        const result = await rescanLinkedAlbum(props.album.id)
        rescanNotice.value = t('album.linkedRescanDone', {
            added: result.added,
            removed: result.removed,
        })
        emit('updated', { ...props.album, assetCount: props.album.assetCount + result.added })
    } catch (caught) {
        rescanNotice.value = describeIpcError(caught, t('common.error'))
    } finally {
        rescanning.value = false
    }
}

/** 请求移除/解除关联，确认框统一由危险操作分区弹出。 */
function requestRemove(): void {
    emit('remove')
}
</script>

<template>
    <SettingsSection
        v-if="linked"
        :title="t('album.linkedSection')"
        :hint="t('album.linkedSectionHint')"
    >
        <code class="source__path px-selectable">{{ props.album.rootPath ?? '—' }}</code>
        <div class="source__actions">
            <PxButton size="small" :loading="rescanning" :disabled="rescanning" @click="rescan">
                <PxIcon name="refresh" :size="14" />
                {{ t('album.linkedRescan') }}
            </PxButton>
            <PxButton size="small" danger @click="requestRemove">
                <PxIcon name="close" :size="14" />
                {{ t('album.settings.unlink') }}
            </PxButton>
        </div>
        <p v-if="rescanNotice" class="source__notice" role="status">{{ rescanNotice }}</p>
    </SettingsSection>

    <SettingsSection v-else :title="t('album.mode.owned')" :hint="t('album.settings.packageHint')">
        <SettingsRow :label="t('album.settings.path')">
            <span class="source__value">{{ t('album.settings.state.owned') }}</span>
        </SettingsRow>
    </SettingsSection>
</template>

<style scoped>
.source__path {
    display: block;
    overflow: hidden;
    padding: var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-family: ui-monospace, monospace;
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 操作行与上方行的间距由分区正文 gap 提供，这里不再叠外边距。 */
.source__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.source__notice {
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.source__value {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}
</style>
