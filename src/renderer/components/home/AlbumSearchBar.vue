<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { PxIcon, PxIconButton, PxInput, PxSpin, PxSwitch, PxTooltip } from '../../design-system'
import { t } from '../../util/i18n'

/** 组件属性：受控关键词与语义开关。 */
const props = withDefaults(
    defineProps<{
        /** 当前搜索关键词。 */
        modelValue?: string
        /** 是否按语义检索。 */
        semantic?: boolean
        /** 是否禁用输入与开关。 */
        disabled?: boolean
        /** 检索请求是否进行中。 */
        loading?: boolean
    }>(),
    { modelValue: '', semantic: false, disabled: false, loading: false },
)

/** 组件事件：同步输入、语义开关与防抖后的检索请求。 */
const emit = defineEmits<{
    /** 同步输入框文本。 */
    'update:modelValue': [value: string]
    /** 同步语义开关。 */
    'update:semantic': [value: boolean]
    /** 关键词防抖结束后请求检索。 */
    submit: [query: { search: string; semantic: boolean }]
}>()

/** 搜索输入防抖时长，单位毫秒。 */
const DEBOUNCE_MS = 250

const inputRef = ref<InstanceType<typeof PxInput> | null>(null)
const text = ref(props.modelValue)
/** 待触发的防抖定时器。 */
let timer: number | undefined

/** 语义开关双向绑定，切换后立即发起检索。 */
const semanticModel = computed({
    get: () => props.semantic,
    set: (value: boolean) => {
        emit('update:semantic', value)
        // 父组件的 props 尚未回流，直接用新值发起检索
        flush(value)
    },
})

/** 关键词是否非空，用于显示清除按钮。 */
const hasText = computed(() => text.value.length > 0)

/**
 * 取消待触发的防抖定时器。
 *
 * @returns 无
 */
function clearTimer(): void {
    if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
    }
}

/**
 * 立即发出当前检索请求并取消待触发的防抖。
 *
 * @returns 无
 */
function flush(semantic: boolean = props.semantic): void {
    clearTimer()
    emit('submit', { search: text.value.trim(), semantic })
}

/**
 * 处理输入变化：同步文本并做 250ms 防抖检索。
 *
 * @param value 输入框原始文本
 * @returns 无
 */
function onInput(value: string): void {
    text.value = value
    emit('update:modelValue', value)
    clearTimer()
    timer = window.setTimeout(() => {
        timer = undefined
        flush()
    }, DEBOUNCE_MS)
}

/** 清空关键词并立即恢复普通列表。 */
function clear(): void {
    if (text.value === '') {
        return
    }
    text.value = ''
    emit('update:modelValue', '')
    flush()
}

defineExpose({
    /**
     * 聚焦搜索输入框。
     *
     * @returns 无
     */
    focus: (): void => {
        inputRef.value?.focus()
    },
    /**
     * 清空关键词。
     *
     * @returns 无
     */
    clear,
})

watch(
    () => props.modelValue,
    (value) => {
        if (value !== text.value) {
            text.value = value
        }
    },
)

onBeforeUnmount(() => {
    clearTimer()
})
</script>

<template>
    <div class="search-bar">
        <div class="search-bar__field">
            <PxIcon class="search-bar__leading" name="search" :size="14" />
            <PxInput
                ref="inputRef"
                class="search-bar__input"
                size="small"
                :model-value="text"
                :disabled="disabled"
                :placeholder="t('search.placeholder')"
                @update:model-value="onInput"
                @keydown.enter="flush()"
                @keydown.esc="clear()"
            />
            <PxIconButton
                v-if="hasText"
                class="search-bar__clear"
                type="text"
                size="small"
                :label="t('search.clear')"
                :disabled="disabled"
                @click="clear"
            >
                <PxIcon name="close" :size="12" />
            </PxIconButton>
        </div>
        <PxSpin v-if="loading" class="search-bar__spinner" size="small" />
        <PxTooltip :title="t('search.semanticHint')">
            <label class="search-bar__semantic">
                <PxSwitch v-model="semanticModel" :disabled="disabled" />
                <span class="search-bar__label">{{ t('search.semantic') }}</span>
            </label>
        </PxTooltip>
    </div>
</template>

<style scoped>
.search-bar {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    align-items: center;
    gap: var(--px-space-12);
}

.search-bar__field {
    display: flex;
    min-width: 0;
    flex: 1 1 240px;
    align-items: center;
    gap: var(--px-space-4);
}

.search-bar__leading {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
}

.search-bar__input {
    min-width: 0;
    flex: 1 1 auto;
}

.search-bar__clear {
    flex: 0 0 auto;
}

.search-bar__spinner {
    flex: 0 0 auto;
}

.search-bar__semantic {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-8);
    cursor: default;
}

.search-bar__label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    white-space: nowrap;
}

@media (max-width: 599px) {
    .search-bar {
        gap: var(--px-space-8);
    }
}
</style>
