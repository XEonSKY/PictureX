<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AlbumSummary, ProbeAlbumFolder } from '../../contracts'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxInput from '../../design-system/components/PxInput.vue'
import DirectoryField from '../DirectoryField.vue'
import { probeAlbumFolder } from '../../util/api/albums'
import { createAlbum, removeAlbum, renameAlbum } from '../../util/engine'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

const props = defineProps<{
    /** 对话框是否可见；由宿主用 v-model:open 控制。 */
    open: boolean
    /** 当前模式：新建、重命名或移除。 */
    mode: 'create' | 'rename' | 'remove'
    /** 新建模式下的形态：在文件夹内创建相册，或关联已有文件夹。 */
    createMode: 'owned' | 'linked'
    /** 重命名或移除的目标相册；新建模式忽略。 */
    album?: AlbumSummary | null
}>()

const emit = defineEmits<{
    /** 关闭请求，宿主据此把 open 置回 false。 */
    'update:open': [value: boolean]
    /** 相册创建或关联完成。 */
    created: [album: AlbumSummary]
    /** 相册重命名完成。 */
    renamed: [album: AlbumSummary]
    /** 相册已移除。 */
    removed: [albumId: number]
}>()

/** 探测路径变化的防抖时长，单位毫秒。 */
const PROBE_DEBOUNCE_MS = 300

/** 新建对话框是否可见。 */
const createVisible = computed(() => props.open && props.mode === 'create')
/** 重命名对话框是否可见。 */
const renameVisible = computed(() => props.open && props.mode === 'rename')
/** 移除确认框是否可见。 */
const removeVisible = computed(() => props.open && props.mode === 'remove')

const createName = ref('')
const createPath = ref('')
/** 新建形态；进入对话框时从宿主传入的值固定下来。 */
const formMode = ref<'owned' | 'linked'>('owned')
const creating = ref(false)
const createError = ref<string | null>(null)
/** 关联前的文件夹探测结果；为空表示尚未探测。 */
const probeResult = ref<ProbeAlbumFolder | null>(null)
const renameName = ref('')
const renaming = ref(false)
const renameError = ref<string | null>(null)
const removing = ref(false)
const removeError = ref<string | null>(null)

/** 待触发的探测定时器。 */
let probeTimer: number | undefined

/** 新建对话框标题：两种形态分别命名。 */
const createTitle = computed<string>(() =>
    formMode.value === 'linked' ? t('album.linkFolder') : t('album.create'),
)

/** 新建对话框确认文案。 */
const createOkText = computed<string>(() => {
    if (formMode.value !== 'linked') {
        return t('common.create')
    }
    if (probeResult.value?.embedded === true && probeResult.value.registered === false) {
        return probeResult.value.compatible ? t('album.adoptAction') : t('album.rebuildAction')
    }
    return t('album.linkAction')
})

/** 关联形态的提示：根据探测结果说明数据会落在哪里。 */
const probeNotice = computed<string | null>(() => {
    const result = probeResult.value
    if (!result) {
        return null
    }
    if (formMode.value === 'owned') {
        return result.exists && result.embedded ? t('album.probeEmbedded') : null
    }
    if (!result.exists) {
        return t('album.probeMissing')
    }
    if (result.registered) {
        return t('album.probeRegistered')
    }
    if (result.embedded) {
        return result.compatible ? t('album.probeEmbeddedCompatible') : t('album.probeEmbedded')
    }
    return t('album.probeExternal')
})

/** 探测提示是否为错误态。 */
const probeFailed = computed<boolean>(() => probeResult.value !== null && !probeResult.value.exists)

/** 请求宿主关闭对话框。 */
function close(): void {
    emit('update:open', false)
}

/**
 * 取消待触发的探测。
 *
 * @returns 无
 */
function clearProbeTimer(): void {
    if (probeTimer !== undefined) {
        window.clearTimeout(probeTimer)
        probeTimer = undefined
    }
}

/**
 * 探测目标文件夹状态并同步提示与名称。
 *
 * @param path 待探测的路径
 * @returns 无
 */
async function runProbe(path: string): Promise<void> {
    const target = path.trim()
    if (target === '') {
        probeResult.value = null
        return
    }
    try {
        const result = await probeAlbumFolder(target)
        // 探测期间路径已被改掉时丢弃过期结果。
        if (createPath.value.trim() !== target) {
            return
        }
        probeResult.value = result
        if (result.registered && result.name) {
            createName.value = result.name
        }
    } catch {
        // 探测失败不阻塞创建，交由提交时的后端校验兜底。
        probeResult.value = null
    }
}

/** 路径变化时做防抖探测，避免手动输入时反复请求。 */
watch(createPath, (value) => {
    clearProbeTimer()
    if (formMode.value !== 'linked') {
        return
    }
    probeTimer = window.setTimeout(() => {
        probeTimer = undefined
        void runProbe(value)
    }, PROBE_DEBOUNCE_MS)
})

// 每次打开或切换模式都重置表单与错误，避免上一次的残值带进新任务。
watch(
    () => [props.open, props.mode] as const,
    ([open, mode]) => {
        if (!open) {
            clearProbeTimer()
            return
        }
        createError.value = null
        renameError.value = null
        removeError.value = null
        if (mode === 'create') {
            formMode.value = props.createMode
            createName.value = ''
            createPath.value = ''
            probeResult.value = null
        }
        if (mode === 'rename') {
            renameName.value = props.album?.name ?? ''
        }
    },
    { immediate: true },
)

/** 选择相册目录；名称为空时用目录名回填，并立即探测关联目标。 */
async function chooseAlbumFolder(): Promise<void> {
    const directory = await window.picturex.app.pickDirectory()
    if (!directory) {
        return
    }
    createPath.value = directory
    if (!createName.value.trim()) {
        createName.value = directory.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
    }
    if (formMode.value === 'linked') {
        clearProbeTimer()
        await runProbe(directory)
    }
}

/** 创建相册并通知父页面。 */
async function submitCreateAlbum(): Promise<void> {
    if (!createName.value.trim()) {
        createError.value = t('album.nameRequired')
        return
    }
    if (formMode.value === 'linked' && !createPath.value.trim()) {
        createError.value = t('album.linkedNeedsFolder')
        return
    }
    if (formMode.value === 'linked' && probeResult.value && !probeResult.value.exists) {
        createError.value = t('album.probeMissing')
        return
    }
    creating.value = true
    createError.value = null
    try {
        const album = await createAlbum(
            createName.value.trim(),
            createPath.value.trim() || undefined,
            formMode.value,
        )
        close()
        emit('created', album)
    } catch (caught) {
        createError.value = describeIpcError(caught, t('album.createFailed'))
    } finally {
        creating.value = false
    }
}

/** 提交相册重命名。 */
async function submitRenameAlbum(): Promise<void> {
    const target = props.album
    if (!target || !renameName.value.trim()) {
        renameError.value = t('album.nameRequired')
        return
    }
    renaming.value = true
    renameError.value = null
    try {
        const updated = await renameAlbum(target.id, renameName.value.trim())
        close()
        emit('renamed', updated)
    } catch (caught) {
        renameError.value = describeIpcError(caught, t('album.createFailed'))
    } finally {
        renaming.value = false
    }
}

/** 从应用移除相册。 */
async function submitRemoveAlbum(): Promise<void> {
    const target = props.album
    if (!target) {
        return
    }
    removing.value = true
    removeError.value = null
    try {
        await removeAlbum(target.id)
        close()
        emit('removed', target.id)
    } catch (caught) {
        removeError.value = describeIpcError(caught, t('common.error'))
    } finally {
        removing.value = false
    }
}
</script>

<template>
    <PxDialog
        :open="createVisible"
        :title="createTitle"
        :ok-text="createOkText"
        :cancel-text="t('common.cancel')"
        :confirm-loading="creating"
        @confirm="submitCreateAlbum"
        @cancel="close"
    >
        <div class="create">
            <template v-if="formMode === 'linked'">
                <span class="create__label">{{ t('album.linkFolder') }}</span>
                <DirectoryField
                    v-model="createPath"
                    :placeholder="t('album.locationLinkedPlaceholder')"
                    :enter-button="t('album.chooseLinkedFolder')"
                    @pick="chooseAlbumFolder"
                />
                <p
                    v-if="probeNotice"
                    class="create__notice"
                    :class="{ 'create__notice--error': probeFailed }"
                    role="status"
                >
                    {{ probeNotice }}
                </p>
                <label class="create__field">
                    <span class="create__label">{{ t('album.name') }}</span>
                    <PxInput
                        v-model="createName"
                        :placeholder="t('album.namePlaceholder')"
                        @keydown.enter="submitCreateAlbum"
                    />
                </label>
            </template>
            <template v-else>
                <label class="create__field">
                    <span class="create__label">{{ t('album.name') }}</span>
                    <PxInput
                        v-model="createName"
                        :placeholder="t('album.namePlaceholder')"
                        @keydown.enter="submitCreateAlbum"
                    />
                </label>
                <span class="create__label">{{ t('album.location') }}</span>
                <DirectoryField
                    v-model="createPath"
                    :placeholder="t('album.locationDefault')"
                    :enter-button="t('album.chooseFolder')"
                    @pick="chooseAlbumFolder"
                />
                <p class="create__hint">{{ t('album.ownedHint') }}</p>
            </template>
            <p v-if="createError" class="create__error" role="alert">{{ createError }}</p>
        </div>
    </PxDialog>

    <PxDialog
        :open="renameVisible"
        :title="t('album.rename')"
        :ok-text="t('common.save')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="renaming"
        @confirm="submitRenameAlbum"
        @cancel="close"
    >
        <div class="create">
            <label class="create__field">
                <span class="create__label">{{ t('album.name') }}</span>
                <PxInput v-model="renameName" :placeholder="t('album.namePlaceholder')" />
            </label>
            <p v-if="renameError" class="create__error" role="alert">{{ renameError }}</p>
        </div>
    </PxDialog>

    <PxDialog
        :open="removeVisible"
        :title="t('album.remove')"
        :ok-text="t('common.remove')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="removing"
        @confirm="submitRemoveAlbum"
        @cancel="close"
    >
        <div class="create">
            <p class="create__hint">
                {{
                    props.album?.kind === 'linked'
                        ? t('album.removeLinkedHint', { name: props.album?.name ?? '' })
                        : t('album.removeHint', { name: props.album?.name ?? '' })
                }}
            </p>
            <p v-if="removeError" class="create__error" role="alert">{{ removeError }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
.create {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.create__label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.create__field {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

.create__notice {
    margin: 0;
    padding: var(--px-space-8) var(--px-space-12);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.create__notice--error {
    color: var(--px-color-danger-fg);
}

.create__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.create__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}
</style>
