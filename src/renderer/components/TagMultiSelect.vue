<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { GlobalTag } from '../contracts'
import PxSelect from '../design-system/components/PxSelect.vue'
import { listGlobalTags } from '../util/api/tags'
import { t } from '../util/i18n'

/**
 * 标签多选器。
 *
 * 用 AntdvNext 的 multiple Select 承载已选标签；输入由远端标签库搜索（含拼音），
 * 因此几千个标签也不需要一次性加载到前端。
 */
const props = withDefaults(
    defineProps<{
        /** 已选标签 ID 列表 */
        modelValue: string[]
        /** 搜索框占位文案 */
        placeholder?: string
    }>(),
    { placeholder: '' },
)

const emit = defineEmits<{
    /** 选中标签变化 */
    'update:modelValue': [value: string[]]
}>()

/** 当前搜索结果。 */
const items = ref<GlobalTag[]>([])
/** 已选集合索引，避免逐项 includes 造成 O(N×M)。 */
const modelSet = computed<ReadonlySet<string>>(() => new Set(props.modelValue))

/** 已选标签对象缓存，键为标签 ID。 */
const selected = ref<Record<string, GlobalTag>>({})

/** 搜索请求中。 */
const loading = ref(false)

/** 防抖定时器。 */
let timer: number | undefined

/** 请求序号，丢弃过期结果。 */
let requestId = 0

/** Select 选项：搜索结果 + 已选但不在结果里的标签。 */
const options = computed(() => {
    const map = new Map<string, { label: string; value: string }>()
    for (const tag of items.value) {
        map.set(tag.id, { label: tag.displayName || tag.name, value: tag.id })
    }
    for (const id of modelSet.value) {
        if (map.has(id)) {
            continue
        }
        const tag = selected.value[id]
        map.set(id, { label: tag ? tag.displayName || tag.name : id, value: id })
    }
    return [...map.values()]
})

/**
 * 读取标签结果，空关键词时取使用最多的前 60 个。
 *
 * @param keyword 搜索词
 * @returns 无
 */
async function load(keyword = ''): Promise<void> {
    const current = ++requestId
    loading.value = true
    try {
        const page = await listGlobalTags({
            ...(keyword.trim() ? { search: keyword.trim() } : {}),
            limit: 60,
        })
        if (current !== requestId) {
            return
        }
        items.value = page.items
        const next = { ...selected.value }
        const nextSet = new Set(props.modelValue)
        for (const tag of page.items) {
            if (nextSet.has(tag.id)) {
                next[tag.id] = tag
            }
        }
        selected.value = next
    } catch {
        if (current === requestId) {
            items.value = []
        }
    } finally {
        if (current === requestId) {
            loading.value = false
        }
    }
}

/**
 * 远程搜索防抖。
 *
 * @param keyword 搜索词
 * @returns 无
 */
function onSearch(keyword: string): void {
    if (timer !== undefined) {
        window.clearTimeout(timer)
    }
    timer = window.setTimeout(() => {
        timer = undefined
        void load(keyword)
    }, 250)
}

/**
 * 同步选中项；选中结果里的标签时补名称缓存。
 *
 * @param value 新的标签 ID 列表
 * @returns 无
 */
function onChange(value: string | string[]): void {
    const ids = Array.isArray(value) ? value : value ? [value] : []
    const idSet = new Set(ids)
    const next = { ...selected.value }
    for (const tag of items.value) {
        if (idSet.has(tag.id)) {
            next[tag.id] = tag
        }
    }
    selected.value = next
    emit('update:modelValue', ids)
}

onMounted(() => {
    void load()
})

onBeforeUnmount(() => {
    if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
    }
})
</script>

<template>
    <PxSelect
        :model-value="props.modelValue"
        :options="options"
        :placeholder="props.placeholder || t('tags.search')"
        :multiple="true"
        :filter-option="false"
        :loading="loading"
        :max-width="360"
        @search="onSearch"
        @update:model-value="onChange"
    />
</template>
