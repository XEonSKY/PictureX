<script setup lang="ts">
import { PxIcon } from '@picturex/ui'
import type { AssetSummary } from '@picturex/contracts'
import { t } from '../../lib/i18n'

defineProps<{
    /** 资产摘要 */
    item: AssetSummary
    /** 是否回收站：回收站只提供恢复 */
    trash: boolean
}>()

const emit = defineEmits<{
    /** 切换收藏 */
    favorite: [asset: AssetSummary]
    /** 请求删除 */
    remove: [asset: AssetSummary]
    /** 从回收站恢复 */
    restore: [asset: AssetSummary]
}>()
</script>

<template>
    <!-- 瓦片动作条用原生按钮：上千个瓦片各套一层带气泡的图标按钮，等于凭空多出几千个组件实例。 -->
    <span class="tile-actions">
        <button
            v-if="trash"
            type="button"
            class="tile-actions__button"
            :aria-label="t('asset.restore')"
            :title="t('asset.restore')"
            @click.stop="emit('restore', item)"
        >
            <PxIcon name="restore" :size="12" />
        </button>
        <template v-else>
            <button
                type="button"
                class="tile-actions__button"
                :aria-label="item.favorite ? t('asset.unfavorite') : t('asset.favorite')"
                :title="item.favorite ? t('asset.unfavorite') : t('asset.favorite')"
                @click.stop="emit('favorite', item)"
            >
                <PxIcon :name="item.favorite ? 'star-filled' : 'star'" :size="12" />
            </button>
            <button
                type="button"
                class="tile-actions__button tile-actions__button--danger"
                :aria-label="t('asset.remove')"
                :title="t('asset.remove')"
                @click.stop="emit('remove', item)"
            >
                <PxIcon name="trash" :size="12" />
            </button>
        </template>
    </span>
</template>

<style scoped>
.tile-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
}

.tile-actions__button {
    display: inline-flex;
    width: 24px;
    height: 24px;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-tile-action);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.tile-actions__button:hover {
    background: var(--px-color-media-tile-action-hover);
}

.tile-actions__button--danger:hover {
    color: var(--px-color-danger-fg);
}
</style>
