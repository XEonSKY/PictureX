<script setup lang="ts">
import { computed, ref } from 'vue'
import { PxButton, PxDialog, PxInput } from '@xeonsky/app-ui'
import { purgeTrash } from '../lib/engine'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'

/** Component props. */
const props = defineProps<{
    /** Target album id. */
    albumId: string
    /** 已勾选的回收站条目；非空时只清理这些条目 */
    selectedSeqs?: number[]
}>()

const emit = defineEmits<{
    purged: [count: number]
}>()

/** 本次实际清理的序号；为空表示清空整个回收站。 */
const targetSeqs = computed(() => {
    const seqs = props.selectedSeqs ?? []
    return seqs.length > 0 ? seqs : undefined
})

const dialogOpen = ref(false)
const purging = ref(false)
const message = ref<string | null>(null)
const error = ref<string | null>(null)
/** 用户输入的确认词；必须与当前语言的要求完全一致才允许提交。 */
const confirmText = ref('')

/** 当前语言要求的确认词。 */
const requiredWord = computed(() => t('trash.confirmWord'))

/** 确认词是否匹配。 */
const confirmMatched = computed(() => confirmText.value.trim() === requiredWord.value)

/** Open the purge confirmation dialog. */
function openDialog(): void {
    if (!props.albumId) {
        return
    }
    message.value = null
    error.value = null
    confirmText.value = ''
    dialogOpen.value = true
}

/** Close the purge confirmation dialog. */
function closeDialog(): void {
    dialogOpen.value = false
    confirmText.value = ''
}

/**
 * Permanently purge trashed assets for the album.
 *
 * @returns Nothing
 */
async function submitPurge(): Promise<void> {
    if (purging.value || !props.albumId) {
        return
    }
    if (!confirmMatched.value) {
        error.value = t('trash.confirmWordHint')
        return
    }
    purging.value = true
    error.value = null
    try {
        const result = await purgeTrash(props.albumId, targetSeqs.value)
        message.value = t('trash.purged', { count: result.removed })
        dialogOpen.value = false
        emit('purged', result.removed)
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        purging.value = false
    }
}
</script>

<template>
    <div class="trash-toolbar">
        <p v-if="error" class="trash-toolbar__error" role="alert">{{ error }}</p>
        <p v-else-if="message" class="trash-toolbar__result" role="status">{{ message }}</p>
        <PxButton size="small" :disabled="!props.albumId" @click="openDialog">
            {{ t('trash.purge') }}
        </PxButton>

        <PxDialog
            :open="dialogOpen"
            :title="t('trash.purge')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="purging"
            @confirm="submitPurge"
            @cancel="closeDialog"
        >
            <p class="trash-toolbar__hint">
                {{
                    targetSeqs
                        ? t('trash.purgeSelectedConfirm', { count: targetSeqs.length })
                        : t('trash.purgeConfirm')
                }}
            </p>
            <PxInput
                v-model="confirmText"
                :placeholder="t('trash.confirmWordHint')"
                :disabled="purging"
            />
        </PxDialog>
    </div>
</template>

<style scoped>
.trash-toolbar {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--px-space-12);
}

.trash-toolbar__result {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.trash-toolbar__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.trash-toolbar__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
}
</style>
