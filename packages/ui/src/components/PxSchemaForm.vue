<script setup lang="ts">
import { computed } from 'vue'
import type { PluginSettingField } from '@picturex/contracts'
import PxInput from './PxInput.vue'
import PxSelect from './PxSelect.vue'
import PxSwitch from './PxSwitch.vue'

/**
 * 由字段定义驱动的设置表单。
 *
 * 只支持布尔、数字、文本与下拉四类控件：插件声明的是「有哪些设置项」，
 * 具体控件、校验与落盘都由宿主提供，插件不必自带一套表单。
 * 组件不做校验，值按声明类型转换后交给调用方；越界与类型错误由引擎拒绝。
 */
const props = withDefaults(
    defineProps<{
        /** 字段定义 */
        fields: readonly PluginSettingField[]
        /** 当前值；缺失的键按字段默认值展示 */
        modelValue: Record<string, unknown>
    }>(),
    { modelValue: () => ({}) },
)

const emit = defineEmits<{
    /** 值变化：始终发出完整的新值对象 */
    'update:modelValue': [value: Record<string, unknown>]
}>()

/**
 * 读取一项的当前值：未设置时回落到字段默认值。
 *
 * @param field 字段定义
 * @returns 展示值
 */
function valueOf(field: PluginSettingField): unknown {
    const value = props.modelValue[field.key]
    return value === undefined ? field.default : value
}

/**
 * 写入一项，并抛出完整对象。
 *
 * @param field 字段定义
 * @param value 新值
 * @returns 无
 */
function update(field: PluginSettingField, value: unknown): void {
    emit('update:modelValue', { ...props.modelValue, [field.key]: value })
}

/**
 * 数字输入转成数值；空串表示清空，不强行写 0。
 *
 * @param field 字段定义
 * @param raw 输入框文本
 * @returns 无
 */
function updateNumber(field: PluginSettingField, raw: string): void {
    const trimmed = raw.trim()
    if (trimmed.length === 0) {
        update(field, undefined)
        return
    }
    const parsed = Number(trimmed)
    update(field, Number.isFinite(parsed) ? parsed : undefined)
}

/**
 * 下拉选项：未声明时给空列表，避免控件拿不到数组。
 *
 * @param field 字段定义
 * @returns 选项列表
 */
function optionsOf(field: PluginSettingField): { label: string; value: string }[] {
    return (field.options ?? []).map((option) => ({ label: option.label, value: option.value }))
}

/** 文本字段按密码框展示的判定。 */
const secretFields = computed(() => new Set(props.fields.filter((f) => f.secret).map((f) => f.key)))
</script>

<template>
    <div class="form">
        <div v-for="field in props.fields" :key="field.key" class="form__row">
            <div class="form__head">
                <span class="form__label">{{ field.title }}</span>
                <div
                    class="form__control"
                    :class="{ 'form__control--grow': field.type === 'string' }"
                >
                    <PxSwitch
                        v-if="field.type === 'boolean'"
                        :model-value="Boolean(valueOf(field))"
                        @update:model-value="(value: boolean) => update(field, value)"
                    />
                    <PxInput
                        v-else-if="field.type === 'number'"
                        :model-value="valueOf(field) === undefined ? '' : String(valueOf(field))"
                        :placeholder="field.placeholder ?? ''"
                        @update:model-value="(value: string) => updateNumber(field, value)"
                    />
                    <PxSelect
                        v-else-if="field.type === 'select'"
                        :model-value="String(valueOf(field) ?? '')"
                        :options="optionsOf(field)"
                        :placeholder="field.placeholder ?? ''"
                        @update:model-value="(value: string) => update(field, value)"
                    />
                    <PxInput
                        v-else
                        :model-value="String(valueOf(field) ?? '')"
                        :placeholder="field.placeholder ?? ''"
                        :type="secretFields.has(field.key) ? 'password' : 'text'"
                        @update:model-value="(value: string) => update(field, value)"
                    />
                </div>
            </div>
            <p v-if="field.description" class="form__hint">{{ field.description }}</p>
        </div>
    </div>
</template>

<style scoped>
.form {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-16);
    min-width: 0;
}

.form__row {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.form__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-4) var(--px-space-12);
}

.form__label {
    min-width: 0;
    flex: 1 1 120px;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}

.form__control {
    display: flex;
    flex: 0 0 auto;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    min-width: 0;
}

.form__control--grow {
    flex: 1 1 200px;
    justify-content: flex-end;
}

.form__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}
</style>
