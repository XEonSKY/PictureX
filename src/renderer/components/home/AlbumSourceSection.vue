<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AlbumSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import { rescanLinkedAlbum, setAlbumKind } from '../../util/engine'
import { t } from '../../util/i18n'
import SettingsRow from '../settings/SettingsRow.vue'
import SettingsSection from '../settings/SettingsSection.vue'
import { describeIpcError } from '../../util/ipc-error'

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

/** 形态转换进行中。 */
const converting = ref<boolean>(false)

/** 等待确认的转换目标；null 表示对话框关闭。 */
const confirmKind = ref<'owned' | 'linked' | null>(null)

/**
 * 打开形态转换确认。
 *
 * @param kind 目标形态
 * @returns 无
 */
function requestConvert(kind: 'owned' | 'linked'): void {
    if (converting.value) {
        return
    }
    confirmKind.value = kind
}

/**
 * 执行相册形态转换。
 *
 * @returns 无
 */
async function convert(): Promise<void> {
    const kind = confirmKind.value
    confirmKind.value = null
    if (!kind || converting.value) {
        return
    }
    converting.value = true
    rescanNotice.value = null
    try {
        const updated = await setAlbumKind(props.album.id, kind)
        emit('updated', updated)
        rescanNotice.value = t(
            kind === 'owned' ? 'album.convert.toOwnedDone' : 'album.convert.toLinkedDone',
        )
    } catch (caught) {
        rescanNotice.value = describeIpcError(caught, t('common.error'))
    } finally {
        converting.value = false
    }
}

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
            modified: result.modified,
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
    <SettingsSection :title="t('album.settings.source')">
        <template v-if="linked">
            <SettingsRow :label="t('album.settings.path')" control="grow">
                <code class="source__path px-selectable">{{ props.album.rootPath ?? '—' }}</code>
            </SettingsRow>
            <div class="source__actions">
                <PxButton size="small" :loading="rescanning" :disabled="rescanning" @click="rescan">
                    <PxIcon name="refresh" :size="14" />
                    {{ t('album.linkedRescan') }}
                </PxButton>
                <PxButton
                    size="small"
                    :loading="converting"
                    :disabled="converting"
                    @click="requestConvert('owned')"
                >
                    <PxIcon name="album" :size="14" />
                    {{ t('album.convert.toOwned') }}
                </PxButton>
                <PxButton size="small" danger @click="requestRemove">
                    <PxIcon name="close" :size="14" />
                    {{ t('album.settings.unlink') }}
                </PxButton>
            </div>
            <p class="source__hint">{{ t('album.convert.toOwnedHint') }}</p>
            <p v-if="rescanNotice" class="source__notice" role="status">{{ rescanNotice }}</p>
        </template>

        <template v-else>
            <SettingsRow :label="t('album.settings.path')">
                <span class="source__value">{{ t('album.settings.state.owned') }}</span>
            </SettingsRow>
            <div class="source__actions">
                <PxButton
                    size="small"
                    :loading="converting"
                    :disabled="converting"
                    @click="requestConvert('linked')"
                >
                    <PxIcon name="link" :size="14" />
                    {{ t('album.convert.toLinked') }}
                </PxButton>
            </div>
            <p class="source__hint">{{ t('album.convert.toLinkedHint') }}</p>
            <p v-if="rescanNotice" class="source__notice" role="status">{{ rescanNotice }}</p>
        </template>
    </SettingsSection>

    <PxDialog
        :open="confirmKind !== null"
        :title="t('album.convert.title')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        @confirm="convert"
        @cancel="confirmKind = null"
    >
        <p class="source__confirm">
            {{
                confirmKind === 'owned'
                    ? t('album.convert.toOwnedConfirm', { path: props.album.rootPath ?? '' })
                    : t('album.convert.toLinkedConfirm')
            }}
        </p>
    </PxDialog>
</template>

<style scoped>
.source__path {
    display: block;
    overflow: hidden;
    max-width: 100%;
    padding: var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-family: ui-monospace, monospace;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 操作行与上方行的间距由分区正文 gap 提供，这里不再叠外边距。 */
.source__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.source__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}

.source__notice {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.source__value {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
