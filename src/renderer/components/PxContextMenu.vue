<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { clamp } from 'es-toolkit'
import PxButton from '../design-system/components/PxButton.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import type { PxMenuItem } from '../design-system/components/types.ts'

/** Component props. */
const props = defineProps<{
    /** Whether the menu is visible. */
    open: boolean
    /** Viewport X coordinate. */
    x: number
    /** Viewport Y coordinate. */
    y: number
    /** Menu entries；与下拉菜单共用同一份 PxMenuItem 描述。 */
    items: PxMenuItem[]
}>()

const emit = defineEmits<{
    select: [key: string]
    close: []
}>()

/** Distance kept from the viewport edges. */
const margin = 8

const menu = ref<HTMLElement | null>(null)
const position = ref({ left: 0, top: 0 })
const ready = ref(false)
let listening = false

/**
 * Clamp the menu inside the viewport.
 *
 * @returns Nothing
 */
function clampPosition(): void {
    const element = menu.value
    if (!element) {
        return
    }
    const maxLeft = Math.max(margin, window.innerWidth - element.offsetWidth - margin)
    const maxTop = Math.max(margin, window.innerHeight - element.offsetHeight - margin)
    position.value = {
        left: clamp(props.x, margin, maxLeft),
        top: clamp(props.y, margin, maxTop),
    }
}

/**
 * Close the menu when a pointer lands outside of it.
 *
 * @param event Pointer event
 * @returns Nothing
 */
function onPointerDown(event: PointerEvent): void {
    const element = menu.value
    if (element && event.target instanceof Node && element.contains(event.target)) {
        return
    }
    emit('close')
}

/**
 * 读取菜单内的可聚焦项。
 *
 * @returns 菜单项按钮
 */
function menuButtons(): HTMLButtonElement[] {
    return Array.from(
        menu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    )
}

/**
 * Handle keyboard navigation: Escape closes, arrows and Home/End move focus.
 *
 * @param event Keyboard event
 * @returns Nothing
 */
function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
        emit('close')
        return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        return
    }
    const buttons = menuButtons()
    if (buttons.length === 0) {
        return
    }
    event.preventDefault()
    const active = document.activeElement
    const current = buttons.findIndex((button) => button === active)
    let next = 0
    if (event.key === 'End') {
        next = buttons.length - 1
    } else if (event.key === 'ArrowDown') {
        next = current < 0 ? 0 : (current + 1) % buttons.length
    } else if (event.key === 'ArrowUp') {
        next = current <= 0 ? buttons.length - 1 : current - 1
    }
    buttons[next]?.focus()
}

/** Attach global listeners. */
function addListeners(): void {
    if (listening) {
        return
    }
    listening = true
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeydown)
    window.addEventListener('resize', clampPosition)
    window.addEventListener('scroll', clampPosition, true)
}

/** Detach global listeners. */
function removeListeners(): void {
    if (!listening) {
        return
    }
    listening = false
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('keydown', onKeydown)
    window.removeEventListener('resize', clampPosition)
    window.removeEventListener('scroll', clampPosition, true)
}

/**
 * Emit a selection and dismiss the menu.
 *
 * @param key Entry key
 * @returns Nothing
 */
function onSelect(key: string): void {
    emit('select', key)
    emit('close')
}

watch(
    () => props.open,
    async (open) => {
        if (!open) {
            ready.value = false
            removeListeners()
            return
        }
        position.value = { left: props.x, top: props.y }
        ready.value = false
        addListeners()
        await nextTick()
        clampPosition()
        ready.value = true
        menuButtons()[0]?.focus()
    },
    { immediate: true },
)

onBeforeUnmount(removeListeners)
</script>

<template>
    <Teleport to="body">
        <div
            v-if="props.open"
            ref="menu"
            class="px-context-menu"
            :class="{ 'px-context-menu--ready': ready }"
            role="menu"
            tabindex="-1"
            :style="{ left: `${String(position.left)}px`, top: `${String(position.top)}px` }"
            @contextmenu.prevent
        >
            <template v-for="item in props.items" :key="item.key">
                <span v-if="item.separator" class="px-context-menu__separator" role="separator" />
                <PxButton
                    v-else
                    class="px-context-menu__item"
                    :class="{ 'px-context-menu__item--danger': item.danger }"
                    type="text"
                    role="menuitem"
                    :disabled="item.disabled === true"
                    :aria-checked="item.checked === undefined ? undefined : item.checked"
                    @click="onSelect(item.key)"
                >
                    <PxIcon
                        v-if="item.icon"
                        class="px-context-menu__icon"
                        :name="item.icon as never"
                        :size="14"
                    />
                    <span class="px-context-menu__label">{{ item.label }}</span>
                    <PxIcon
                        v-if="item.checked === true"
                        class="px-context-menu__check"
                        name="check"
                        :size="14"
                    />
                </PxButton>
            </template>
        </div>
    </Teleport>
</template>

<style scoped>
.px-context-menu {
    /* 任意位置弹出，取第三档材质保证复杂底图上的可读性。 */
    position: fixed;
    z-index: var(--px-z-dropdown);
    display: flex;
    min-width: 160px;
    flex-direction: column;
    padding: var(--px-space-4);
    border: 1px solid var(--px-material-hairline);
    border-radius: var(--px-radius-16);
    background: var(--px-material-thick-bg);
    box-shadow:
        var(--px-shadow-3),
        inset 0 1px 0 var(--px-material-highlight);
    backdrop-filter: blur(var(--px-material-thick-blur)) saturate(var(--px-material-saturate));
    -webkit-backdrop-filter: blur(var(--px-material-thick-blur))
        saturate(var(--px-material-saturate));
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.px-context-menu--ready {
    opacity: 1;
}

.px-context-menu__item {
    display: block;
    height: auto;
    padding: var(--px-space-8) var(--px-space-12);
    border: 0;
    border-radius: var(--px-radius-12);
    background: transparent;
    color: var(--px-color-text-1);
    font-family: var(--px-font-family);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    text-align: start;
    white-space: nowrap;
    cursor: pointer;
}

.px-context-menu__item:hover,
.px-context-menu__item:focus-visible {
    /* AntdvNext 的悬停与焦点规则特异性更高，这里压回菜单自身的扁平浅底。 */
    border: 0;
    background: color-mix(in srgb, var(--px-color-text-1) 7%, transparent);
}

.px-context-menu__item:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.px-context-menu__item--danger {
    color: var(--px-color-danger-fg);
}

.px-context-menu__item--danger:hover,
.px-context-menu__item--danger:focus-visible {
    border: 0;
    background: color-mix(in srgb, var(--px-color-text-1) 7%, transparent);
    color: var(--px-color-danger-fg);
}

/* 图标、勾选与分隔线：与下拉菜单共用同一套能力。 */
.px-context-menu__item {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: var(--px-space-8);
}

.px-context-menu__label {
    min-width: 0;
    flex: 1;
    text-align: start;
}

.px-context-menu__check {
    color: var(--px-color-brand);
}

.px-context-menu__separator {
    height: 1px;
    margin: var(--px-space-4) var(--px-space-8);
    background: var(--px-color-border-subtle);
}
</style>
