<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { PxButton, PxSelect, PxTag } from '@picturex/ui'
import { exportPixivData, getPixivStatus, syncPixivLibrary } from '../../api/pixiv'
import { getSettings, saveSettings } from '@picturex/renderer/lib/engine'
import { formatBytes } from '@picturex/renderer/lib/format'
import { t } from '@picturex/renderer/lib/i18n'
import SettingsRow from '@picturex/renderer/components/settings/SettingsRow.vue'
import SettingsSection from '@picturex/renderer/components/settings/SettingsSection.vue'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/**
 * Pixiv 维护区。
 *
 * 原先挂在作品页页头的「更多」菜单统一搬到这里：同步、导出、
 * 收藏可见性与历史数据修复都属于设置动作，不该占浏览页的页头。
 */
const emit = defineEmits<{
    /** 数据发生变化，宿主可刷新状态 */
    changed: []
}>()

/** 当前收藏可见性。 */
const restrict = ref<'public' | 'private'>('private')
/** 已登录时才允许执行维护动作。 */
const configured = ref(false)
/** 同步发起中。 */
const syncing = ref(false)
/** 导出中。 */
const exporting = ref(false)
/** 导出结果。 */
const exported = ref<{ path: string; bytes: number } | null>(null)
/** 一行状态提示。 */
const notice = ref<string | null>(null)
/** 一行错误提示。 */
const error = ref<string | null>(null)

/** 收藏可见性选项。 */
const restrictOptions = [
    { label: t('pixiv.menu.restrictPrivate'), value: 'private' },
    { label: t('pixiv.menu.restrictPublic'), value: 'public' },
]

/**
 * 读取登录态与收藏可见性。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    try {
        const [status, settings] = await Promise.all([getPixivStatus(), getSettings()])
        configured.value = status.configured
        restrict.value = settings.pixivBookmarkRestrict
    } catch {
        configured.value = false
    }
}

/**
 * 发起收藏资料库同步。
 *
 * @returns 无
 */
async function sync(): Promise<void> {
    if (syncing.value) {
        return
    }
    syncing.value = true
    error.value = null
    notice.value = null
    try {
        await syncPixivLibrary()
        notice.value = t('pixiv.maintenance.syncStarted')
        emit('changed')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        syncing.value = false
    }
}

/**
 * 导出本地数据 zip。
 *
 * @returns 无
 */
async function exportData(): Promise<void> {
    if (exporting.value) {
        return
    }
    exporting.value = true
    error.value = null
    notice.value = null
    try {
        const result = await exportPixivData()
        exported.value = result
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        exporting.value = false
    }
}

/**
 * 保存收藏可见性。
 *
 * @param value 可见性
 * @returns 无
 */
async function changeRestrict(value: string): Promise<void> {
    const next = value === 'public' ? 'public' : 'private'
    if (next === restrict.value) {
        return
    }
    try {
        const settings = await getSettings()
        const saved = await saveSettings({ ...settings, pixivBookmarkRestrict: next })
        restrict.value = saved.pixivBookmarkRestrict
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    }
}

onMounted(() => {
    void load()
})
</script>

<template>
    <SettingsSection :title="t('pixiv.maintenance.title')" wide>
        <SettingsRow :label="t('pixiv.menu.sync')">
            <PxButton :loading="syncing" :disabled="!configured || syncing" @click="sync">
                {{ t('pixiv.menu.sync') }}
            </PxButton>
        </SettingsRow>

        <SettingsRow
            :label="t('pixiv.menu.restrictPrivate')"
            :hint="t('pixiv.maintenance.restrictHint')"
        >
            <PxSelect
                :model-value="restrict"
                :options="restrictOptions"
                :max-width="200"
                @update:model-value="changeRestrict"
            />
        </SettingsRow>

        <SettingsRow :label="t('pixiv.menu.export')" :hint="t('pixiv.maintenance.exportHint')">
            <PxButton :loading="exporting" @click="exportData">
                {{ t('pixiv.menu.export') }}
            </PxButton>
        </SettingsRow>

        <div v-if="exported" class="pixiv-maintenance__export" role="status">
            <PxTag>{{ formatBytes(exported.bytes) }}</PxTag>
            <span class="pixiv-maintenance__path px-selectable">{{ exported.path }}</span>
        </div>
        <p v-if="notice" class="pixiv-maintenance__ok" role="status">{{ notice }}</p>
        <p v-if="error" class="pixiv-maintenance__error" role="alert">{{ error }}</p>
    </SettingsSection>
</template>

<style scoped>
.pixiv-maintenance__export {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-8) 0;
}

.pixiv-maintenance__path {
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-maintenance__ok {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.pixiv-maintenance__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.pixiv-maintenance__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
}
</style>
