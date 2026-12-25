<script setup lang="ts">
import { ref } from 'vue'
import type { AlbumSummary } from '../../contracts'
import { PxSwitch } from '../../design-system'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'
import SettingsRow from '../../components/settings/SettingsRow.vue'
import { setAlbumPixivMode } from '../api/albums'

/** 组件属性。 */
const props = defineProps<{
    /** 当前相册。 */
    album: AlbumSummary
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 相册 Pixiv 模式更新后回传最新摘要。 */
    updated: [album: AlbumSummary]
}>()

/** 切换进行中。 */
const toggling = ref(false)
/** 切换失败提示。 */
const error = ref<string | null>(null)

/**
 * 切换相册的 Pixiv 模式。
 *
 * @param value 开关目标值
 * @returns 无
 */
async function onToggle(value: boolean): Promise<void> {
    if (toggling.value) {
        return
    }
    toggling.value = true
    error.value = null
    try {
        emit('updated', await setAlbumPixivMode(props.album.id, value))
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        toggling.value = false
    }
}
</script>

<template>
    <SettingsRow :label="t('album.settings.pixiv')" :hint="t('pixiv.modeHint')">
        <PxSwitch
            :model-value="props.album.pixivMode"
            :disabled="toggling"
            :aria-label="t('album.settings.pixiv')"
            @update:model-value="onToggle"
        />
    </SettingsRow>
    <p v-if="error" class="pixiv-mode__error" role="alert">{{ error }}</p>
</template>

<style scoped>
.pixiv-mode__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}
</style>
