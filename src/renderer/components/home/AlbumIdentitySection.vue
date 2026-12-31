<script setup lang="ts">
import { ref, watch } from 'vue'
import type { AlbumSummary } from '../../contracts'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import { renameAlbum } from '../../util/engine'
import { t } from '../../util/i18n'
import CoverPickerDialog from '../CoverPickerDialog.vue'
import SettingsRow from '../settings/SettingsRow.vue'
import SettingsSection from '../settings/SettingsSection.vue'
import SettingsTextField from '../settings/SettingsTextField.vue'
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
}>()

/** 已保存的相册名；提交成功后由父级回填。 */
const name = ref<string>(props.album.name)

/** 重命名进行中。 */
const renaming = ref<boolean>(false)

/** 重命名失败提示。 */
const error = ref<string | null>(null)

/** 输入框重建记号：提交失败时递增，让输入框丢弃未保存的缓冲值。 */
const fieldKey = ref<number>(0)

/** 封面选择对话框开关。 */
const coverOpen = ref<boolean>(false)

/** 相册换名后同步本地值。 */
watch(
    () => props.album.name,
    (value) => {
        name.value = value
    },
)

/**
 * 提交新相册名。
 *
 * 设置卡片没有保存按钮：输入框失焦或回车才调用这里，空名字只给行内错误、不发请求。
 *
 * @param value 输入框提交的新名字
 * @returns 无
 */
async function commitName(value: string): Promise<void> {
    const next = value.trim()
    if (!next) {
        error.value = t('album.nameRequired')
        fieldKey.value += 1
        return
    }
    if (next === props.album.name || renaming.value) {
        return
    }
    renaming.value = true
    error.value = null
    try {
        emit('updated', await renameAlbum(props.album.id, next))
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
        fieldKey.value += 1
    } finally {
        renaming.value = false
    }
}

/**
 * 转发封面选择结果。
 *
 * @param album 更新后的相册
 * @returns 无
 */
function onCoverUpdated(album: AlbumSummary): void {
    emit('updated', album)
}
</script>

<template>
    <SettingsSection :title="t('album.settings.identity')">
        <SettingsRow :label="t('album.name')" control="grow">
            <SettingsTextField
                :key="fieldKey"
                :model-value="name"
                :placeholder="t('album.namePlaceholder')"
                :disabled="renaming"
                :max-width="360"
                @update:model-value="commitName"
            />
        </SettingsRow>
        <SettingsRow :label="t('cover.pick')">
            <PxIconButton
                :label="t('cover.pick')"
                size="small"
                :disabled="renaming"
                @click="coverOpen = true"
            >
                <PxIcon name="picture" :size="14" />
            </PxIconButton>
        </SettingsRow>
        <p v-if="error" class="identity__error" role="alert">{{ error }}</p>

        <CoverPickerDialog
            :album-id="props.album.id"
            :open="coverOpen"
            @updated="onCoverUpdated"
            @close="coverOpen = false"
        />
    </SettingsSection>
</template>

<style scoped>
.identity__error {
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
