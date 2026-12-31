<script setup lang="ts">
import { computed } from 'vue'
import type { ViewerInfoPage } from '../../util/viewer/info-page'
import { t } from '../../util/i18n'

/**
 * 详情抽屉里的多页页签：本地详情与模块注册的扩展页。
 *
 * 外观与项目其它二级导航一致：薄底胶囊容器 + 选中项实心胶囊；
 * 颜色全部走 media 组 Token，落在深色抽屉上仍然清晰。
 */
const props = withDefaults(
    defineProps<{
        /** 当前页；不在 pages 里时按第一页显示 */
        page: string
        /** 可选页，按展示顺序排列；只有一页时隐藏页签 */
        pages: readonly ViewerInfoPage[]
    }>(),
    {},
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 请求切换到某一页 */
    'update:page': [page: string]
}>()

/** 是否显示页签：只有两页以上才需要切换。 */
const visible = computed(() => props.pages.length > 1)

/**
 * 提交切换；目标页与当前页相同时不发事件。
 *
 * @param page 目标页键
 * @returns 无
 */
function commit(page: string): void {
    if (page === props.page) {
        return
    }
    emit('update:page', page)
}

/**
 * 键盘操作：左右方向键在页签之间循环，Home/End 跳到首末页。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    const count = props.pages.length
    if (!visible.value || count === 0) {
        return
    }
    const index = Math.max(
        0,
        props.pages.findIndex((item) => item.key === props.page),
    )
    let next: number
    if (event.key === 'ArrowRight') {
        next = (index + 1) % count
    } else if (event.key === 'ArrowLeft') {
        next = (index - 1 + count) % count
    } else if (event.key === 'Home') {
        next = 0
    } else if (event.key === 'End') {
        next = count - 1
    } else {
        return
    }
    event.preventDefault()
    event.stopPropagation()
    commit(props.pages[next]?.key ?? '')
}
</script>

<template>
    <div v-if="visible" class="info-tabs" role="tablist" :aria-label="t('viewer.info')">
        <button
            v-for="item in pages"
            :key="item.key"
            type="button"
            role="tab"
            class="info-tabs__item"
            :class="{ 'info-tabs__item--active': item.key === page }"
            :aria-selected="item.key === page"
            :tabindex="item.key === page ? 0 : -1"
            @click="commit(item.key)"
            @keydown="onKeydown"
        >
            {{ item.label }}
        </button>
    </div>
</template>

<style scoped>
/*
 * 与抽屉里的卡片同一组 Token：薄底容器 + 发丝描边 + 实心胶囊选中项。
 * 只排一层，不再叠滑块指示器，切换手感与项目其它页签一致。
 */
.info-tabs {
    display: flex;
    flex: 0 0 auto;
    gap: var(--px-space-4);
    padding: var(--px-space-4);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill);
}

html[data-visuals='performance'] .info-tabs {
    background: var(--px-color-media-veil-strong);
}

.info-tabs__item {
    flex: 1;
    min-width: 0;
    height: 32px;
    padding: 0 var(--px-space-12);
    border: 1px solid transparent;
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-2);
    cursor: pointer;
    font: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: 600;
    white-space: nowrap;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.info-tabs__item:hover {
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

.info-tabs__item--active,
.info-tabs__item--active:hover {
    border-color: var(--px-color-media-line-strong);
    background: var(--px-color-media-glass-inner);
    color: var(--px-color-brand);
}

.info-tabs__item:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

@media (prefers-reduced-motion: reduce) {
    .info-tabs__item {
        transition: none;
    }
}
</style>
