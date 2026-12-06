<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { AlbumSummary, SyncConflict, SyncStatus } from '@picturex/contracts'
import { PxButton } from '@picturex/ui'
import {
    clearSyncConflicts,
    compactSync,
    getSyncStatus,
    listSyncConflicts,
    runSync,
} from '../../lib/engine'
import { formatDateTime } from '../../lib/format'
import { t } from '../../lib/i18n'
import { describeIpcError } from '../../lib/ipc-error'
import SettingsRow from '../settings/SettingsRow.vue'
import SettingsSection from '../settings/SettingsSection.vue'

/**
 * 相册同步分区。
 *
 * 展示参与设备、日志段与冲突数；手动触发合并与压缩。
 * 传输层是相册目录本身：共享盘把各设备的日志段带过来，本机只负责读写自己的段。
 */
const props = defineProps<{
    /** 当前相册 */
    album: AlbumSummary
}>()

/** 同步状态。 */
const status = ref<SyncStatus | null>(null)
/** 未处理的冲突。 */
const conflicts = ref<SyncConflict[]>([])
/** 首次读取中。 */
const loading = ref(true)
/** 正在执行的操作。 */
const busy = ref<'sync' | 'compact' | 'clear' | null>(null)
/** 错误提示。 */
const error = ref<string | null>(null)
/** 操作结果提示。 */
const notice = ref<string | null>(null)

/** 最近同步时间文案。 */
const lastSyncedText = computed(() => {
    const value = status.value?.lastSyncedAt
    return value ? formatDateTime(value) : t('album.settings.sync.never')
})

/** 是否显示冲突列表。 */
const hasConflicts = computed(() => (status.value?.conflicts ?? 0) > 0)

/**
 * 重新读取状态与冲突。
 *
 * @returns 无
 */
async function refresh(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        status.value = await getSyncStatus(props.album.id)
        conflicts.value = (await listSyncConflicts(props.album.id)).items
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 执行一次同步。
 *
 * @returns 无
 */
async function syncNow(): Promise<void> {
    if (busy.value) {
        return
    }
    busy.value = 'sync'
    error.value = null
    notice.value = null
    try {
        const result = await runSync(props.album.id)
        notice.value = t('album.settings.sync.result', {
            applied: result.applied,
            skipped: result.skipped,
            conflicts: result.conflicts,
            ignored: result.ignored,
        })
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = null
    }
}

/**
 * 压缩相册：生成新快照并清理日志段。
 *
 * @returns 无
 */
async function compactNow(): Promise<void> {
    if (busy.value) {
        return
    }
    busy.value = 'compact'
    error.value = null
    notice.value = null
    try {
        const result = await compactSync(props.album.id)
        notice.value = t('album.settings.sync.compactResult', {
            revision: result.revision,
            removed: result.removedSegments,
        })
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = null
    }
}

/**
 * 清除合并冲突。
 *
 * @returns 无
 */
async function clearNow(): Promise<void> {
    if (busy.value) {
        return
    }
    busy.value = 'clear'
    error.value = null
    notice.value = null
    try {
        const result = await clearSyncConflicts(props.album.id)
        notice.value = t('album.settings.sync.clearResult', { removed: result.removed })
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = null
    }
}

onMounted(() => {
    void refresh()
})

watch(
    () => props.album.id,
    () => {
        void refresh()
    },
)
</script>

<template>
    <SettingsSection
        :title="t('album.settings.sync.title')"
        :hint="t('album.settings.sync.hint')"
        wide
    >
        <template #actions>
            <PxButton size="small" :disabled="busy !== null" @click="syncNow">
                {{
                    busy === 'sync'
                        ? t('album.settings.sync.running')
                        : t('album.settings.sync.run')
                }}
            </PxButton>
            <PxButton size="small" :disabled="busy !== null" @click="compactNow">
                {{
                    busy === 'compact'
                        ? t('album.settings.sync.compacting')
                        : t('album.settings.sync.compact')
                }}
            </PxButton>
        </template>

        <p v-if="error" class="sync__error" role="alert">{{ error }}</p>
        <p v-else-if="notice" class="sync__notice" role="status">{{ notice }}</p>
        <p v-if="loading" class="sync__hint">{{ t('common.loading') }}</p>

        <template v-else-if="status">
            <SettingsRow :label="t('album.settings.sync.lastSynced')" :hint="lastSyncedText">
                <span class="sync__value">
                    {{ t('album.settings.sync.device', { id: status.deviceId }) }}
                </span>
            </SettingsRow>
            <SettingsRow
                :label="t('album.settings.sync.devices')"
                :hint="t('album.settings.sync.segments', { count: status.journalSegments })"
            >
                <span class="sync__value">{{ status.devices.length }}</span>
            </SettingsRow>
            <SettingsRow
                :label="t('album.settings.sync.conflicts')"
                :hint="t('album.settings.sync.corrupted', { count: status.corruptedSegments })"
            >
                <span class="sync__value" :class="{ 'sync__value--warn': hasConflicts }">
                    {{ status.conflicts }}
                </span>
            </SettingsRow>
            <SettingsRow
                :label="t('album.settings.sync.compactLabel')"
                :hint="t('album.settings.sync.compactHint')"
            >
                <span class="sync__value">{{ t('album.settings.sync.compactValue') }}</span>
            </SettingsRow>

            <div v-if="hasConflicts" class="sync__conflicts">
                <div class="sync__conflicts-head">
                    <p class="sync__conflicts-title">
                        {{ t('album.settings.sync.conflictTitle') }}
                    </p>
                    <PxButton size="small" type="text" :disabled="busy !== null" @click="clearNow">
                        {{ t('album.settings.sync.clearConflicts') }}
                    </PxButton>
                </div>
                <ul class="sync__conflict-list">
                    <li v-for="item in conflicts" :key="item.id">
                        <span class="sync__conflict-entity">{{ item.entity }}</span>
                        <span class="sync__conflict-key">{{ item.key }}</span>
                        <span class="sync__conflict-time">{{
                            formatDateTime(item.createdAt)
                        }}</span>
                    </li>
                </ul>
            </div>
        </template>
    </SettingsSection>
</template>

<style scoped>
.sync__value {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
}

.sync__value--warn {
    color: var(--px-color-warning-fg);
}

.sync__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.sync__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.sync__notice {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.sync__conflicts {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-8);
}

.sync__conflicts-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
}

.sync__conflicts-title {
    margin: 0;
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-bold);
}

.sync__conflict-list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--px-font-size-12);
}

.sync__conflict-list li {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
}

.sync__conflict-entity {
    color: var(--px-color-text-2);
}
</style>
