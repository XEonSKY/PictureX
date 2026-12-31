<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PxCheckbox from '../design-system/components/PxCheckbox.vue'
import PxDialog from '../design-system/components/PxDialog.vue'
import { batchAssets } from '../util/engine'
import { ensureGlobalTags, useGlobalTags } from '../util/global-tags'
import { t } from '../util/i18n'

/** 组件属性。 */
const props = defineProps<{
    /** 弹窗是否可见。 */
    open: boolean
    /** 目标相册 ID。 */
    albumId: number
    /** 选中的资产序号。 */
    seqs: number[]
    /** 标签写入方式：add 追加、remove 移除、replace 覆盖。 */
    mode?: 'add' | 'remove' | 'replace'
}>()

const emit = defineEmits<{
    /** 关闭弹窗。 */
    close: []
    /** 打标签完成，携带影响数量。 */
    done: [count: number]
}>()

/** 全局标签缓存，与标签页共用同一份数据。 */
const { items, loading, error: loadError } = useGlobalTags()

/** 已勾选的标签 ID。 */
const selected = ref<string[]>([])
/** 勾选集合索引：候选列表逐行判断 O(1)，避免 N 个候选 × M 个已选反复 includes。 */
const selectedSet = computed<ReadonlySet<string>>(() => new Set(selected.value))

/** 是否正在提交。 */
const submitting = ref(false)

/** 最近一次提交错误。 */
const error = ref<string | null>(null)

/** 候选标签是否为空（加载完成后才判定，避免闪一下空态）。 */
const isEmpty = computed<boolean>(() => !loading.value && items.value.length === 0)

watch(
    () => props.open,
    (open) => {
        if (!open) {
            return
        }
        selected.value = []
        error.value = null
        submitting.value = false
        void ensureGlobalTags()
    },
    { immediate: true },
)

/**
 * 切换单个标签的勾选状态。
 *
 * @param id 标签 ID
 * @param checked 是否勾选
 * @returns 无
 */
function toggle(id: string, checked: boolean): void {
    if (checked) {
        if (!selectedSet.value.has(id)) {
            selected.value = [...selected.value, id]
        }
        return
    }
    selected.value = selected.value.filter((item) => item !== id)
}

/**
 * 整行点击切换勾选；点击复选框本身时交给复选框自己的事件，避免切换两次。
 *
 * @param event 点击事件
 * @param id 标签 ID
 * @returns 无
 */
function toggleFromRow(event: Event, id: string): void {
    const target = event.target
    if (target instanceof Element && target.closest('label, input') !== null) {
        return
    }
    toggle(id, !selectedSet.value.has(id))
}

/**
 * 提交批量打标签。
 *
 * @returns 无
 */
async function submit(): Promise<void> {
    if (submitting.value || props.seqs.length === 0 || selected.value.length === 0) {
        return
    }
    submitting.value = true
    error.value = null
    try {
        const result = await batchAssets(props.albumId, props.seqs, 'tag', {
            tagIds: [...selected.value],
            mode: props.mode ?? 'replace',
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
        :title="props.mode === 'remove' ? t('batch.untag') : t('batch.tag')"
        :ok-text="t('batch.apply')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="submitting"
        @confirm="submit"
        @cancel="emit('close')"
    >
        <div class="batch-tag">
            <p class="batch-tag__hint">
                {{ props.mode === 'remove' ? t('batch.untagHint') : t('batch.tagHint') }}
            </p>

            <p v-if="loading" class="batch-tag__status">{{ t('common.loading') }}</p>

            <p v-else-if="isEmpty" class="batch-tag__status">{{ t('batch.tagEmpty') }}</p>

            <div v-else v-px-scrollbar class="batch-tag__list" role="group">
                <div
                    v-for="tag in items"
                    :key="tag.id"
                    class="batch-tag__item"
                    role="checkbox"
                    :aria-checked="selectedSet.has(tag.id)"
                    :aria-label="tag.displayName"
                    :aria-disabled="submitting || undefined"
                    :tabindex="submitting ? -1 : 0"
                    @click="toggleFromRow($event, tag.id)"
                    @keydown.enter.prevent="toggleFromRow($event, tag.id)"
                    @keydown.space.prevent="toggleFromRow($event, tag.id)"
                >
                    <PxCheckbox
                        :model-value="selectedSet.has(tag.id)"
                        :disabled="submitting"
                        :aria-label="tag.displayName"
                        @update:model-value="toggle(tag.id, $event)"
                    />
                    <span class="batch-tag__name">{{ tag.displayName }}</span>
                    <span class="batch-tag__count">{{ tag.assetCount }}</span>
                </div>
            </div>

            <p v-if="loadError" class="batch-tag__error" role="alert">{{ loadError }}</p>
            <p v-if="error" class="batch-tag__error" role="alert">{{ error }}</p>
        </div>
    </PxDialog>
</template>

<style scoped>
/* 扁平风格：候选列表用 1px 描边加底色明度差，不加阴影。 */
.batch-tag {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.batch-tag__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

.batch-tag__status {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    margin: 0;
    padding: var(--px-space-8) 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.batch-tag__list {
    display: flex;
    max-height: 260px;
    flex-direction: column;
    gap: var(--px-space-2);
    padding: var(--px-space-8);
    overflow-y: auto;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.batch-tag__item {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-8);
    border-radius: var(--px-radius-8);
    cursor: pointer;
}

.batch-tag__item:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 6%, transparent);
}

.batch-tag__name {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.batch-tag__count {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.batch-tag__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
