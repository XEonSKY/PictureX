<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { t } from '../../util/i18n'
import {
    colorPresets,
    formatHexLabel,
    hexToHsv,
    hsvToHex,
    hueGradientCss,
    normalizeHex,
    svGradientCss,
    type HsvColor,
} from '../../util/color-utils'

/**
 * 画笔颜色选择器：饱和度/明度方块、色相条、色值输入、预设色板与最近色。
 *
 * 颜色经 update:modelValue 上抛；「屏幕取色」与「从图中取色」只上抛 pick，
 * 具体拾色流程由编辑器负责，本组件不碰画布与截图。
 */

const props = withDefaults(
    defineProps<{
        /** 当前画笔色，形如 #rrggbb */
        modelValue: string
        /** 最近使用过的颜色，按时间倒序 */
        recent?: string[]
    }>(),
    { recent: () => [] },
)

const emit = defineEmits<{
    /** 颜色变化 */
    'update:modelValue': [value: string]
    /** 请求取色：screen 为屏幕取色，image 为从图中取色 */
    pick: [mode: 'screen' | 'image']
}>()

/** 本地 HSV：拖动时即时生效，外部色值变化时再同步。 */
const hsv = ref<HsvColor>(hexToHsv(props.modelValue))
/** 十六进制输入框草稿。 */
const hexDraft = ref(formatHexLabel(props.modelValue))
/** 正在拖动的表面；null 表示空闲。 */
const dragging = ref<'sv' | 'hue' | null>(null)
/** 饱和度/明度方块元素。 */
const svEl = ref<HTMLButtonElement | null>(null)
/** 色相条元素。 */
const hueEl = ref<HTMLButtonElement | null>(null)

/** 当前色值，用于色点与选中描边。 */
const currentHex = computed(() => hsvToHex(hsv.value))

/** 方块背景：纯色相叠加白/黑渐变。 */
const svStyle = computed(() => svGradientCss(hsv.value))

/** 色相条背景。 */
const hueStyle = computed(() => ({ background: hueGradientCss() }))

/** 方块内 12px 圆点的位置。 */
const dotStyle = computed(() => ({
    left: `${String(hsv.value.s)}%`,
    top: `${String(100 - hsv.value.v)}%`,
    backgroundColor: hsvToHex(hsv.value),
}))

/** 色相条滑块的位置。 */
const hueThumbStyle = computed(() => ({ left: `${String((hsv.value.h / 360) * 100)}%` }))

/** 最近色：过滤非法值、去重，只保留一行。 */
const recentSwatches = computed(() => {
    const seen = new Set<string>()
    const result: string[] = []
    for (const value of props.recent) {
        const normalized = normalizeHex(value)
        if (normalized === null || seen.has(normalized)) {
            continue
        }
        seen.add(normalized)
        result.push(normalized)
        if (result.length === 8) {
            break
        }
    }
    return result
})

/** 把比例夹到 0–1。 */
function clampRatio(value: number): number {
    return Math.min(1, Math.max(0, value))
}

/** 保留两位小数，避免长小数进入样式。 */
function round2(value: number): number {
    return Math.round(value * 100) / 100
}

/**
 * 把外部色值同步进本地 HSV；纯灰或纯黑时保留已有色相。
 *
 * @param hex 外部色值
 * @returns 无
 */
function syncFromHex(hex: string): void {
    const normalized = normalizeHex(hex)
    if (normalized === null || normalized === hsvToHex(hsv.value)) {
        return
    }
    const next = hexToHsv(normalized)
    if (next.s === 0) {
        next.h = hsv.value.h
    }
    if (next.v === 0) {
        next.h = hsv.value.h
        next.s = hsv.value.s
    }
    hsv.value = next
}

/**
 * 提交新的 HSV 颜色。
 *
 * @param next 新颜色
 * @returns 无
 */
function commit(next: HsvColor): void {
    hsv.value = next
    const hex = hsvToHex(next)
    hexDraft.value = formatHexLabel(hex)
    emit('update:modelValue', hex)
}

/**
 * 选中一个色板或最近色。
 *
 * @param color 规范化的 #rrggbb
 * @returns 无
 */
function pickColor(color: string): void {
    hexDraft.value = formatHexLabel(color)
    if (color === currentHex.value) {
        return
    }
    syncFromHex(color)
    emit('update:modelValue', color)
}

/**
 * 记录输入框草稿。
 *
 * @param event 输入事件
 * @returns 无
 */
function onHexInput(event: Event): void {
    const target = event.target
    if (target instanceof HTMLInputElement) {
        hexDraft.value = target.value
    }
}

/**
 * 提交色值输入；非法时回退到当前色。
 *
 * @returns 无
 */
function commitHex(): void {
    const normalized = normalizeHex(hexDraft.value)
    if (normalized === null) {
        hexDraft.value = formatHexLabel(hsvToHex(hsv.value))
        return
    }
    hexDraft.value = formatHexLabel(normalized)
    if (normalized === currentHex.value) {
        return
    }
    syncFromHex(normalized)
    emit('update:modelValue', normalized)
}

/**
 * 把指针位置换算成颜色。
 *
 * @param surface 拖动表面
 * @param event 指针事件
 * @returns 无
 */
function applyPointer(surface: 'sv' | 'hue', event: PointerEvent): void {
    const element = surface === 'sv' ? svEl.value : hueEl.value
    if (element === null) {
        return
    }
    const box = element.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) {
        return
    }
    const x = clampRatio((event.clientX - box.left) / box.width)
    if (surface === 'hue') {
        commit({ h: round2(x * 360), s: hsv.value.s, v: hsv.value.v })
        return
    }
    const y = clampRatio((event.clientY - box.top) / box.height)
    commit({ h: hsv.value.h, s: round2(x * 100), v: round2((1 - y) * 100) })
}

/**
 * 键盘微调：方块用方向键移动，色相条用左右键，按住 Shift 步进 10。
 *
 * @param surface 当前表面
 * @param event 键盘事件
 * @returns 无
 */
function onSurfaceKeydown(surface: 'sv' | 'hue', event: KeyboardEvent): void {
    const step = event.shiftKey ? 10 : 2
    if (surface === 'hue') {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
            return
        }
        event.preventDefault()
        event.stopPropagation()
        const delta = event.key === 'ArrowLeft' ? -step : step
        commit({
            h: (((hsv.value.h + delta) % 360) + 360) % 360,
            s: hsv.value.s,
            v: hsv.value.v,
        })
        return
    }
    if (
        event.key !== 'ArrowLeft' &&
        event.key !== 'ArrowRight' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'ArrowDown'
    ) {
        return
    }
    event.preventDefault()
    event.stopPropagation()
    let s = hsv.value.s
    let v = hsv.value.v
    if (event.key === 'ArrowLeft') {
        s = Math.max(0, s - step)
    } else if (event.key === 'ArrowRight') {
        s = Math.min(100, s + step)
    } else if (event.key === 'ArrowDown') {
        v = Math.max(0, v - step)
    } else {
        v = Math.min(100, v + step)
    }
    commit({ h: hsv.value.h, s, v })
}

/**
 * 按下时开始拖动，并把颜色跳到指针位置。
 *
 * @param surface 拖动表面
 * @param event 指针事件
 * @returns 无
 */
function onSurfacePointerDown(surface: 'sv' | 'hue', event: PointerEvent): void {
    if (event.button !== 0) {
        return
    }
    event.preventDefault()
    dragging.value = surface
    applyPointer(surface, event)
    window.addEventListener('pointermove', onWindowPointerMove)
    window.addEventListener('pointerup', onWindowPointerUp)
    window.addEventListener('pointercancel', onWindowPointerUp)
}

/**
 * 拖动期间跟随指针更新颜色。
 *
 * @param event 指针事件
 * @returns 无
 */
function onWindowPointerMove(event: PointerEvent): void {
    const surface = dragging.value
    if (surface === null) {
        return
    }
    event.preventDefault()
    applyPointer(surface, event)
}

/**
 * 结束拖动并移除 window 监听。
 *
 * @returns 无
 */
function onWindowPointerUp(): void {
    dragging.value = null
    stopPointerListeners()
}

/** 移除 window 上的拖动监听。 */
function stopPointerListeners(): void {
    window.removeEventListener('pointermove', onWindowPointerMove)
    window.removeEventListener('pointerup', onWindowPointerUp)
    window.removeEventListener('pointercancel', onWindowPointerUp)
}

// 外部改色（撤销、取色器回填）时同步本地状态与输入框。
watch(
    () => props.modelValue,
    (value) => {
        syncFromHex(value)
        hexDraft.value = formatHexLabel(value)
    },
)

onBeforeUnmount(stopPointerListeners)
</script>

<template>
    <div class="color-field" role="group" :aria-label="t('editor.color')">
        <button
            ref="svEl"
            type="button"
            class="color-field__sv"
            :style="svStyle"
            :aria-label="t('editor.customColor')"
            @pointerdown="onSurfacePointerDown('sv', $event)"
            @keydown="onSurfaceKeydown('sv', $event)"
        >
            <span class="color-field__sv-dot" :style="dotStyle" aria-hidden="true" />
        </button>

        <button
            ref="hueEl"
            type="button"
            class="color-field__hue"
            :style="hueStyle"
            :aria-label="t('editor.color')"
            @pointerdown="onSurfacePointerDown('hue', $event)"
            @keydown="onSurfaceKeydown('hue', $event)"
        >
            <span class="color-field__hue-thumb" :style="hueThumbStyle" aria-hidden="true" />
        </button>

        <div class="color-field__row">
            <span
                class="color-field__current"
                :style="{ backgroundColor: currentHex }"
                aria-hidden="true"
            />
            <input
                class="color-field__hex"
                type="text"
                maxlength="7"
                spellcheck="false"
                autocomplete="off"
                :value="hexDraft"
                :aria-label="t('editor.hex')"
                @input="onHexInput"
                @keydown.enter.prevent="commitHex"
                @blur="commitHex"
            />
            <button
                type="button"
                class="color-field__action"
                :title="t('editor.eyedropper')"
                :aria-label="t('editor.eyedropper')"
                @click="emit('pick', 'screen')"
            >
                <svg
                    class="color-field__icon"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                    focusable="false"
                >
                    <path d="M12.6 1.6a1.7 1.7 0 0 1 2.4 2.4l-1.3 1.3-2.4-2.4 1.3-1.3Z" />
                    <path d="m10.3 3.9-6.6 6.6-.9 2.7 2.7-.9 6.6-6.6" />
                </svg>
            </button>
            <button
                type="button"
                class="color-field__action"
                :title="t('editor.pickFromImage')"
                :aria-label="t('editor.pickFromImage')"
                @click="emit('pick', 'image')"
            >
                <svg
                    class="color-field__icon"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                    focusable="false"
                >
                    <rect x="1.6" y="2.6" width="12.8" height="10.8" rx="2" />
                    <circle cx="5.4" cy="6.1" r="1.1" />
                    <path d="m2.6 12.2 3.8-3.8 2.7 2.7 2.3-2.3 2.2 2.2" />
                </svg>
            </button>
        </div>

        <div class="color-field__group">
            <span class="color-field__heading">{{ t('editor.palette') }}</span>
            <div class="color-field__presets">
                <button
                    v-for="color in colorPresets"
                    :key="color"
                    type="button"
                    class="color-field__swatch"
                    :class="{ 'color-field__swatch--on': color === currentHex }"
                    :style="{ backgroundColor: color }"
                    :title="formatHexLabel(color)"
                    :aria-label="formatHexLabel(color)"
                    :aria-pressed="color === currentHex"
                    @click="pickColor(color)"
                />
            </div>
        </div>

        <div v-if="recentSwatches.length > 0" class="color-field__group">
            <span class="color-field__heading">{{ t('editor.recentColors') }}</span>
            <div class="color-field__recents">
                <button
                    v-for="color in recentSwatches"
                    :key="color"
                    type="button"
                    class="color-field__recent"
                    :class="{ 'color-field__recent--on': color === currentHex }"
                    :style="{ backgroundColor: color }"
                    :title="formatHexLabel(color)"
                    :aria-label="formatHexLabel(color)"
                    :aria-pressed="color === currentHex"
                    @click="pickColor(color)"
                />
            </div>
        </div>
    </div>
</template>

<style scoped>
/*
 * 深色查看器材质：外层玻璃底、内层控件用 fill 系列，
 * 除了色相/明度渐变与色板色块，其余颜色一律来自 media Token。
 */
.color-field {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
    width: 248px;
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-glass-outer);
    color: var(--px-color-media-ink-1);
    font-family: var(--px-font-family);
    font-size: var(--px-font-size-12);
    line-height: 1.4;
}

.color-field__sv,
.color-field__hue {
    position: relative;
    display: block;
    width: 100%;
    margin: 0;
    padding: 0;
    border: 0;
    cursor: crosshair;
    touch-action: none;
}

.color-field__sv {
    height: 120px;
    border-radius: var(--px-radius-8);
}

.color-field__hue {
    height: 12px;
    border-radius: var(--px-radius-full);
    cursor: ew-resize;
}

.color-field__sv-dot {
    position: absolute;
    width: 12px;
    height: 12px;
    border: 2px solid color-mix(in srgb, var(--px-color-media-ink-1) 92%, transparent);
    border-radius: 50%;
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--px-color-media-stage-deep) 45%, transparent);
    transform: translate(-50%, -50%);
    pointer-events: none;
}

.color-field__hue-thumb {
    position: absolute;
    top: 50%;
    width: 12px;
    height: 12px;
    border: 2px solid color-mix(in srgb, var(--px-color-media-ink-1) 92%, transparent);
    border-radius: 50%;
    background: transparent;
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--px-color-media-stage-deep) 45%, transparent);
    transform: translate(-50%, -50%);
    pointer-events: none;
}

.color-field__sv:focus-visible,
.color-field__hue:focus-visible,
.color-field__action:focus-visible,
.color-field__swatch:focus-visible,
.color-field__recent:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.color-field__row {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.color-field__current {
    flex: 0 0 auto;
    width: 20px;
    height: 20px;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: 50%;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--px-color-media-ink-1) 18%, transparent);
}

.color-field__hex {
    flex: 1 1 auto;
    min-width: 0;
    height: 28px;
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    font-family: var(--px-font-family);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.02em;
}

.color-field__hex:focus-visible {
    outline: none;
    border-color: color-mix(in srgb, var(--px-color-media-ink-1) 26%, transparent);
    box-shadow: var(--px-focus-ring);
}

.color-field__action {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    transition: background-color var(--px-motion-fast) var(--px-ease-standard);
}

.color-field__action:hover {
    background: var(--px-color-media-fill-hover);
}

.color-field__icon {
    display: block;
    width: 14px;
    height: 14px;
}

.color-field__group {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.color-field__heading {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: var(--px-font-weight-medium);
}

.color-field__presets {
    display: grid;
    grid-template-columns: repeat(8, minmax(0, 1fr));
    gap: var(--px-space-4);
}

.color-field__swatch,
.color-field__recent {
    display: block;
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 50%;
    cursor: pointer;
    transition: transform var(--px-motion-fast) var(--px-ease-standard);
}

.color-field__swatch {
    aspect-ratio: 1;
    box-shadow: inset 0 0 0 1px
        color-mix(in srgb, var(--px-color-media-stage-deep) 32%, transparent);
}

.color-field__swatch:hover,
.color-field__recent:hover {
    transform: scale(1.1);
}

.color-field__swatch--on {
    box-shadow:
        0 0 0 2px var(--px-color-media-glass-outer),
        0 0 0 3px var(--px-color-media-ink-1);
}

.color-field__recents {
    display: flex;
    flex-wrap: nowrap;
    gap: var(--px-space-8);
}

.color-field__recent {
    flex: 0 0 auto;
    width: 18px;
    height: 18px;
    box-shadow: inset 0 0 0 1px
        color-mix(in srgb, var(--px-color-media-stage-deep) 32%, transparent);
}

.color-field__recent--on {
    box-shadow:
        0 0 0 2px var(--px-color-media-glass-outer),
        0 0 0 3px var(--px-color-media-ink-1);
}
</style>
