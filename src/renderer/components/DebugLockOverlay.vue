<script setup lang="ts">
import PxButton from '../design-system/components/PxButton.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import { t } from '../util/i18n'

/**
 * 调试锁定覆盖层。
 *
 * 通过调试 API 进入调试模式时覆盖整个窗口，挡住鼠标操作，避免自动化调试期间误触；
 * 点击「解除锁定」后本次会话恢复交互，再次进入调试模式会重新出现。
 */
const emit = defineEmits<{
    /** 解除锁定 */
    unlock: []
}>()

/** 当前窗口尺寸文案。 */
const size = `${String(window.innerWidth)} × ${String(window.innerHeight)}`
</script>

<template>
    <div class="debug-lock" role="dialog" aria-modal="true" :aria-label="t('debug.lockTitle')">
        <div class="debug-lock__card">
            <span class="debug-lock__icon">
                <PxIcon name="warning" :size="20" />
            </span>
            <h2 class="debug-lock__title">{{ t('debug.lockTitle') }}</h2>
            <p class="debug-lock__hint">{{ t('debug.lockHint') }}</p>
            <p class="debug-lock__size">{{ t('debug.lockSize', { size }) }}</p>
            <PxButton type="primary" @click="emit('unlock')">{{ t('debug.unlock') }}</PxButton>
        </div>
    </div>
</template>

<style scoped>
.debug-lock {
    position: fixed;
    z-index: var(--px-z-debug);
    display: flex;
    inset: 0;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--px-color-media-stage-deep) 58%, transparent);
    backdrop-filter: blur(var(--px-media-blur-base));
    -webkit-backdrop-filter: blur(var(--px-media-blur-base));
    -webkit-app-region: no-drag;
}

.debug-lock__card {
    display: flex;
    width: min(360px, calc(100vw - 48px));
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-24);
    border: 1px solid var(--px-material-hairline);
    border-radius: var(--px-radius-20);
    background: var(--px-material-solid-bg);
    box-shadow: var(--px-shadow-3);
    text-align: center;
}

.debug-lock__icon {
    display: inline-flex;
    width: 44px;
    height: 44px;
    align-items: center;
    justify-content: center;
    border-radius: var(--px-radius-full);
    background: color-mix(in srgb, var(--px-color-warning) 16%, transparent);
    color: var(--px-color-warning-fg);
}

.debug-lock__title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    line-height: 26px;
    font-weight: var(--px-font-weight-bold);
}

.debug-lock__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.debug-lock__size {
    margin: 0 0 var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}
</style>
