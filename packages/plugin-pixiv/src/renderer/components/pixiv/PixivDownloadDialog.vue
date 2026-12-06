<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PixivDownloadResult, Settings } from '@picturex/contracts'
import { PxButton, PxDialog, PxSelect, PxSwitch } from '@picturex/ui'
import DirectoryField from '@picturex/renderer/components/DirectoryField.vue'
import { downloadPixivWorks } from '../../api/pixiv'
import { getSettings, listAlbums, saveSettings } from '@picturex/renderer/lib/engine'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/**
 * 批量下载弹窗。
 *
 * 目标可以是相册（走导入流水线，自动建缩略图并登记 Pixiv 关联）或普通文件夹
 * （只落盘，不进索引）。勾选「不再询问」后把目标写进设置，之后下载直接执行。
 */
const props = defineProps<{
    /** 是否打开 */
    open: boolean
    /** 待下载的作品号 */
    illustIds: string[]
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开状态变化 */
    'update:open': [open: boolean]
    /** 下载完成 */
    done: [result: PixivDownloadResult]
}>()

/** 相册列表最多翻的页数，每页 60 个。 */
const albumPages = 5

/** 目标类型。 */
const targetKind = ref<'album' | 'folder'>('album')
/** 目标相册。 */
const albumId = ref('')
/** 目标文件夹。 */
const dir = ref('')
/** 相册选项。 */
const albumOptions = ref<{ label: string; value: string }[]>([])
/** 当前设置，用于「不再询问」写回。 */
const settings = ref<Settings | null>(null)
/** 动图转 GIF。 */
const ugoiraToGif = ref(true)
/** 下载后收藏。 */
const bookmarkAfter = ref(false)
/** 不再询问（记住此位置）。 */
const remember = ref(true)
/** 下载中。 */
const busy = ref(false)
/** 用户可见的失败文案。 */
const error = ref('')

/** 相册下拉占位文案。 */
const albumPlaceholder = computed<string>(() => t('pixiv.download.pickAlbum'))

/** 是否已经选好目标。 */
const targetReady = computed<boolean>(() =>
    targetKind.value === 'album' ? albumId.value !== '' : dir.value.trim() !== '',
)

/**
 * 读取相册列表。
 *
 * @returns 无
 */
async function loadAlbums(): Promise<void> {
    try {
        const options: { label: string; value: string }[] = []
        let cursor: string | undefined
        for (let page = 0; page < albumPages; page += 1) {
            const result = await listAlbums(cursor ? { cursor } : {})
            for (const album of result.items) {
                options.push({ label: album.name, value: album.id })
            }
            if (!result.nextCursor) {
                break
            }
            cursor = result.nextCursor
        }
        albumOptions.value = options
    } catch {
        // 相册列表只是下拉候选，取不到时仍可用文件夹目标。
    }
}

/**
 * 读取设置并套用默认值。
 *
 * @returns 无
 */
async function loadSettings(): Promise<void> {
    try {
        const current = await getSettings()
        settings.value = current
        ugoiraToGif.value = current.pixivUgoiraToGif
        bookmarkAfter.value = current.pixivAutoBookmarkAfterDownload
        remember.value = true
        albumId.value = current.pixivDownloadAlbumId ?? ''
        dir.value = current.pixivDownloadDir
        targetKind.value = albumId.value === '' && dir.value !== '' ? 'folder' : 'album'
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    }
}

/**
 * 选择目标文件夹。
 *
 * @returns 无
 */
async function pickFolder(): Promise<void> {
    const picked = await window.picturex.app.pickDirectory()
    if (picked) {
        dir.value = picked
        targetKind.value = 'folder'
    }
}

/**
 * 记住下载位置。
 *
 * @returns 无
 */
async function rememberTarget(): Promise<void> {
    if (!remember.value || !settings.value) {
        return
    }
    const next: Settings = {
        ...settings.value,
        pixivDownloadAskEachTime: false,
        pixivDownloadAlbumId: targetKind.value === 'album' ? albumId.value : null,
        pixivDownloadDir:
            targetKind.value === 'folder' ? dir.value : settings.value.pixivDownloadDir,
        pixivUgoiraToGif: ugoiraToGif.value,
        pixivAutoBookmarkAfterDownload: bookmarkAfter.value,
    }
    settings.value = await saveSettings(next)
}

/**
 * 执行下载。
 *
 * @returns 无
 */
async function submit(): Promise<void> {
    if (busy.value) {
        return
    }
    if (!targetReady.value) {
        error.value = t('pixiv.download.targetRequired')
        return
    }
    busy.value = true
    error.value = ''
    try {
        await rememberTarget()
        const result = await downloadPixivWorks({
            illustIds: [...props.illustIds],
            target:
                targetKind.value === 'album'
                    ? { kind: 'album', albumId: albumId.value }
                    : { kind: 'folder', dir: dir.value.trim() },
            ugoiraToGif: ugoiraToGif.value,
            bookmarkAfter: bookmarkAfter.value,
        })
        emit('update:open', false)
        emit('done', result)
    } catch (caught) {
        error.value = describeIpcError(caught, t('pixiv.download.failed'))
    } finally {
        busy.value = false
    }
}

watch(
    () => props.open,
    (open) => {
        if (!open) {
            return
        }
        error.value = ''
        busy.value = false
        void loadSettings()
        void loadAlbums()
    },
)
</script>

<template>
    <PxDialog
        :open="props.open"
        :error="error"
        :title="t('pixiv.download.title')"
        :ok-text="t('pixiv.download.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="busy"
        @update:open="emit('update:open', $event)"
        @confirm="submit"
        @cancel="emit('update:open', false)"
    >
        <div class="download">
            <p class="download__count">
                {{ t('pixiv.download.selection', { count: props.illustIds.length }) }}
            </p>

            <div
                class="download__targets"
                role="radiogroup"
                :aria-label="t('pixiv.download.target')"
            >
                <PxButton
                    :type="targetKind === 'album' ? 'primary' : 'default'"
                    size="small"
                    @click="targetKind = 'album'"
                >
                    {{ t('pixiv.download.targetAlbum') }}
                </PxButton>
                <PxButton
                    :type="targetKind === 'folder' ? 'primary' : 'default'"
                    size="small"
                    @click="targetKind = 'folder'"
                >
                    {{ t('pixiv.download.targetFolder') }}
                </PxButton>
            </div>

            <div v-if="targetKind === 'album'" class="download__field">
                <PxSelect
                    :model-value="albumId"
                    :options="albumOptions"
                    :placeholder="albumPlaceholder"
                    :max-width="420"
                    @update:model-value="albumId = $event"
                />
            </div>
            <div v-else class="download__field download__field--folder">
                <DirectoryField
                    v-model="dir"
                    :placeholder="t('pixiv.download.noFolder')"
                    :enter-button="t('pixiv.download.chooseFolder')"
                    @pick="pickFolder"
                />
            </div>

            <label class="download__row">
                <span class="download__label">{{ t('pixiv.download.ugoiraToGif') }}</span>
                <PxSwitch
                    :model-value="ugoiraToGif"
                    :disabled="busy"
                    @update:model-value="ugoiraToGif = $event"
                />
            </label>
            <label class="download__row">
                <span class="download__label">{{ t('pixiv.download.bookmarkAfter') }}</span>
                <PxSwitch
                    :model-value="bookmarkAfter"
                    :disabled="busy"
                    @update:model-value="bookmarkAfter = $event"
                />
            </label>
            <label class="download__row">
                <span class="download__label">{{ t('pixiv.download.remember') }}</span>
                <PxSwitch
                    :model-value="remember"
                    :disabled="busy"
                    @update:model-value="remember = $event"
                />
            </label>
        </div>
    </PxDialog>
</template>

<style scoped>
.download {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.download__count {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.download__targets {
    display: flex;
    gap: var(--px-space-8);
}

.download__field {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.download__path {
    flex: 1 1 200px;
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.download__row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
}

.download__label {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
}
</style>
