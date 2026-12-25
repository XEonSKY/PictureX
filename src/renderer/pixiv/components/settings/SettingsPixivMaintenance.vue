<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { PxButton, PxSelect, PxTag } from '../../../design-system'
import { exportPixivData, getPixivStatus, importPixivData, syncPixivLibrary } from '../../api/pixiv'
import { getSettings, saveSettings } from '../../../util/engine'
import { formatBytes } from '../../../util/format'
import { t } from '../../../util/i18n'
import SettingsRow from '../../../components/settings/SettingsRow.vue'
import SettingsSection from '../../../components/settings/SettingsSection.vue'
import { describeIpcError } from '../../../util/ipc-error'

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
/** 导入中。 */
const importing = ref(false)
/** 待确认的导入文件；选择后先展示再确认，避免误覆盖。 */
const importPath = ref<string | null>(null)
/** 导入结果里的备份路径。 */
const importBackup = ref<string | null>(null)
/** 一行状态提示。 */
const notice = ref<string | null>(null)
/** 一行错误提示。 */
const error = ref<string | null>(null)

/** 收藏可见性选项：行标签已说明是「收藏可见性」，选项只给值本身，不再重复前缀。 */
const restrictOptions = [
    { label: t('pixiv.me.private'), value: 'private' },
    { label: t('pixiv.me.public'), value: 'public' },
]

/** 同步节奏选项：越快越容易触发上游限流。 */
const paceOptions = [
    { label: t('pixiv.pace.gentle'), value: 'gentle' },
    { label: t('pixiv.pace.balanced'), value: 'balanced' },
    { label: t('pixiv.pace.fast'), value: 'fast' },
]

/** 当前同步节奏。 */
const pace = ref<'gentle' | 'balanced' | 'fast'>('balanced')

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
        pace.value = settings.pixivSyncPace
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
        const result = await syncPixivLibrary()
        const summary = t('pixiv.synced', { count: result.synced })
        notice.value =
            result.complete === false ? `${summary} ${t('pixiv.syncRemaining')}` : summary
        emit('changed')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        syncing.value = false
    }
}

/**
 * 导出本地数据为 .pixdb。
 *
 * 桌面端先弹保存对话框；用户取消时不产生文件。Web 端没有本地路径可选，
 * 由引擎写到数据目录并使用返回路径。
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
        let targetPath: string | undefined
        if (window.picturex.platform !== 'web') {
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
            const picked = await window.picturex.app.pickSavePath({
                title: t('pixiv.menu.export'),
                defaultName: `pixiv-${stamp}.pixdb`,
                extensions: ['pixdb'],
            })
            if (picked === null) {
                return
            }
            targetPath = picked
        }
        const result = await exportPixivData(targetPath)
        exported.value = result
        notice.value = null
    } catch (caught) {
        error.value = describeIpcError(caught, t('pixiv.maintenance.exportFailed'))
    } finally {
        exporting.value = false
    }
}

/**
 * 选择要导入的 .pixdb，先挂起等用户确认。
 *
 * @returns 无
 */
async function chooseImport(): Promise<void> {
    error.value = null
    notice.value = null
    importBackup.value = null
    try {
        const path = await window.picturex.app.pickFile({
            title: t('pixiv.maintenance.import'),
            extensions: ['pixdb'],
        })
        importPath.value = path
    } catch (caught) {
        error.value = describeIpcError(caught, t('pixiv.maintenance.importFailed'))
    }
}

/**
 * 确认导入选中的 .pixdb。
 *
 * @returns 无
 */
async function confirmImport(): Promise<void> {
    const path = importPath.value
    if (importing.value || path === null) {
        return
    }
    importing.value = true
    error.value = null
    notice.value = null
    try {
        const result = await importPixivData(path)
        importPath.value = null
        importBackup.value = result.backupPath
        notice.value = t('pixiv.maintenance.imported', {
            works: result.counts.pixiv_illusts ?? 0,
        })
        emit('changed')
    } catch (caught) {
        error.value = describeIpcError(caught, t('pixiv.maintenance.importFailed'))
    } finally {
        importing.value = false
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

/**
 * 切换同步节奏：落设置后由引擎按新档位重建客户端。
 *
 * @param value 目标档位
 * @returns 无
 */
async function changePace(value: string): Promise<void> {
    const next = value === 'gentle' || value === 'fast' ? value : 'balanced'
    if (next === pace.value) {
        return
    }
    try {
        const settings = await getSettings()
        const saved = await saveSettings({ ...settings, pixivSyncPace: next })
        pace.value = saved.pixivSyncPace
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

        <SettingsRow :label="t('pixiv.me.restrict')" :hint="t('pixiv.maintenance.restrictHint')">
            <PxSelect
                :model-value="restrict"
                :options="restrictOptions"
                :max-width="200"
                @update:model-value="changeRestrict"
            />
        </SettingsRow>

        <SettingsRow :label="t('pixiv.pace.label')" :hint="t('pixiv.maintenance.paceHint')">
            <PxSelect
                :model-value="pace"
                :options="paceOptions"
                :max-width="200"
                @update:model-value="changePace"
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

        <SettingsRow
            :label="t('pixiv.maintenance.import')"
            :hint="t('pixiv.maintenance.importHint')"
        >
            <PxButton :loading="importing" :disabled="importing" @click="chooseImport">
                {{ t('pixiv.maintenance.import') }}
            </PxButton>
        </SettingsRow>

        <div v-if="importPath" class="pixiv-maintenance__export" role="group">
            <span class="pixiv-maintenance__path px-selectable">{{ importPath }}</span>
            <PxButton
                :loading="importing"
                :disabled="importing"
                type="primary"
                @click="confirmImport"
            >
                {{ t('pixiv.maintenance.importConfirmAction') }}
            </PxButton>
            <PxButton :disabled="importing" @click="importPath = null">
                {{ t('pixiv.maintenance.importCancel') }}
            </PxButton>
        </div>

        <div v-if="importBackup" class="pixiv-maintenance__export" role="status">
            <PxTag>{{ t('pixiv.maintenance.import') }}</PxTag>
            <span class="pixiv-maintenance__path px-selectable">{{ importBackup }}</span>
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
