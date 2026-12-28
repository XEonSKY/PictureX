<script setup lang="ts">
import { ref, watch } from 'vue'
import PxInput from '../../design-system/components/PxInput.vue'

/**
 * 设置页文本输入：本地暂存输入值，失焦或回车才向外提交。
 *
 * 设置是自动保存的，逐字符提交会让「地址填一半」的中间状态也写进配置并触发后端动作；
 * 因此输入过程中只更新本地缓冲，失焦或回车才提交，Esc 放弃本次编辑。
 */
const props = withDefaults(
    defineProps<{
        /** 已保存的值。 */
        modelValue: string
        /** 占位文案。 */
        placeholder?: string
        /** 是否禁用。 */
        disabled?: boolean
        /** 输入框宽度上限（px），地址一类长文本给宽一些。 */
        maxWidth?: number
    }>(),
    { placeholder: '', disabled: false, maxWidth: 320 },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 提交新值；值未变化时不触发。 */
    'update:modelValue': [value: string]
}>()

/** 输入中的本地缓冲值。 */
const local = ref<string>(props.modelValue)

/** 外部值变化（保存成功、切换分区）时同步缓冲。 */
watch(
    () => props.modelValue,
    (value) => {
        if (value !== local.value) {
            local.value = value
        }
    },
)

/**
 * 提交缓冲值：去首尾空白，未变化则不提交。
 *
 * @returns 无
 */
function commit(): void {
    const next = local.value.trim()
    if (next === props.modelValue) {
        return
    }
    local.value = next
    emit('update:modelValue', next)
}

/**
 * 回车提交并失焦，Esc 放弃本次编辑。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    const target = event.target as HTMLInputElement | null
    if (event.key === 'Enter') {
        commit()
        target?.blur()
        return
    }
    if (event.key === 'Escape') {
        local.value = props.modelValue
        target?.blur()
    }
}
</script>

<template>
    <div
        class="textfield"
        :style="{ maxWidth: `${String(props.maxWidth)}px` }"
        @focusout="commit"
        @keydown="onKeydown"
    >
        <PxInput
            v-model="local"
            :placeholder="props.placeholder"
            :disabled="props.disabled"
            size="middle"
        />
    </div>
</template>

<style scoped>
.textfield {
    width: 100%;
}
</style>
