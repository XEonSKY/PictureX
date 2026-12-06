<script setup lang="ts">
import { PxButton, PxIcon } from '@picturex/ui'
import { t } from '../../lib/i18n'
import { requestView } from '../../lib/navigation'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：关于分区。 */
defineProps<{
    /** 应用版本号。 */
    version: string
}>()
</script>

<template>
    <SettingsSection :title="t('settings.about')" :hint="t('settings.aboutHint')" wide>
        <p class="about__line">{{ t('settings.version', { version }) }}</p>
        <PxButton size="small" @click="requestView('license')">
            <PxIcon name="info" :size="14" />
            {{ t('settings.openLicense') }}
        </PxButton>
    </SettingsSection>
</template>

<style scoped>
.about__line {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.about__license {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}
</style>
