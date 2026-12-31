<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { AlbumSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import { removeAlbum } from '../../util/engine'
import { t } from '../../util/i18n'
import ExportDialog from '../ExportDialog.vue'
import SettingsRow from '../settings/SettingsRow.vue'
import SettingsSection from '../settings/SettingsSection.vue'
import { describeIpcError } from '../../util/ipc-error'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 当前相册。 */
        album: AlbumSummary
        /** 外部请求立即弹出移除确认框；确认框打开后由本组件复位。 */
        autoOpen?: boolean
    }>(),
    { autoOpen: false },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 已按外部请求打开移除确认框。 */
    'remove-opened': []
    /** 相册已移除。 */
    removed: [albumId: number]
}>()

/** 导出对话框开关。 */
const exportOpen = ref<boolean>(false)

/** 移除确认框开关。 */
const removeOpen = ref<boolean>(false)

/** 移除进行中。 */
const removing = ref<boolean>(false)

/** 移除失败提示。 */
const removeError = ref<string | null>(null)

/** 移除说明：关联文件夹相册额外说明只清本地数据。 */
const removeHint = computed<string>(() =>
    props.album.kind === 'linked'
        ? t('album.removeLinkedHint', { name: props.album.name })
        : t('album.removeHint', { name: props.album.name }),
)

/** 外部请求移除时打开确认框（挂载即判定，分区是切换时才创建的）。 */
watch(
    () => props.autoOpen,
    (autoOpen) => {
        if (autoOpen) {
            openRemove()
            // 延后一帧回报，避免在父级渲染过程中改父级状态。
            void nextTick(() => {
                emit('remove-opened')
            })
        }
    },
    { immediate: true },
)

/** 打开移除确认框，并清掉上一次的失败提示。 */
function openRemove(): void {
    removeError.value = null
    removeOpen.value = true
}

/**
 * 从应用中移除相册。
 *
 * @returns 无
 */
async function submitRemove(): Promise<void> {
    if (removing.value) {
        return
    }
    removing.value = true
    removeError.value = null
    try {
        await removeAlbum(props.album.id)
        removeOpen.value = false
        emit('removed', props.album.id)
    } catch (caught) {
        removeError.value = describeIpcError(caught, t('common.error'))
    } finally {
        removing.value = false
    }
}
</script>

<template>
    <SettingsSection :title="t('album.settings.danger')">
        <SettingsRow :label="t('album.settings.export')" :hint="t('album.settings.exportHint')">
            <PxButton size="small" @click="exportOpen = true">
                <PxIcon name="folder" :size="14" />
                {{ t('common.export') }}
            </PxButton>
        </SettingsRow>
        <SettingsRow :label="t('album.remove')" :hint="t('album.removeHint', { name: album.name })">
            <PxButton size="small" danger @click="openRemove">
                <PxIcon name="trash" :size="14" />
                {{ t('common.remove') }}
            </PxButton>
        </SettingsRow>

        <ExportDialog :album-id="props.album.id" :open="exportOpen" @close="exportOpen = false" />

        <PxDialog
            :open="removeOpen"
            :title="t('album.remove')"
            :ok-text="t('common.remove')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="removing"
            @confirm="submitRemove"
            @cancel="removeOpen = false"
        >
            <p class="danger__hint">{{ removeHint }}</p>
            <p v-if="removeError" class="danger__error" role="alert">{{ removeError }}</p>
        </PxDialog>
    </SettingsSection>
</template>

<style scoped>
.danger__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.danger__error {
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
