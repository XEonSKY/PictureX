<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AlbumSummary } from '../../contracts'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxSelect from '../../design-system/components/PxSelect.vue'
import { listAlbums } from '../../util/api/albums'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/**
 * 「另存为」对话框：在覆盖原文件、另存到文件夹、另存到相册之间选一种。
 *
 * 组件本身不写盘，只把用户的意图抛给调用方：
 * 覆盖走引擎的 rewrite 路由，另存到文件夹走主进程保存对话框，另存到相册走引擎的 copy-to 路由。
 */
const props = withDefaults(
    defineProps<{
        /** 是否显示。 */
        open: boolean
        /** 是否允许覆盖原文件；外部文件没有资产记录时为 false。 */
        allowOverwrite?: boolean
        /** 是否允许另存到其它相册；外部文件不属于任何相册时为 false。 */
        allowAlbum?: boolean
        /** 当前文件名，用于展示。 */
        filename?: string
        /** 是否正在执行上一次选择（按钮转圈）。 */
        busy?: boolean
    }>(),
    { allowOverwrite: true, allowAlbum: true, filename: '', busy: false },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 关闭对话框。 */
    close: []
    /** 覆盖原文件。 */
    overwrite: []
    /** 另存到文件夹（由调用方打开系统保存对话框）。 */
    'save-path': []
    /** 另存到指定相册；同时回传相册名，便于提示文案使用。 */
    'save-album': [albumId: number, name: string]
}>()

/** 三种去向。 */
type SaveTarget = 'overwrite' | 'path' | 'album'

/** 当前选择。 */
const target = ref<SaveTarget>('path')

/** 可选的其它相册。 */
const albums = ref<AlbumSummary[]>([])

/** 选中的目标相册。 */
const albumId = ref('')

/** 相册列表加载中。 */
const loading = ref<boolean>(false)

/** 相册列表加载失败提示。 */
const loadError = ref<string | null>(null)

/** 目标相册下拉选项。 */
const albumOptions = computed<{ label: string; value: string }[]>(() =>
    albums.value.map((album) => ({ label: album.name, value: String(album.id) })),
)

/** 确认按钮是否可点。 */
const canConfirm = computed<boolean>(() => {
    if (target.value === 'overwrite') {
        return props.allowOverwrite
    }
    if (target.value === 'album') {
        return albumId.value !== ''
    }
    return true
})

watch(
    () => props.open,
    async (open) => {
        if (!open) {
            return
        }
        target.value = props.allowOverwrite ? 'overwrite' : 'path'
        loadError.value = null
        loading.value = true
        try {
            const page = await listAlbums()
            albums.value = page.items
            albumId.value = page.items[0] === undefined ? '' : String(page.items[0].id)
        } catch (caught) {
            loadError.value = describeIpcError(caught, t('common.error'))
            albums.value = []
            albumId.value = ''
        } finally {
            loading.value = false
        }
    },
)

/**
 * 提交当前选择的去向。
 *
 * @returns 无
 */
function confirm(): void {
    if (!canConfirm.value) {
        return
    }
    if (target.value === 'overwrite') {
        emit('overwrite')
        return
    }
    if (target.value === 'path') {
        emit('save-path')
        return
    }
    const album = albums.value.find((item) => String(item.id) === albumId.value)
    emit('save-album', Number(albumId.value), album?.name ?? '')
}
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('saveAs.title')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="props.busy"
        :error="loadError ?? ''"
        tone="media"
        @update:open="(open: boolean) => (open ? undefined : emit('close'))"
        @confirm="confirm"
        @cancel="emit('close')"
    >
        <div class="save-as">
            <p v-if="props.filename" class="save-as__file">{{ props.filename }}</p>

            <div class="save-as__options" role="radiogroup" :aria-label="t('saveAs.title')">
                <button
                    v-if="props.allowOverwrite"
                    type="button"
                    class="save-as__option"
                    :class="{ 'save-as__option--active': target === 'overwrite' }"
                    role="radio"
                    :aria-checked="target === 'overwrite'"
                    @click="target = 'overwrite'"
                >
                    <span class="save-as__option-title">{{ t('saveAs.overwrite') }}</span>
                    <span class="save-as__option-hint">{{ t('saveAs.overwriteHint') }}</span>
                </button>

                <button
                    type="button"
                    class="save-as__option"
                    :class="{ 'save-as__option--active': target === 'path' }"
                    role="radio"
                    :aria-checked="target === 'path'"
                    @click="target = 'path'"
                >
                    <span class="save-as__option-title">{{ t('saveAs.toPath') }}</span>
                </button>

                <button
                    v-if="props.allowAlbum"
                    type="button"
                    class="save-as__option"
                    :class="{ 'save-as__option--active': target === 'album' }"
                    role="radio"
                    :aria-checked="target === 'album'"
                    :disabled="albums.length === 0"
                    @click="target = 'album'"
                >
                    <span class="save-as__option-title">{{ t('saveAs.toAlbum') }}</span>
                </button>
            </div>

            <div v-if="target === 'album'" class="save-as__album">
                <PxSelect
                    v-model="albumId"
                    :options="albumOptions"
                    :placeholder="t('saveAs.albumPlaceholder')"
                    :disabled="loading || albums.length === 0"
                    :max-width="320"
                />
                <p v-if="!loading && albums.length === 0" class="save-as__hint">
                    {{ t('saveAs.noAlbums') }}
                </p>
            </div>
        </div>
    </PxDialog>
</template>

<style scoped>
.save-as {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.save-as__file {
    margin: 0;
    overflow: hidden;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.save-as__options {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

/*
 * 选项做成可选卡片：整块可点，命中区比单选框大得多。
 * 卡片配色跟随查看器的深色材质，与弹窗面板同一组 media 令牌。
 */
.save-as__option {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--px-space-2);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-12);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    text-align: start;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.save-as__option:hover:not(:disabled) {
    background: var(--px-color-media-fill-hover);
}

/* 选中态用品牌色薄涂层：底色仍然透出面板，只靠色相区分。 */
.save-as__option--active {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 22%, transparent);
    color: var(--px-color-media-ink-1);
}

.save-as__option:disabled {
    opacity: 0.5;
}

.save-as__option:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.save-as__option-title {
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

.save-as__option-hint {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.save-as__album {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

.save-as__hint {
    margin: 0;
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.save-as__hint {
    color: var(--px-color-media-ink-2);
}

/* 相册下拉在深色面板里同样走 media 材质；弹层自身仍由 antd 主题托管。 */
.save-as__album :deep(.ant-select .ant-select-selector) {
    border-color: var(--px-color-media-line-strong);
    background: var(--px-color-media-fill);
}

.save-as__album :deep(.ant-select .ant-select-selection-item) {
    color: var(--px-color-media-ink-1);
}

.save-as__album :deep(.ant-select .ant-select-selection-placeholder) {
    color: var(--px-color-media-ink-2);
}

.save-as__album :deep(.ant-select .ant-select-arrow) {
    color: var(--px-color-media-ink-2);
}
</style>
