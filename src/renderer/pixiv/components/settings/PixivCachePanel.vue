<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { PixivCachePartition, PixivCacheStats } from '../../../contracts'
import PxCheckbox from '../../../design-system/components/PxCheckbox.vue'
import PxDialog from '../../../design-system/components/PxDialog.vue'
import PxIcon from '../../../design-system/components/PxIcon.vue'
import PxIconButton from '../../../design-system/components/PxIconButton.vue'
import SettingsSection from '../../../components/settings/SettingsSection.vue'
import { formatBytes } from '../../../util/format'
import { t } from '../../../util/i18n'
import { describeIpcError } from '../../../util/ipc-error'
import { clearPixivCache, getPixivCacheStats } from '../../api/pixiv'

/** 组件事件。 */
const emit = defineEmits<{
    /** 清理完成，宿主可刷新其他统计。 */
    changed: []
}>()

/** Pixiv 四个缓存分区的顺序与文案键：缩略图、头像、封面、原图。 */
const PARTITIONS: { partition: PixivCachePartition; labelKey: string }[] = [
    { partition: 'thumb', labelKey: 'settings.cachePixivThumb' },
    { partition: 'avatar', labelKey: 'settings.cachePixivAvatar' },
    { partition: 'cover', labelKey: 'settings.cachePixivCover' },
    { partition: 'original', labelKey: 'settings.cachePixivOriginal' },
]

/** 分区统计；未加载时为 null。 */
const stats = ref<PixivCacheStats | null>(null)
/** 统计加载中。 */
const loading = ref(false)
/** 统计或清理失败原因。 */
const error = ref<string | null>(null)
/** 勾选待清理的分区。 */
const selected = ref<PixivCachePartition[]>([])
/** 清理确认框开关与进行中状态。 */
const clearOpen = ref(false)
const clearing = ref(false)
/** 清理完成提示。 */
const clearedHint = ref<string | null>(null)

/** 是否至少勾选了一个分区。 */
const hasSelection = computed(() => selected.value.length > 0)

/** 分区明细行：按固定顺序给出字节与文件数，缺失分区按 0 显示。 */
const rows = computed(() =>
    PARTITIONS.map((entry) => ({
        ...entry,
        bytes: stats.value?.bytes[entry.partition] ?? 0,
        files: stats.value?.files[entry.partition] ?? 0,
    })),
)

/** 合计字节：优先用统计里的 totalBytes，缺失时按分区相加。 */
const total = computed<number>(() => {
    const value = stats.value
    if (!value) {
        return 0
    }
    if (value.totalBytes > 0) {
        return value.totalBytes
    }
    return rows.value.reduce((sum, row) => sum + row.bytes, 0)
})

/** 读取四个分区的占用统计。 */
async function loadStats(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        stats.value = await getPixivCacheStats()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 切换单个分区的勾选状态。
 *
 * @param partition 缓存分区
 * @param checked 是否勾选
 * @returns 无
 */
function togglePartition(partition: PixivCachePartition, checked: boolean): void {
    const next = selected.value.filter((item) => item !== partition)
    selected.value = checked ? [...next, partition] : next
}

/** 确认后清理勾选的分区，并刷新统计。 */
async function submitClear(): Promise<void> {
    if (clearing.value || !hasSelection.value) {
        return
    }
    clearing.value = true
    error.value = null
    try {
        const result = await clearPixivCache([...selected.value])
        clearedHint.value = t('settings.cacheCleared', {
            size: formatBytes(result.removedBytes),
        })
        clearOpen.value = false
        selected.value = []
        await loadStats()
        emit('changed')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        clearing.value = false
    }
}

onMounted(() => {
    void loadStats()
})
</script>

<template>
    <SettingsSection :title="t('settings.cachePixiv')" wide>
        <p v-if="error" class="pixiv-cache__error" role="alert">{{ error }}</p>
        <p v-else-if="loading && !stats" class="pixiv-cache__hint">{{ t('common.loading') }}</p>
        <ul v-else class="pixiv-cache__list">
            <li v-for="row in rows" :key="row.partition">
                <span>{{ t(row.labelKey) }}</span>
                <span class="pixiv-cache__meta">
                    <span>
                        {{ formatBytes(row.bytes) }} ·
                        {{ t('settings.cacheEntries', { count: row.files }) }}
                    </span>
                    <PxCheckbox
                        :model-value="selected.includes(row.partition)"
                        :aria-label="t(row.labelKey)"
                        @update:model-value="(checked) => togglePartition(row.partition, checked)"
                    />
                </span>
            </li>
            <li class="pixiv-cache__total">
                <span>{{ t('settings.cachePixivTotal') }}</span>
                <span>{{ formatBytes(total) }}</span>
            </li>
        </ul>
        <div class="pixiv-cache__actions">
            <PxIconButton :label="t('common.refresh')" :loading="loading" @click="loadStats">
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
            <PxIconButton
                danger
                :label="t('settings.clearPixivSelected')"
                :disabled="!hasSelection"
                @click="clearOpen = true"
            >
                <PxIcon name="trash" :size="16" />
            </PxIconButton>
            <span v-if="clearedHint" class="pixiv-cache__ok" role="status">{{ clearedHint }}</span>
        </div>
    </SettingsSection>

    <PxDialog
        :open="clearOpen"
        :title="t('settings.clearPixivSelected')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="clearing"
        @confirm="submitClear"
        @cancel="clearOpen = false"
    >
        <p class="pixiv-cache__hint">{{ t('settings.clearCacheSelectedConfirm') }}</p>
    </PxDialog>
</template>

<style scoped>
.pixiv-cache__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-cache__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-cache__list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    margin: 0;
    padding: 0;
    list-style: none;
}

.pixiv-cache__list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.pixiv-cache__meta {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-2);
}

.pixiv-cache__total {
    padding-top: var(--px-space-8);
    border-top: 1px solid var(--px-color-border-subtle);
    font-weight: 600;
}

.pixiv-cache__actions {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.pixiv-cache__ok {
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
