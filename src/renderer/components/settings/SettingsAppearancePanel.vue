<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxSelect from '../../design-system/components/PxSelect.vue'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import { pxAccentPresets } from '../../design-system/theme.ts'
import { t } from '../../util/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：外观分区的设置草稿。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 主题下拉选项。 */
const themeOptions = computed(() => [
    { label: t('settings.theme.system'), value: 'system' },
    { label: t('settings.theme.light'), value: 'light' },
    { label: t('settings.theme.dark'), value: 'dark' },
])

/** 语言下拉选项。 */
const languageOptions = computed(() => [
    { label: t('settings.lang.zh'), value: 'zh-CN' },
    { label: t('settings.lang.en'), value: 'en-US' },
])

/** 高级视觉效果双向绑定。 */
const advancedVisuals = computed({
    get: () => props.settings.advancedVisuals,
    set: (value: boolean) => {
        emit('change', { advancedVisuals: value })
    },
})

/** 硬件加速双向绑定。 */
const hardwareAcceleration = computed({
    get: () => props.settings.hardwareAcceleration,
    set: (value: boolean) => {
        emit('change', { hardwareAcceleration: value })
    },
})

/**
 * 应用主题色。
 *
 * @param value 颜色值
 * @returns 无
 */
function applyAccent(value: string): void {
    if (/^#[0-9a-fA-F]{6}$/.test(value)) {
        emit('change', { accentColor: value })
    }
}

/** 跟随系统缩放双向绑定。 */
const followSystemScale = computed({
    get: () => props.settings.followSystemScale,
    set: (value: boolean) => {
        emit('change', { followSystemScale: value })
    },
})

/**
 * 应用主题选择。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onThemeChange(value: string): void {
    if (value === 'system' || value === 'light' || value === 'dark') {
        emit('change', { theme: value })
    }
}

/**
 * 应用语言选择。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onLanguageChange(value: string): void {
    if (value === 'zh-CN' || value === 'en-US') {
        emit('change', { language: value })
    }
}
</script>

<template>
    <SettingsSection :title="t('settings.card.theme')">
        <SettingsRow :label="t('settings.theme')">
            <PxSelect
                :model-value="settings.theme"
                :options="themeOptions"
                :max-width="200"
                @update:model-value="onThemeChange"
            />
        </SettingsRow>
        <SettingsRow :label="t('settings.language')" :hint="t('settings.languageHint')">
            <PxSelect
                :model-value="settings.language"
                :options="languageOptions"
                :max-width="200"
                @update:model-value="onLanguageChange"
            />
        </SettingsRow>
        <SettingsRow :label="t('settings.accent')" :hint="t('settings.accentHint')">
            <span class="accent">
                <input
                    class="accent__picker"
                    type="color"
                    :value="settings.accentColor"
                    :aria-label="t('settings.accent')"
                    @input="applyAccent(($event.target as HTMLInputElement).value)"
                />
                <span class="accent__value">{{ settings.accentColor.toUpperCase() }}</span>
                <PxButton
                    v-for="preset in pxAccentPresets"
                    :key="preset.value"
                    size="small"
                    :style="{ '--preset-color': preset.value }"
                    class="accent__preset"
                    :aria-label="preset.label"
                    :title="preset.label"
                    @click="applyAccent(preset.value)"
                />
            </span>
        </SettingsRow>
    </SettingsSection>

    <SettingsSection :title="t('settings.card.visuals')">
        <SettingsRow :label="t('settings.visual')" :hint="t('settings.visualHint')">
            <PxSwitch v-model="advancedVisuals" :aria-label="t('settings.visual')" />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.hardwareAcceleration')"
            :hint="t('settings.hardwareAccelerationHint')"
        >
            <PxSwitch
                v-model="hardwareAcceleration"
                :aria-label="t('settings.hardwareAcceleration')"
            />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.followSystemScale')"
            :hint="t('settings.followSystemScaleHint')"
        >
            <PxSwitch v-model="followSystemScale" :aria-label="t('settings.followSystemScale')" />
        </SettingsRow>
    </SettingsSection>
</template>

<style scoped>
.accent {
    display: inline-flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--px-space-8);
}

.accent__picker {
    width: 36px;
    height: 32px;
    padding: 0;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: transparent;
    cursor: pointer;
}

.accent__value {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.accent__preset {
    width: 24px;
    min-width: 24px;
    height: 24px;
    padding: 0;
    border-color: transparent;
    border-radius: var(--px-radius-full);
    background: var(--preset-color);
}

.accent__preset:hover {
    transform: scale(1.08);
}
</style>
