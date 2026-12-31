<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { ClearCacheScope, Settings, StorageInfo } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxCheckbox from '../../design-system/components/PxCheckbox.vue'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import PxSelect from '../../design-system/components/PxSelect.vue'
import PxSlider from '../../design-system/components/PxSlider.vue'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import { clearStorageCache, getStorageInfo } from '../../util/engine'
import { formatBytes } from '../../util/format'
import { describeIpcError } from '../../util/ipc-error'
import { t } from '../../util/i18n'
import { pixivStoragePanels } from '../../pixiv/module'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：存储分区的设置草稿与引擎信息。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
    /** 引擎上报的数据目录。 */
    dataDir: string
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 存储与缓存信息。 */
const storage = ref<StorageInfo | null>(null)
/** 存储信息加载状态。 */
const storageLoading = ref(false)
/** 存储信息加载或清理错误。 */
const storageError = ref<string | null>(null)
/** 清理缓存确认框开关。 */
const clearOpen = ref(false)
/** 清理缓存进行中。 */
const clearing = ref(false)
/** 清理完成提示。 */
const clearedHint = ref<string | null>(null)
/** 勾选待清理的缓存范围。 */
const selectedScopes = ref<ClearCacheScope[]>([])
/** 迁移确认框开关与进行中状态。 */
const migrateOpen = ref(false)
const migrating = ref(false)
const migrateTarget = ref('')
/** 迁移错误提示。 */
const migrateError = ref<string | null>(null)

/** 是否至少勾选了一个缓存范围。 */
const hasSelection = computed(() => selectedScopes.value.length > 0)

/** 质量说明：保留原有的影响说明，并补充「旧缓存需要重建」的提示。 */
const qualityHint = computed<string>(
    () => t('settings.qualityHint') + ' ' + t('thumbnails.qualityHint'),
)

/** 缩略图质量双向绑定。 */
const thumbnailQuality = computed({
    get: () => props.settings.thumbnailQuality,
    set: (value: number) => {
        emit('change', { thumbnailQuality: value })
    },
})

/** 缩略图缓存上限（GB）双向绑定。 */
const thumbnailCacheLimitGb = computed({
    get: () => props.settings.thumbnailCacheLimitGb,
    set: (value: number) => {
        emit('change', { thumbnailCacheLimitGb: value })
    },
})

/** 低资源模式双向绑定。 */
const lowResourceMode = computed({
    get: () => props.settings.lowResourceMode,
    set: (value: boolean) => {
        emit('change', { lowResourceMode: value })
    },
})

/** 并发上限选项：0 表示按设备配置自动。 */
const concurrencyOptions = [
    { label: t('settings.concurrencyLimitAuto'), value: '0' },
    { label: '1', value: '1' },
    { label: '2', value: '2' },
    { label: '4', value: '4' },
    { label: '8', value: '8' },
]

/** 并发上限下拉框当前值（字符串以匹配下拉组件）。 */
const concurrencyLimit = computed({
    get: () => String(props.settings.concurrencyLimit),
    set: (value: string) => {
        const parsed = Number(value)
        if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 16) {
            emit('change', { concurrencyLimit: parsed })
        }
    },
})

/** 设备类型覆盖候选项。 */
const deviceProfileOptions = (['auto', 'ssd', 'hdd', 'usb', 'network'] as const).map((value) => ({
    label: t(`settings.deviceProfile.${value}`),
    value,
}))

/** 设备类型覆盖下拉框当前值。 */
const deviceProfile = computed({
    get: () => props.settings.deviceProfile,
    set: (value: string) => {
        if (
            value === 'auto' ||
            value === 'ssd' ||
            value === 'hdd' ||
            value === 'usb' ||
            value === 'network'
        ) {
            emit('change', { deviceProfile: value })
        }
    },
})

/** 读取存储与缓存信息。 */
async function loadStorage(): Promise<void> {
    storageLoading.value = true
    storageError.value = null
    try {
        storage.value = await getStorageInfo()
    } catch (caught) {
        storageError.value = describeIpcError(caught, t('common.error'))
    } finally {
        storageLoading.value = false
    }
}

/** 在系统文件管理器中打开数据目录。 */
function openDataDir(): void {
    void window.picturex.app.openDataDirectory()
}

/**
 * 切换单个缓存范围的勾选状态。
 *
 * @param scope 缓存范围
 * @param checked 是否勾选
 * @returns 无
 */
function toggleScope(scope: ClearCacheScope, checked: boolean): void {
    const next = selectedScopes.value.filter((item) => item !== scope)
    selectedScopes.value = checked ? [...next, scope] : next
}

/**
 * 选择目标目录并弹出确认框。
 *
 * @returns 无
 */
async function chooseMigrateTarget(): Promise<void> {
    migrateError.value = null
    try {
        const target = await window.picturex.app.chooseDataDirectory()
        if (!target) {
            return
        }
        migrateTarget.value = target
        migrateOpen.value = true
    } catch (caught) {
        migrateError.value = describeIpcError(caught, t('common.error'))
    }
}

/**
 * 执行数据目录迁移；成功后应用会重启。
 *
 * @returns 无
 */
async function submitMigrate(): Promise<void> {
    if (migrating.value || !migrateTarget.value) {
        return
    }
    migrating.value = true
    migrateError.value = null
    try {
        await window.picturex.app.migrateDataDirectory(migrateTarget.value)
        migrateOpen.value = false
    } catch (caught) {
        migrateError.value = describeIpcError(caught, t('common.error'))
    } finally {
        migrating.value = false
    }
}

/** 确认后清理勾选的缓存范围。 */
async function submitClearCache(): Promise<void> {
    if (clearing.value || !hasSelection.value) {
        return
    }
    clearing.value = true
    storageError.value = null
    try {
        const result = await clearStorageCache([...selectedScopes.value])
        clearedHint.value = t('settings.cacheCleared', {
            size: formatBytes(result.removedBytes),
        })
        clearOpen.value = false
        selectedScopes.value = []
        await loadStorage()
    } catch (caught) {
        storageError.value = describeIpcError(caught, t('common.error'))
    } finally {
        clearing.value = false
    }
}

onMounted(() => {
    void loadStorage()
})
</script>

<template>
    <SettingsSection :title="t('settings.storage')">
        <SettingsRow :label="t('settings.quality')" :hint="qualityHint" control="grow">
            <PxSlider v-model="thumbnailQuality" :min="1" :max="100" />
            <span class="storage__value">{{ thumbnailQuality }}</span>
        </SettingsRow>
        <SettingsRow
            :label="t('settings.thumbnailCacheLimit')"
            :hint="t('settings.thumbnailCacheLimitHint')"
            control="grow"
        >
            <PxSlider v-model="thumbnailCacheLimitGb" :min="1" :max="200" />
            <span class="storage__value">{{ thumbnailCacheLimitGb }} GB</span>
        </SettingsRow>
        <SettingsRow
            :label="t('settings.storage')"
            :hint="t('settings.migrateDataDirHint')"
            control="grow"
        >
            <div class="storage__row">
                <code class="storage__path">{{ dataDir || t('common.loading') }}</code>
                <PxIconButton
                    :label="t('settings.openDataDir')"
                    :disabled="!dataDir"
                    @click="openDataDir"
                >
                    <PxIcon name="folder" :size="16" />
                </PxIconButton>
                <PxButton size="small" :disabled="!dataDir" @click="chooseMigrateTarget">
                    {{ t('settings.migrateDataDir') }}
                </PxButton>
            </div>
        </SettingsRow>
        <p v-if="migrateError" class="storage__error" role="alert">{{ migrateError }}</p>
    </SettingsSection>

    <SettingsSection :title="t('settings.group.performance')">
        <SettingsRow
            :label="t('settings.lowResourceMode')"
            :hint="t('settings.lowResourceModeHint')"
        >
            <PxSwitch v-model="lowResourceMode" :aria-label="t('settings.lowResourceMode')" />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.concurrencyLimit')"
            :hint="t('settings.concurrencyLimitHint')"
        >
            <PxSelect v-model="concurrencyLimit" :options="concurrencyOptions" :max-width="120" />
        </SettingsRow>
        <SettingsRow :label="t('settings.deviceProfile')" :hint="t('settings.deviceProfileHint')">
            <PxSelect v-model="deviceProfile" :options="deviceProfileOptions" :max-width="180" />
        </SettingsRow>
    </SettingsSection>

    <SettingsSection :title="t('settings.cache')" wide>
        <p v-if="storageError" class="storage__error" role="alert">{{ storageError }}</p>
        <p v-else-if="storageLoading" class="storage__hint">{{ t('common.loading') }}</p>
        <ul v-else-if="storage" class="storage__list">
            <li>
                <span>{{ t('settings.cacheThumb') }}</span>
                <span class="storage__meta">
                    <span>
                        {{ formatBytes(storage.thumbBytes) }} ·
                        {{ t('settings.cacheEntries', { count: storage.thumbEntries }) }}
                    </span>
                    <PxCheckbox
                        :model-value="selectedScopes.includes('thumb')"
                        :aria-label="t('settings.cacheThumb')"
                        @update:model-value="(checked) => toggleScope('thumb', checked)"
                    />
                </span>
            </li>
            <li>
                <span>{{ t('settings.cacheRemote') }}</span>
                <span class="storage__meta">
                    <span>{{ formatBytes(storage.remoteBytes) }}</span>
                    <PxCheckbox
                        :model-value="selectedScopes.includes('remote')"
                        :aria-label="t('settings.cacheRemote')"
                        @update:model-value="(checked) => toggleScope('remote', checked)"
                    />
                </span>
            </li>
            <li>
                <span>{{ t('settings.cachePixivBytes') }}</span>
                <span class="storage__meta">
                    <span>{{ formatBytes(storage.pixivBytes) }}</span>
                </span>
            </li>
            <li class="storage__total">
                <span>{{ t('settings.cacheTotal') }}</span>
                <span>{{ formatBytes(storage.totalBytes) }}</span>
            </li>
        </ul>
        <div class="storage__actions">
            <PxIconButton
                :label="t('common.refresh')"
                :loading="storageLoading"
                @click="loadStorage"
            >
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
            <PxIconButton
                danger
                :label="t('settings.clearCacheSelected')"
                :disabled="!hasSelection"
                @click="clearOpen = true"
            >
                <PxIcon name="trash" :size="16" />
            </PxIconButton>
            <span v-if="clearedHint" class="storage__ok" role="status">{{ clearedHint }}</span>
        </div>
    </SettingsSection>

    <!-- Pixiv 缓存分区：宿主只负责放置，内容与清理动作由 Pixiv 面板自理。 -->
    <component
        :is="panel.component"
        v-for="panel in pixivStoragePanels"
        :key="panel.key"
        @changed="loadStorage"
    />

    <PxDialog
        :open="migrateOpen"
        :title="t('settings.migrateDataDir')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="migrating"
        @confirm="submitMigrate"
        @cancel="migrateOpen = false"
    >
        <p class="storage__hint">{{ t('settings.migrateDataDirConfirm') }}</p>
        <code class="storage__path">{{ migrateTarget }}</code>
    </PxDialog>

    <PxDialog
        :open="clearOpen"
        :title="t('settings.clearCacheSelected')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="clearing"
        @confirm="submitClearCache"
        @cancel="clearOpen = false"
    >
        <p class="storage__hint">{{ t('settings.clearCacheSelectedConfirm') }}</p>
    </PxDialog>
</template>

<style scoped>
:deep(.ant-slider) {
    min-width: 0;
    flex: 1 1 auto;
}

.storage__value {
    flex: 0 0 auto;
    min-width: 32px;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    text-align: end;
}

.storage__row {
    display: flex;
    flex: 1 1 240px;
    flex-wrap: nowrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--px-space-8);
    min-width: 0;
}

.storage__path {
    overflow: hidden;
    min-width: 0;
    flex: 1 1 200px;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: text;
}

.storage__list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
}

.storage__list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.storage__meta {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

/* 合计行靠「留白 + 更亮的文字」与上面的明细分开，不使用分割线。 */
.storage__total {
    margin-block-start: var(--px-space-8);
    color: var(--px-color-text-1);
}

.storage__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.storage__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.storage__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.storage__ok {
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
