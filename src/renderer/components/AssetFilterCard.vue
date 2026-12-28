<script setup lang="ts">
import { ref, watch } from 'vue'
import PxButton from '../design-system/components/PxButton.vue'
import PxInput from '../design-system/components/PxInput.vue'
import PxSwitch from '../design-system/components/PxSwitch.vue'
import TagMultiSelect from './TagMultiSelect.vue'

/**
 * 资产筛选卡片。
 *
 * 相册工具栏与图库页共用同一份结构：关键词、标签多选、仅收藏、重置；
 * 排序、方向等页级差异走默认插槽，卡片本身不认识排序字段。
 */
const props = withDefaults(
    defineProps<{
        /** 关键词占位文案 */
        searchPlaceholder: string
        /** 关键词字段说明；为空时不渲染标签 */
        searchLabel?: string
        /** 标签字段说明 */
        tagLabel: string
        /** 标签选择器占位文案 */
        tagPlaceholder: string
        /** 仅收藏说明 */
        favoriteLabel: string
        /** 重置按钮文案 */
        resetLabel: string
        /** 自增即请求聚焦关键词输入框；用信号而不是暴露方法，保持单向数据流 */
        focusRequest?: number
    }>(),
    { searchLabel: '', focusRequest: 0 },
)

/** 关键词。 */
const search = defineModel<string>('search', { default: '' })
/** 标签多选；多选语义为同时命中。 */
const tagIds = defineModel<string[]>('tagIds', { default: () => [] })
/** 是否只看收藏。 */
const favorite = defineModel<boolean>('favorite', { default: false })

const emit = defineEmits<{
    /** 回车或 Esc：请求立即检索 */
    submit: []
    /** 重置全部筛选 */
    reset: []
}>()

/** 关键词输入框实例。 */
const searchInput = ref<InstanceType<typeof PxInput> | null>(null)

watch(
    () => props.focusRequest,
    (value) => {
        if (value > 0) {
            searchInput.value?.focus()
        }
    },
)
</script>

<template>
    <div class="filter-card">
        <label v-if="props.searchLabel" class="filter-card__row">
            <span class="filter-card__label">{{ props.searchLabel }}</span>
            <PxInput
                ref="searchInput"
                class="filter-card__search"
                size="small"
                :model-value="search"
                :placeholder="props.searchPlaceholder"
                @update:model-value="search = $event"
                @keydown.enter="emit('submit')"
                @keydown.esc="emit('submit')"
            />
        </label>
        <div v-else class="filter-card__row">
            <PxInput
                ref="searchInput"
                class="filter-card__search"
                size="small"
                :model-value="search"
                :placeholder="props.searchPlaceholder"
                @update:model-value="search = $event"
                @keydown.enter="emit('submit')"
                @keydown.esc="emit('submit')"
            />
        </div>

        <div class="filter-card__row">
            <span class="filter-card__label">{{ props.tagLabel }}</span>
            <TagMultiSelect v-model="tagIds" :placeholder="props.tagPlaceholder" />
        </div>

        <label class="filter-card__row filter-card__row--inline">
            <PxSwitch v-model="favorite" />
            <span class="filter-card__label filter-card__label--inline">
                {{ props.favoriteLabel }}
            </span>
        </label>

        <slot />

        <div class="filter-card__footer">
            <PxButton type="text" size="small" @click="emit('reset')">
                {{ props.resetLabel }}
            </PxButton>
        </div>
    </div>
</template>

<style scoped>
/* 筛选卡片：竖排分组，字段说明在上、控件在下。 */
.filter-card {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

.filter-card__row {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.filter-card__row--inline {
    flex-direction: row;
    align-items: center;
    gap: var(--px-space-8);
}

.filter-card__search {
    width: 100%;
}

.filter-card__label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
}

.filter-card__label--inline {
    cursor: default;
}

.filter-card__footer {
    display: flex;
    justify-content: flex-end;
}
</style>
