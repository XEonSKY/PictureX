<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { clamp } from 'es-toolkit'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxInput from '../design-system/components/PxInput.vue'
import { batchAssets } from '../util/engine'
import { t } from '../util/i18n'

/** 组件属性。 */
const props = defineProps<{
    /** 弹窗是否可见。 */
    open: boolean
    /** 目标相册 ID。 */
    albumId: number
    /** 选中的资产序号。 */
    seqs: number[]
}>()

const emit = defineEmits<{
    /** 关闭弹窗。 */
    close: []
    /** 重命名完成，携带影响数量。 */
    done: [count: number]
}>()

/** 文件名前缀。 */
const prefix = ref('')

/** 起始序号的原始输入。 */
const startText = ref('1')

/** 补零位数的原始输入。 */
const padText = ref('3')

/** 是否正在提交。 */
const submitting = ref(false)

/** 最近一次提交错误。 */
const error = ref<string | null>(null)

/** 起始序号：非法输入回落 0，并收敛到契约上限。 */
const startNumber = computed<number>(() => {
    const parsed = Number.parseInt(startText.value, 10)
    if (!Number.isFinite(parsed) || parsed < 0) {
        return 0
    }
    return Math.min(parsed, 999999)
})

/** 补零位数：非法输入回落 1，并收敛到 1–6。 */
const padNumber = computed<number>(() => {
    const parsed = Number.parseInt(padText.value, 10)
    if (!Number.isFinite(parsed)) {
        return 1
    }
    return clamp(parsed, 1, 6)
})

/** 预览示例：前缀 + 补齐序号的样张，用来确认补零位数。 */
const preview = computed<string>(() => {
    const sample = `${prefix.value}${String(startNumber.value).padStart(padNumber.value, '0')}.jpg`
    return t('batch.renamePreview', { sample })
})

/** 每次打开弹窗都回到默认模板，避免沿用上一次的残留输入。 */
function reset(): void {
    prefix.value = ''
    startText.value = '1'
    padText.value = '3'
    submitting.value = false
    error.value = null
}

watch(
    () => props.open,
    (open) => {
        if (open) {
            reset()
        }
    },
    { immediate: true },
)

/**
 * 只保留数字字符，序号与位数不接受其它输入。
 *
 * @param value 输入框原始值
 * @param limit 最大字符数
 * @returns 过滤后的数字串
 */
function digitsOnly(value: string, limit: number): string {
    return value.replace(/\D/g, '').slice(0, limit)
}

/**
 * 提交批量重命名。
 *
 * @returns 无
 */
async function submit(): Promise<void> {
    if (submitting.value || props.seqs.length === 0) {
        return
    }
    submitting.value = true
    error.value = null
    try {
        const result = await batchAssets(props.albumId, props.seqs, 'rename', {
            rename: {
                prefix: prefix.value.trim(),
                start: startNumber.value,
                pad: padNumber.value,
            },
        })
        emit('done', result.affected)
        emit('close')
    } catch (caught) {
        error.value = caught instanceof Error && caught.message ? caught.message : t('common.error')
    } finally {
        submitting.value = false
    }
}
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('batch.rename')"
        :ok-text="t('batch.apply')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="submitting"
        @confirm="submit"
        @cancel="emit('close')"
    >
        <div class="batch-rename" @keydown.enter.prevent="submit">
            <p class="batch-rename__hint">{{ t('batch.renameHint') }}</p>

            <div class="batch-rename__grid">
                <label class="batch-rename__field">
                    <span class="batch-rename__label">{{ t('batch.renamePrefix') }}</span>
                    <PxInput v-model="prefix" :disabled="submitting" />
                </label>
                <label class="batch-rename__field">
                    <span class="batch-rename__label">{{ t('batch.renameStart') }}</span>
                    <PxInput
                        :model-value="startText"
                        :disabled="submitting"
                        @update:model-value="startText = digitsOnly($event, 6)"
                    />
                </label>
                <label class="batch-rename__field">
                    <span class="batch-rename__label">{{ t('batch.renamePad') }}</span>
                    <PxInput
                        :model-value="padText"
                        :disabled="submitting"
                        @update:model-value="padText = digitsOnly($event, 1)"
                    />
                </label>
            </div>

            <p class="batch-rename__preview" role="status">{{ preview }}</p>

            <p v-if="error" class="batch-rename__error" role="alert">{{ error }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
/* 扁平风格：只用 1px 描边与底色明度差，不加阴影。 */
.batch-rename {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.batch-rename__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

.batch-rename__grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: var(--px-space-12);
}

.batch-rename__field {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.batch-rename__label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.batch-rename__preview {
    margin: 0;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
    font-family: ui-monospace, monospace;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    overflow-wrap: anywhere;
}

.batch-rename__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
