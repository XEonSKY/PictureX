<script setup lang="ts">
import { ref, watch } from 'vue'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxInput from '../design-system/components/PxInput.vue'
import PxTag from '../design-system/components/PxTag.vue'
import { getAssetTags, setAssetTags } from '../util/engine'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'

/** Component props. */
const props = defineProps<{
    /** Album id. */
    albumId: number
    /** Asset sequence, null when nothing is selected. */
    seq: number | null
    /** Dialog visibility. */
    open: boolean
}>()

const emit = defineEmits<{
    close: []
    saved: []
}>()

const names = ref<string[]>([])
const draft = ref('')
const loading = ref(false)
const saving = ref(false)
const error = ref<string | null>(null)

/** Token guarding against stale tag loads. */
let loadToken = 0

/**
 * Load the selected asset tags.
 *
 * @returns Nothing
 */
async function load(): Promise<void> {
    const token = ++loadToken
    const seq = props.seq
    names.value = []
    draft.value = ''
    error.value = null
    if (!props.open || seq === null) {
        loading.value = false
        return
    }
    loading.value = true
    try {
        const list = await getAssetTags(props.albumId, seq)
        if (token !== loadToken) {
            return
        }
        names.value = list.items.map((tag) => tag.name)
    } catch (caught) {
        if (token !== loadToken) {
            return
        }
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        if (token === loadToken) {
            loading.value = false
        }
    }
}

/**
 * Add the draft tag name to the current selection.
 *
 * @returns Nothing
 */
function addTag(): void {
    const name = draft.value.trim()
    if (!name) {
        return
    }
    const exists = names.value.some((item) => item.toLowerCase() === name.toLowerCase())
    if (!exists) {
        names.value = [...names.value, name]
    }
    draft.value = ''
}

/**
 * Remove a tag by index.
 *
 * @param index Tag index
 * @returns Nothing
 */
function removeTag(index: number): void {
    names.value = names.value.filter((_, offset) => offset !== index)
}

/**
 * Persist the current tag selection.
 *
 * @returns Nothing
 */
async function submit(): Promise<void> {
    const seq = props.seq
    if (seq === null) {
        return
    }
    if (draft.value.trim()) {
        addTag()
    }
    saving.value = true
    error.value = null
    try {
        await setAssetTags(props.albumId, seq, names.value)
        emit('saved')
        emit('close')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        saving.value = false
    }
}

watch(
    () => [props.open, props.seq, props.albumId] as const,
    () => {
        void load()
    },
    { immediate: true },
)
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('tags.assetEditor')"
        :ok-text="t('tags.apply')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="saving"
        @confirm="submit"
        @cancel="emit('close')"
    >
        <div class="tag-editor">
            <div class="tag-editor__add">
                <div class="tag-editor__input">
                    <PxInput
                        v-model="draft"
                        :placeholder="t('tags.namePlaceholder')"
                        :disabled="loading"
                        @keydown.enter.prevent="addTag"
                    />
                </div>
                <PxIconButton :label="t('tags.add')" :disabled="loading" @click="addTag">
                    <PxIcon name="plus" :size="16" />
                </PxIconButton>
            </div>

            <div v-if="names.length > 0" class="tag-editor__list">
                <PxTag
                    v-for="(name, index) in names"
                    :key="`${name}-${String(index)}`"
                    closable
                    @close="removeTag(index)"
                >
                    {{ name }}
                </PxTag>
            </div>

            <p v-if="error" class="tag-editor__error" role="alert">{{ error }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
.tag-editor {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.tag-editor__add {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.tag-editor__input {
    min-width: 0;
    flex: 1 1 160px;
}

.tag-editor__list {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

.tag-editor__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

@media (max-width: 599px) {
    .tag-editor__add {
        flex-direction: column;
        align-items: stretch;
    }
}
</style>
