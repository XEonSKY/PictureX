<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ImportPreview } from '@picturex/contracts'
import { PxDialog, PxSelect, PxSwitch } from '@picturex/ui'
import DirectoryField from './DirectoryField.vue'
import TagMultiSelect from './TagMultiSelect.vue'
import { createAlbum } from '../lib/api/albums'
import { previewImport, startImport } from '../lib/engine'
import { formatBytes } from '../lib/format'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'
import { notifySuccess } from '../lib/notify'

/** Component props. */
const props = defineProps<{
    /** Target album id. */
    albumId: string
    /** Dialog visible state. */
    open: boolean
}>()

const emit = defineEmits<{
    close: []
    started: []
}>()

const source = ref('')
const importing = ref(false)
const error = ref<string | null>(null)
/** 文件夹导入的预览结果：文件数、体积与可判定的重复数。 */
const folderPreview = ref<ImportPreview | null>(null)
/** 预览是否进行中。 */
const previewing = ref(false)
/** 重复内容的处理方式。 */
const onDuplicate = ref<'skip' | 'rename'>('skip')
/** 导入成功后追加的标签。 */
const autoTagIds = ref<string[]>([])
/** 是否导入到新相册。 */
const createNew = ref(false)
/** 新相册名称。 */
const newName = ref('')
/** 预览防抖定时器。 */
let previewTimer: number | undefined

/** 重复处理选项。 */
const duplicateOptions = computed(() => [
    { label: t('import.duplicateSkip'), value: 'skip' },
    { label: t('import.duplicateRename'), value: 'rename' },
])

/** 预览文案：重复数不可判定时提示以导入结果为准。 */
const previewText = computed<string>(() => {
    const result = folderPreview.value
    if (!result) {
        return ''
    }
    const base = t('import.previewCount', {
        count: result.total,
        size: formatBytes(result.bytes),
    })
    if (result.duplicates === null) {
        return `${base} · ${t('import.previewPartial', { hashed: result.hashed })}`
    }
    return `${base} · ${t('import.previewDuplicates', { count: result.duplicates })}`
})

watch(
    () => props.open,
    (open) => {
        if (!open) {
            return
        }
        source.value = ''
        folderPreview.value = null
        previewing.value = false
        importing.value = false
        error.value = null
        onDuplicate.value = 'skip'
        autoTagIds.value = []
        createNew.value = false
        newName.value = ''
    },
)

/**
 * Pick the source directory.
 *
 * @returns Nothing
 */
async function chooseSource(): Promise<void> {
    const directory = await window.picturex.app.pickDirectory()
    if (directory) {
        source.value = directory
    }
}

/**
 * 统计源目录：文件数、体积与可判定的重复数量。
 *
 * @returns 无
 */
async function runPreview(): Promise<void> {
    const root = source.value.trim()
    folderPreview.value = null
    if (root === '') {
        previewing.value = false
        return
    }
    previewing.value = true
    try {
        folderPreview.value = await previewImport(props.albumId, root)
    } catch {
        // 预览失败不阻止导入：目录可能暂时不可读，真正的错误会在启动导入时暴露。
        folderPreview.value = null
    } finally {
        previewing.value = false
    }
}

// 路径变化后 400ms 再统计，避免手动输入时每个字符都扫一遍磁盘。
watch(source, () => {
    if (previewTimer !== undefined) {
        window.clearTimeout(previewTimer)
    }
    previewTimer = window.setTimeout(() => {
        previewTimer = undefined
        void runPreview()
    }, 400)
})

/**
 * Start the import for the selected source.
 *
 * @returns Nothing
 */
async function submit(): Promise<void> {
    error.value = null

    if (!source.value) {
        error.value = t('import.noSource')
        return
    }
    if (createNew.value && newName.value.trim() === '') {
        error.value = t('import.needAlbumName')
        return
    }
    importing.value = true
    try {
        // 新建相册只是先建空相册包，再把这次导入指向它。
        const targetId = createNew.value
            ? (await createAlbum(newName.value.trim())).id
            : props.albumId
        await startImport(targetId, source.value, [], {
            onDuplicate: onDuplicate.value,
            autoTagIds: autoTagIds.value.length > 0 ? [...autoTagIds.value] : undefined,
        })
        emit('started')
        // 与页面级「导入已在后台开始」共用同一个去重键：先让父级收尾，再统一替换为成功语气。
        notifySuccess(t('import.started'), { key: 'import-started' })
        emit('close')
    } catch (caught) {
        error.value = describeIpcError(caught, t('import.needRoot'))
    } finally {
        importing.value = false
    }
    return
}
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('import.title')"
        :ok-text="t('import.start')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="importing"
        @confirm="submit"
        @cancel="emit('close')"
    >
        <div class="import-wizard">
            <span class="import-wizard__label">{{ t('import.source') }}</span>
            <DirectoryField
                v-model="source"
                :placeholder="t('import.sourcePlaceholder')"
                :disabled="importing"
                :enter-button="t('import.choose')"
                :loading="previewing"
                @pick="chooseSource"
            />
            <p v-if="previewing" class="import-wizard__preview" role="status">
                {{ t('import.previewing') }}
            </p>
            <p v-else-if="folderPreview" class="import-wizard__preview" role="status">
                {{ previewText }}
            </p>

            <span class="import-wizard__label">{{ t('import.duplicatePolicy') }}</span>
            <PxSelect v-model="onDuplicate" :options="duplicateOptions" :disabled="importing" />

            <span class="import-wizard__label">{{ t('import.autoTag') }}</span>
            <TagMultiSelect v-model="autoTagIds" :placeholder="t('import.autoTag')" />

            <div class="import-wizard__toggle">
                <span class="import-wizard__label">{{ t('import.newAlbum') }}</span>
                <PxSwitch v-model="createNew" :disabled="importing" />
            </div>
            <input
                v-if="createNew"
                v-model="newName"
                class="import-wizard__input"
                type="text"
                :placeholder="t('import.newAlbumPlaceholder')"
                :aria-label="t('import.newAlbumName')"
                :disabled="importing"
            />
            <p v-if="error" class="import-wizard__error" role="alert">{{ error }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
.import-wizard {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.import-wizard__label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.import-wizard__path {
    overflow: hidden;
    padding: var(--px-space-8);
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.import-wizard__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.import-wizard__preview {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.import-wizard__toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.import-wizard__input {
    box-sizing: border-box;
    width: 100%;
    height: var(--px-control-h-md);
    padding-inline: var(--px-space-12);
    border: 1px solid var(--px-color-border-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    font: inherit;
    font-size: var(--px-font-size-14);
}

.import-wizard__input:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.import-wizard__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}
</style>
