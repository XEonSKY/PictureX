<script setup lang="ts">
import { onErrorCaptured, ref, watch } from 'vue'
import { PxButton } from '@xeonsky/app-ui'
import { t } from '../lib/i18n'

/**
 * 插件组件错误边界。
 *
 * 外部插件的渲染异常不能拖垮宿主页面：捕获后展示可读占位，
 * 切换插件标识时重置状态，用户可以用重试按钮重新挂载子树。
 */
const props = defineProps<{
    /** 插件标识，用于日志与切换时重置 */
    pluginId: string
}>()

/** 是否已经捕获到异常。 */
const failed = ref(false)
/** 捕获到的错误说明。 */
const detail = ref('')

onErrorCaptured((error) => {
    failed.value = true
    detail.value = error instanceof Error ? error.message : String(error)
    console.error(`[plugin] ${props.pluginId} render failed`, error)
    return false
})

watch(
    () => props.pluginId,
    () => {
        failed.value = false
        detail.value = ''
    },
)

/**
 * 重新挂载插件子树。
 *
 * @returns 无
 */
function retry(): void {
    failed.value = false
    detail.value = ''
}
</script>

<template>
    <div class="plugin-boundary">
        <div v-if="failed" class="plugin-boundary__alert" role="alert">
            <p class="plugin-boundary__title">{{ t('common.error') }}</p>
            <p v-if="detail" class="plugin-boundary__detail">{{ detail }}</p>
            <PxButton size="small" @click="retry">{{ t('common.retry') }}</PxButton>
        </div>
        <slot v-else />
    </div>
</template>

<style scoped>
.plugin-boundary {
    display: flex;
    min-width: 0;
    min-height: 0;
    flex: 1;
    flex-direction: column;
}

.plugin-boundary__alert {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    align-items: flex-start;
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-12);
    color: var(--px-color-media-ink-2);
}

.plugin-boundary__title {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-14);
}

.plugin-boundary__detail {
    margin: 0;
    font-size: var(--px-font-size-12);
    overflow-wrap: anywhere;
}
</style>
