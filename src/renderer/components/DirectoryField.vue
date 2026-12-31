<script setup lang="ts">
import PxInputSearch from '../design-system/components/PxInputSearch.vue'
import { t } from '../util/i18n'

/**
 * 目录选择输入框。
 *
 * 路径可手输，回车或右侧按钮打开目录选择器，清空交给输入框自带的清除按钮。
 * 不再叠加左右图标按钮，避免一行里出现三个相同入口。
 */
const props = withDefaults(
    defineProps<{
        /** 当前路径 */
        modelValue: string
        /** 占位文案 */
        placeholder?: string
        /** 浏览中 */
        loading?: boolean
        /** 是否禁用 */
        disabled?: boolean
        /** 选择按钮文案 */
        enterButton?: string
    }>(),
    {
        placeholder: '',
        loading: false,
        disabled: false,
        enterButton: '',
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 路径变化 */
    'update:modelValue': [value: string]
    /** 请求打开目录选择器 */
    pick: []
}>()
</script>

<template>
    <div class="dir-field" :class="{ 'dir-field--disabled': props.disabled }">
        <PxInputSearch
            class="dir-field__input"
            :model-value="props.modelValue"
            :placeholder="props.placeholder"
            :enter-button="props.enterButton || t('directory.pick')"
            :disabled="props.disabled || props.loading"
            size="middle"
            @update:model-value="emit('update:modelValue', $event)"
            @search="emit('pick')"
        />
    </div>
</template>

<style scoped>
.dir-field {
    display: flex;
    width: 100%;
    max-width: 440px;
    min-width: 0;
    align-items: center;
}

.dir-field__input {
    min-width: 0;
    flex: 1;
}

.dir-field--disabled {
    opacity: 0.6;
}
</style>
