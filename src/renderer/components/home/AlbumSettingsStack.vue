<script setup lang="ts">
import { ref } from 'vue'
import type { AlbumSummary } from '../../contracts'
import { t } from '../../util/i18n'
import AlbumDangerSection from './AlbumDangerSection.vue'
import AlbumIdentitySection from './AlbumIdentitySection.vue'
import AlbumOverviewSection from './AlbumOverviewSection.vue'
import AlbumSourceSection from './AlbumSourceSection.vue'

/** 组件属性。 */
const props = defineProps<{
    /** 当前相册。 */
    album: AlbumSummary
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 相册信息更新。 */
    updated: [album: AlbumSummary]
    /** 相册已移除。 */
    removed: [albumId: number]
}>()

/** 「解除关联」由目录来源卡片发起，交给底部危险操作区弹出确认框。 */
const pendingRemove = ref(false)

/** 请求移除相册：滚动到危险区并弹出确认框。 */
function requestRemove(): void {
    pendingRemove.value = true
    requestAnimationFrame(() => {
        document.getElementById('album-settings-danger')?.scrollIntoView({
            behavior: 'smooth',
            block: 'start',
        })
    })
}

/** 确认框已打开，清掉待处理标记，避免再次触发时重复弹出。 */
function onRemoveOpened(): void {
    pendingRemove.value = false
}
</script>

<template>
    <div v-px-scrollbar class="album-settings" role="region" :aria-label="t('tab.settings')">
        <div class="album-settings__container">
            <div class="album-settings__grid">
                <AlbumOverviewSection :album="props.album" @updated="emit('updated', $event)" />
                <AlbumIdentitySection :album="props.album" @updated="emit('updated', $event)" />
                <AlbumSourceSection
                    :album="props.album"
                    @updated="emit('updated', $event)"
                    @remove="requestRemove"
                />
                <div id="album-settings-danger" class="album-settings__danger">
                    <AlbumDangerSection
                        :album="props.album"
                        :auto-open="pendingRemove"
                        @remove-opened="onRemoveOpened"
                        @removed="emit('removed', $event)"
                    />
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* 单页设置：所有分区纵向排列，不再分页面切换；正文限宽居中并统一间距与边距。 */
.album-settings {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
    padding: var(--px-space-24) var(--px-space-32);
}

.album-settings__container {
    display: flex;
    width: 100%;
    max-width: 820px;
    margin: 0 auto;
    flex-direction: column;
}

.album-settings__grid {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-24);
}

/* 危险操作区与普通设置保持间距并加分隔线，降低误触风险。 */
.album-settings__danger {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-16);
    padding-top: var(--px-space-24);
    border-top: 1px solid var(--px-color-border-subtle);
}

@media (max-width: 839px) {
    .album-settings {
        padding: var(--px-space-16);
    }

    .album-settings__grid {
        gap: var(--px-space-16);
    }
}
</style>
