<script setup lang="ts">
import { onMounted, ref } from 'vue'
import PxButton from '../../../design-system/components/PxButton.vue'
import PxSelect from '../../../design-system/components/PxSelect.vue'
import { exportPixivData, importPixivData } from '../../api/pixiv'
import { getSettings, saveSettings } from '../../../util/engine'
import { t } from '../../../util/i18n'
import SettingsRow from '../../../components/settings/SettingsRow.vue'
import SettingsSection from '../../../components/settings/SettingsSection.vue'
import { describeIpcError } from '../../../util/ipc-error'

/**
 * Pixiv 维护区。
 *
 * 原先挂在作品页页头的「更多」菜单统一搬到这里：导出、
 * 收藏可见性与历史数据修复都属于设置动作，不该占浏览页的页头。
 */
const emit = defineEmits<{
    /** 数据发生变化，宿主可刷新状态 */
    changed: []
}>()

/** 当前收藏可见性。 */
const restrict = ref<'public' | 'private'>('private')
/** 导出中。 */
const exporting = ref(false)
/** 导入中。 */
const importing = ref(false)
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
        const settings = await getSettings()
        restrict.value = settings.pixivBookmarkRestrict
        pace.value = settings.pixivSyncPace
    } catch {
        // 读取失败时保留默认值，导出/导入/节奏切换仍可重试。
    }
}

/**
 * 导出本地数据为 .pixdb，完成后在文件管理器中显示文件位置。
 *
 * 桌面端先弹保存对话框；用户取消时不产生文件。Web 端没有本地路径可选，
 * 由引擎写到数据目录。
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
        if (window.picturex.platform !== 'web') {
            try {
                await window.picturex.app.showItemInFolder(result.path)
            } catch (caught) {
                error.value = describeIpcError(caught, t('pixiv.maintenance.revealFailed'))
            }
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('pixiv.maintenance.exportFailed'))
    } finally {
        exporting.value = false
    }
}

/**
 * 选择 .pixdb 文件并立即导入。
 *
 * 选完文件直接合并，不再二次确认；取消选择时不做任何事。
 *
 * @returns 无
 */
async function importData(): Promise<void> {
    if (importing.value) {
        return
    }
    importing.value = true
    error.value = null
    notice.value = null
    try {
        const path = await window.picturex.app.pickFile({
            title: t('pixiv.maintenance.import'),
            extensions: ['pixdb'],
        })
        if (path === null) {
            return
        }
        const result = await importPixivData(path)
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
                {{ t('pixiv.maintenance.exportAction') }}
            </PxButton>
        </SettingsRow>

        <SettingsRow
            :label="t('pixiv.maintenance.import')"
            :hint="t('pixiv.maintenance.importHint')"
        >
            <PxButton :loading="importing" :disabled="importing" @click="importData">
                {{ t('pixiv.maintenance.importAction') }}
            </PxButton>
        </SettingsRow>

        <p v-if="notice" class="pixiv-maintenance__ok" role="status">{{ notice }}</p>
        <p v-if="error" class="pixiv-maintenance__error" role="alert">{{ error }}</p>
    </SettingsSection>
</template>

<style scoped>
.pixiv-maintenance__ok {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-maintenance__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-maintenance__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}
</style>
