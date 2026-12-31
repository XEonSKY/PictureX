<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { KeybindingOverrides } from '../../contracts'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import { hasMessage, t } from '../../util/i18n'
import { keybindingLabel } from '../../util/keybindings'
import { trapFocusWithin } from '../../util/viewer/focus-trap'
import { buildViewerHelp } from '../../util/viewer/help'

/**
 * 查看器键位帮助浮层。
 *
 * 列出 viewer.* 动作在当前键位表下的生效键；Esc 或问号键由宿主关闭，
 * 点遮罩与关闭按钮也走同一个 close 事件。
 */
const props = withDefaults(
    defineProps<{
        /** 是否显示浮层 */
        open: boolean
        /** 用户键位覆盖表：帮助里显示生效键而不是默认键 */
        overrides?: KeybindingOverrides
    }>(),
    { overrides: () => ({}) },
)

const emit = defineEmits<{
    /** 关闭浮层 */
    close: []
}>()

/** 按当前生效键位展开的分组。 */
const groups = computed(() => buildViewerHelp(props.overrides))

/**
 * 动作的中英文标签。
 *
 * 键位动作随契约演进，界面可能先于文案拿到新 id；
 * 查不到时直接显示 id，避免把键名当作缺失文案刷出告警。
 *
 * @param action 动作 id
 * @returns 可展示的标签
 */
function actionLabel(action: string): string {
    const id = `settings.keybindings.action.${action}`
    return hasMessage(id) ? t(id) : action
}

/** 帮助面板节点：焦点陷阱与初始焦点都落在它内部（UI-18）。 */
const panelEl = ref<HTMLElement | null>(null)
/** 打开前持有焦点的元素，关闭时归还。 */
let previousFocus: HTMLElement | null = null

/** 打开时把焦点移到面板内第一个可聚焦元素（没有则聚焦面板本身）。 */
function focusInitial(): void {
    const panel = panelEl.value
    if (!panel) {
        return
    }
    const focusable = panel.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )
    ;(focusable ?? panel).focus()
}

watch(
    () => props.open,
    (open) => {
        if (open) {
            previousFocus =
                document.activeElement instanceof HTMLElement ? document.activeElement : null
            void nextTick(focusInitial)
        } else {
            previousFocus?.focus()
            previousFocus = null
        }
    },
)

/**
 * 把 Tab 焦点限制在面板内循环。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    trapFocusWithin(panelEl.value, event)
}

onBeforeUnmount(() => {
    previousFocus?.focus()
    previousFocus = null
})
</script>

<template>
    <Teleport to="body">
        <div
            v-if="props.open"
            class="viewer-help"
            role="dialog"
            aria-modal="true"
            :aria-label="t('viewer.helpTitle')"
            @click.self="emit('close')"
            @keydown="onKeydown"
        >
            <div ref="panelEl" class="viewer-help__panel" tabindex="-1">
                <header class="viewer-help__head">
                    <div>
                        <h2 class="viewer-help__title">{{ t('viewer.helpTitle') }}</h2>
                        <p class="viewer-help__hint">{{ t('viewer.helpHint') }}</p>
                    </div>
                    <PxIconButton
                        type="text"
                        size="small"
                        :label="t('viewer.close')"
                        @click="emit('close')"
                    >
                        <PxIcon name="close" :size="20" />
                    </PxIconButton>
                </header>

                <div class="viewer-help__groups">
                    <section
                        v-for="group in groups"
                        :key="group.id"
                        class="viewer-help__group"
                        :aria-label="t(`viewer.help.group.${group.id}`)"
                    >
                        <h3 class="viewer-help__group-title">
                            {{ t(`viewer.help.group.${group.id}`) }}
                        </h3>
                        <ul class="viewer-help__list">
                            <li
                                v-for="entry in group.entries"
                                :key="entry.action"
                                class="viewer-help__row"
                            >
                                <span class="viewer-help__action">
                                    {{ actionLabel(entry.action) }}
                                </span>
                                <kbd class="viewer-help__key">{{ keybindingLabel(entry.key) }}</kbd>
                            </li>
                        </ul>
                    </section>
                </div>
            </div>
        </div>
    </Teleport>
</template>

<style scoped>
/* 浮层铺满窗口，卡片居中；点遮罩关闭，面板本身阻止冒泡。 */
.viewer-help {
    position: fixed;
    z-index: var(--px-z-modal);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-24);
    background: var(--px-color-media-veil);
    inset: 0;
}

.viewer-help__panel {
    display: flex;
    width: min(560px, 100%);
    max-height: 100%;
    flex-direction: column;
    gap: var(--px-space-16);
    padding: var(--px-space-16);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-media-ink-1);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    box-shadow: var(--px-color-media-shadow-3);
    overflow: auto;
}

.viewer-help__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--px-space-12);
}

.viewer-help__title {
    margin: 0;
    font-size: var(--px-font-size-16);
    line-height: 24px;
    font-weight: var(--px-font-weight-medium);
}

.viewer-help__hint {
    margin: var(--px-space-4) 0 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.viewer-help__groups {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--px-space-16) var(--px-space-24);
}

.viewer-help__group-title {
    margin: 0 0 var(--px-space-8);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: var(--px-font-weight-medium);
}

.viewer-help__list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    margin: 0;
    padding: 0;
    list-style: none;
}

.viewer-help__row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.viewer-help__action {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.viewer-help__key {
    flex: 0 0 auto;
    min-width: var(--px-space-40);
    padding: var(--px-space-2) var(--px-space-8);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    text-align: center;
}

@media (max-width: 599px) {
    .viewer-help__groups {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
