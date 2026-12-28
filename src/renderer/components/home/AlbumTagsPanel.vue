<script setup lang="ts">
import { ref } from 'vue'
import type { TagSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import PxInput from '../../design-system/components/PxInput.vue'
import PxTag from '../../design-system/components/PxTag.vue'
import { deleteAlbumTag, renameAlbumTag } from '../../util/api/tags'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/** 组件属性。 */
const props = defineProps<{
    /** 所属相册 ID；标签编辑只作用于这个相册的图片。 */
    albumId: number
    /** 相册的标签列表。 */
    tags: TagSummary[]
    /** 是否正在加载标签。 */
    loading: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 点击标签，请求按该标签筛选资产。 */
    filter: [payload: { id: string; name: string }]
    /** 标签被重命名或移除，宿主需要重读标签并清掉失效筛选。 */
    changed: [tagId: string]
}>()

/** 是否处于编辑模式。 */
const editMode = ref(false)
/** 正在重命名的标签。 */
const renameTarget = ref<TagSummary | null>(null)
/** 重命名输入值。 */
const renameValue = ref('')
/** 正在确认移除的标签。 */
const deleteTarget = ref<TagSummary | null>(null)
/** 提交中，防止重复点击。 */
const busy = ref(false)
/** 操作失败提示。 */
const error = ref<string | null>(null)
/** 操作成功提示。 */
const status = ref<string | null>(null)

/**
 * 点击标签即按该标签筛选；编辑模式下仍保留筛选，编辑动作走右侧按钮。
 *
 * @param tag 目标标签
 * @returns 无
 */
function requestFilter(tag: TagSummary): void {
    emit('filter', { id: tag.id, name: tag.displayName || tag.name })
}

/**
 * 打开重命名对话框。
 *
 * @param tag 目标标签
 * @returns 无
 */
function beginRename(tag: TagSummary): void {
    error.value = null
    status.value = null
    renameTarget.value = tag
    renameValue.value = tag.displayName || tag.name
}

/** 关闭重命名对话框。 */
function closeRename(): void {
    if (busy.value) {
        return
    }
    renameTarget.value = null
}

/**
 * 提交相册内重命名。
 *
 * @returns 无
 */
async function submitRename(): Promise<void> {
    const target = renameTarget.value
    const name = renameValue.value.trim()
    if (!target || name === '' || busy.value) {
        return
    }
    busy.value = true
    error.value = null
    try {
        await renameAlbumTag(props.albumId, target.id, name)
        renameTarget.value = null
        status.value = t('tags.albumChanged')
        emit('changed', target.id)
    } catch (caught) {
        error.value = describeIpcError(caught, t('tags.albumRenameFailed'))
    } finally {
        busy.value = false
    }
}

/**
 * 打开移除标签确认框。
 *
 * @param tag 目标标签
 * @returns 无
 */
function beginDelete(tag: TagSummary): void {
    error.value = null
    status.value = null
    deleteTarget.value = tag
}

/** 关闭移除确认框。 */
function closeDelete(): void {
    if (busy.value) {
        return
    }
    deleteTarget.value = null
}

/**
 * 从本相册移除标签。
 *
 * @returns 无
 */
async function submitDelete(): Promise<void> {
    const target = deleteTarget.value
    if (!target || busy.value) {
        return
    }
    busy.value = true
    error.value = null
    try {
        await deleteAlbumTag(props.albumId, target.id)
        deleteTarget.value = null
        status.value = t('tags.albumChanged')
        emit('changed', target.id)
    } catch (caught) {
        error.value = describeIpcError(caught, t('tags.albumDeleteFailed'))
    } finally {
        busy.value = false
    }
}
</script>

<template>
    <div v-px-scrollbar class="album-tags">
        <header class="album-tags__head">
            <p class="album-tags__hint">
                {{ editMode ? t('tags.albumEditHint') : t('tags.filterHint') }}
            </p>
            <PxButton v-if="!loading && tags.length > 0" size="small" @click="editMode = !editMode">
                {{ editMode ? t('tags.albumDone') : t('tags.albumEdit') }}
            </PxButton>
        </header>

        <p v-if="status" class="album-tags__status" role="status">{{ status }}</p>
        <p v-if="error" class="album-tags__error" role="alert">{{ error }}</p>

        <p v-if="loading" class="album-tags__hint">
            {{ t('common.loading') }}
        </p>
        <div v-else-if="tags.length === 0" class="px-empty-fill">
            <PxEmpty :description="t('tags.empty')" />
        </div>
        <div v-else class="album-tags__cloud">
            <div v-for="tag in tags" :key="tag.id" class="album-tags__item">
                <button
                    class="album-tags__chip"
                    type="button"
                    :title="t('tags.filterHint')"
                    @click="requestFilter(tag)"
                >
                    <span
                        v-if="tag.color"
                        class="album-tags__dot"
                        :style="{ backgroundColor: tag.color }"
                    />
                    <PxTag>{{ tag.displayName }}</PxTag>
                    <span class="album-tags__count">{{ tag.assetCount }}</span>
                </button>
                <span v-if="editMode" class="album-tags__actions">
                    <PxIconButton size="small" :label="t('tags.rename')" @click="beginRename(tag)">
                        <PxIcon name="edit" :size="14" />
                    </PxIconButton>
                    <PxIconButton size="small" :label="t('tags.delete')" @click="beginDelete(tag)">
                        <PxIcon name="trash" :size="14" />
                    </PxIconButton>
                </span>
            </div>
        </div>

        <PxDialog
            :open="renameTarget !== null"
            :title="t('tags.albumRenameTitle')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            @confirm="submitRename"
            @cancel="closeRename"
        >
            <div class="album-tags__dialog">
                <PxInput
                    v-model="renameValue"
                    :placeholder="t('tags.namePlaceholder')"
                    @keydown.enter="submitRename"
                />
                <p class="album-tags__hint">{{ t('tags.albumRenameHint') }}</p>
            </div>
        </PxDialog>

        <PxDialog
            :open="deleteTarget !== null"
            :title="t('tags.albumDeleteTitle')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            @confirm="submitDelete"
            @cancel="closeDelete"
        >
            <p class="album-tags__dialog-text">
                {{ t('tags.albumDeleteConfirm', { name: deleteTarget?.displayName ?? '' }) }}
            </p>
        </PxDialog>
    </div>
</template>

<style scoped>
.album-tags {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-8) var(--px-page-gutter) var(--px-page-gutter);
    overflow-y: auto;
}

.album-tags__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.album-tags__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.album-tags__status {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.album-tags__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.album-tags__cloud {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    align-content: flex-start;
}

.album-tags__item {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-2);
}

.album-tags__chip {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    padding: var(--px-space-4) var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-1);
    color: inherit;
    cursor: pointer;
    font: inherit;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard);
}

.album-tags__chip:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-2);
}

.album-tags__chip:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.album-tags__actions {
    display: inline-flex;
    align-items: center;
    gap: 1px;
}

.album-tags__dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
}

.album-tags__count {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.album-tags__dialog {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.album-tags__dialog-text {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}
</style>
