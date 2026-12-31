<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useElementSize } from '@vueuse/core'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import { vPxScrollbar } from '../../design-system/scrollbar'
import type { AppNavItem } from '../types'

/** PxIcon 接受的图标名类型。 */
type PxIconName = InstanceType<typeof PxIcon>['$props']['name']

/**
 * 把宿主贡献的字符串图标名收敛为 PxIcon 的联合类型。
 *
 * @param value 图标名
 * @returns 图标名
 */
function asIcon(value: string): PxIconName {
    return value as PxIconName
}

/**
 * 解析导航项文案：函数形式在渲染时求值，跟随宿主语言切换。
 *
 * @param item 导航项
 * @returns 显示文案
 */
function labelOf(item: AppNavItem): string {
    return typeof item.label === 'function' ? item.label() : item.label
}

const props = withDefaults(
    defineProps<{
        /** 全部导航项，组件内部按 section 拆分主区与底栏。 */
        items: readonly AppNavItem[]
        /** 当前激活的视图 key。 */
        active: string
        /** 是否使用窄屏悬浮底栏形态。 */
        compact: boolean
        /** 导航区域的无障碍名称，由宿主提供本地化文案。 */
        label: string
        /** 是否隐藏底栏；宿主用它接管相册详情等全屏场景。 */
        concealed?: boolean
    }>(),
    { concealed: false },
)

const emit = defineEmits<{
    select: [key: string]
}>()

/** 主区导航项。 */
const primaryItems = computed(() =>
    props.items.filter((item) => item.hidden !== true && (item.section ?? 'primary') !== 'footer'),
)
/** 固定在底部的导航项。 */
const footerItems = computed(() =>
    props.items.filter((item) => item.hidden !== true && item.section === 'footer'),
)

const navRef = ref<HTMLElement | null>(null)
/** 侧栏指示条在 nav 局部坐标中的几何。 */
const bar = ref({ x: 0, y: 0, width: 0, height: 0, visible: false })
/** 移动端选中块：跟随选中项移动的胶囊。 */
const lens = ref({ x: 0, y: 0, width: 0, height: 0, visible: false })

/** 是否处于按住状态：按住时选中块整体放大，略微溢出底栏。 */
const pressed = ref(false)

/** 按住拖动状态：pointerId、起点、起始几何与当前位移。 */
const drag = ref<{
    pointerId: number
    startX: number
    originX: number
    originWidth: number
    dx: number
} | null>(null)

// 侧栏尺寸变化时重新量指示条；useElementSize 会在卸载时自动解绑观察者。
const { width: navWidth, height: navHeight } = useElementSize(navRef)

/**
 * 侧栏指示条的样式。
 *
 * @returns 内联样式
 */
const indicatorStyle = computed(() => ({
    width: `${String(bar.value.width)}px`,
    height: `${String(bar.value.height)}px`,
    opacity: bar.value.visible ? '1' : '0',
    transform: `translate3d(${String(bar.value.x)}px, ${String(bar.value.y)}px, 0)`,
}))

/**
 * 液态玻璃选中块的样式。
 *
 * 宽度与位置都来自真实几何，滑动由 CSS 的弹性缓动完成，
 * 因此切换页面时是一颗「液滴」流过去，而不是淡入淡出。
 *
 * @returns 内联样式
 */
const lensStyle = computed(() => {
    const state = drag.value
    if (state !== null) {
        // 拖动中：左边缘跟手，宽度轻微拉伸，松手后再吸附到目标项。
        const nav = navRef.value
        const limit = nav ? nav.clientWidth - state.originWidth : state.originX
        const left = Math.min(Math.max(state.originX + state.dx, 0), Math.max(0, limit))
        const stretch = Math.min(Math.abs(state.dx) * 0.12, 10)
        // 按住时整体从中心放大，四边都超出底栏；横向再按位移轻微拉伸。
        const grow = pressed.value ? 1.22 : 1
        return {
            left: `${String(left)}px`,
            top: `${String(lens.value.y)}px`,
            width: `${String(state.originWidth)}px`,
            height: `${String(lens.value.height)}px`,
            opacity: '1',
            transform: `scaleX(${String(1 + stretch / Math.max(1, state.originWidth))}) scale(${String(grow)})`,
            transformOrigin: 'center center',
            transition: 'none',
        }
    }
    return {
        left: `${String(lens.value.x)}px`,
        top: `${String(lens.value.y)}px`,
        width: `${String(lens.value.width)}px`,
        height: `${String(lens.value.height)}px`,
        opacity: lens.value.visible ? '1' : '0',
        transform: pressed.value ? 'scale(1.22)' : 'scale(1)',
    }
})

/**
 * 测量当前选中项，让指示条滑动到它上面。
 *
 * @returns 无
 */
function syncIndicator(): void {
    const nav = navRef.value
    const active = nav?.querySelector<HTMLElement>('.app-nav__item--active')
    if (!nav || !active) {
        bar.value = { ...bar.value, visible: false }
        return
    }
    const navBox = nav.getBoundingClientRect()
    const itemBox = active.getBoundingClientRect()
    if (props.compact) {
        // 选中块用 padding-box 坐标：绝对定位子元素以 padding 边为原点，
        // 这里必须扣掉底栏的 1px 边框，否则胶囊会整体右下偏移一像素。
        const style = window.getComputedStyle(nav)
        const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0
        const borderTop = Number.parseFloat(style.borderTopWidth) || 0
        bar.value = { ...bar.value, visible: false }
        lens.value = {
            x: itemBox.left - navBox.left - borderLeft,
            y: itemBox.top - navBox.top - borderTop,
            width: itemBox.width,
            height: itemBox.height,
            visible: true,
        }
        return
    }
    lens.value = { ...lens.value, visible: false }
    const height = itemBox.height * 0.44
    bar.value = {
        x: itemBox.left - navBox.left - 2,
        y: itemBox.top - navBox.top + (itemBox.height - height) / 2,
        width: 3,
        height,
        visible: true,
    }
}

watch(
    () => [props.active, props.compact],
    () => {
        void nextTick(syncIndicator)
    },
)

onMounted(() => {
    void nextTick(syncIndicator)
})

watch([navWidth, navHeight], () => {
    void nextTick(syncIndicator)
})

/**
 * 取指针事件命中的导航项。
 *
 * @param event 指针事件
 * @returns 命中的导航项，未命中时为 null
 */
function navItemFromEvent(event: PointerEvent): HTMLElement | null {
    const target = event.target
    return target instanceof Element
        ? (target.closest<HTMLElement>('.app-nav__item') ?? null)
        : null
}

/**
 * 按住底栏项：接管指针，选中块进入跟手状态。
 *
 * @param event 指针事件
 * @returns 无
 */
function onPointerDown(event: PointerEvent): void {
    const nav = navRef.value
    if (!props.compact || nav === null || event.button !== 0 || !lens.value.visible) {
        return
    }
    if (navItemFromEvent(event) === null) {
        return
    }
    try {
        // 合成事件或指针已释放时会抛 NotFoundError，捕获后仍按普通拖拽处理。
        nav.setPointerCapture?.(event.pointerId)
    } catch {
        // 没有活动指针时忽略，不阻塞选中块跟手
    }
    pressed.value = true
    drag.value = {
        pointerId: event.pointerId,
        startX: event.clientX,
        originX: lens.value.x,
        originWidth: lens.value.width,
        dx: 0,
    }
}

/**
 * 拖动中：选中块跟随手指/指针水平移动，并按位移轻微拉伸。
 *
 * @param event 指针事件
 * @returns 无
 */
function onPointerMove(event: PointerEvent): void {
    const state = drag.value
    if (state === null || state.pointerId !== event.pointerId) {
        return
    }
    drag.value = { ...state, dx: event.clientX - state.startX }
}

/**
 * 松开：拖动超过阈值时按落点直接切换视图，否则交回原生点击。
 *
 * @param event 指针事件
 * @returns 无
 */
function onPointerUp(event: PointerEvent): void {
    const state = drag.value
    if (state === null || state.pointerId !== event.pointerId) {
        return
    }
    drag.value = null
    pressed.value = false
    // 指针被底栏捕获后 click 不会再落到按钮上，这里统一按落点处理：
    // 轻点直接切到命中项，拖动则切到松手位置的那一项。
    const dropped = document.elementFromPoint(event.clientX, event.clientY)
    const item = dropped instanceof Element ? dropped.closest<HTMLElement>('.app-nav__item') : null
    const key = item?.getAttribute('data-view')
    if (key !== null && key !== undefined) {
        emit('select', key)
        return
    }
    void nextTick(syncIndicator)
}
</script>

<template>
    <nav
        ref="navRef"
        v-px-scrollbar="!props.compact"
        class="app-nav"
        :class="{
            'app-nav--compact': props.compact,
            'app-nav--concealed': props.concealed,
        }"
        :aria-label="props.label"
        @scroll.passive="syncIndicator"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
    >
        <span
            class="app-nav__indicator"
            :class="{ 'app-nav__indicator--compact': props.compact }"
            :style="indicatorStyle"
            aria-hidden="true"
        />
        <!-- 移动端液态玻璃选中块：整块胶囊随选中项滑动。 -->
        <span v-if="props.compact" class="app-nav__lens" :style="lensStyle" aria-hidden="true" />
        <PxButton
            v-for="item in primaryItems"
            :key="item.key"
            class="app-nav__item"
            :class="{ 'app-nav__item--active': item.key === props.active }"
            type="text"
            :data-view="item.key"
            :aria-current="item.key === props.active ? 'page' : undefined"
            @click="emit('select', item.key)"
        >
            <component
                :is="item.iconComponent"
                v-if="item.iconComponent"
                :size="18"
                color="currentColor"
            />
            <PxIcon v-else-if="item.icon" :name="asIcon(item.icon)" :size="20" />
            <span class="app-nav__label">{{ labelOf(item) }}</span>
        </PxButton>

        <PxButton
            v-for="item in footerItems"
            :key="item.key"
            class="app-nav__item app-nav__item--footer"
            :class="{ 'app-nav__item--active': item.key === props.active }"
            type="text"
            :data-view="item.key"
            :aria-current="item.key === props.active ? 'page' : undefined"
            @click="emit('select', item.key)"
        >
            <component
                :is="item.iconComponent"
                v-if="item.iconComponent"
                :size="18"
                color="currentColor"
            />
            <PxIcon v-else-if="item.icon" :name="asIcon(item.icon)" :size="20" />
            <span class="app-nav__label">{{ labelOf(item) }}</span>
        </PxButton>
    </nav>
</template>

<style scoped>
.app-nav {
    position: relative;
    display: flex;
    flex: 0 0 88px;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: var(--px-space-8);
    overflow-y: auto;
    background: transparent;
}

.app-nav__item {
    position: relative;
    display: flex;
    height: var(--px-control-h-lg);
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-4);
    border: 0;
    border-radius: var(--px-radius-12);
    background: transparent;
    color: var(--px-color-text-2);
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard),
        transform var(--px-motion-fast) var(--px-ease-emphasized);
}

.app-nav__item--footer {
    margin-block-start: auto;
}

.app-nav__item:hover {
    /* AntdvNext hover rules are more specific; keep the native nav look. */
    border: 0;
    background: color-mix(in srgb, var(--px-color-text-1) 6%, transparent);
    color: var(--px-color-text-1);
}

.app-nav__item--active {
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    color: var(--px-color-brand);
    font-weight: var(--px-font-weight-medium);
}

.app-nav__item--active:hover {
    border: 0;
    background: color-mix(in srgb, var(--px-color-brand) 16%, transparent);
    color: var(--px-color-brand);
}

.app-nav__indicator {
    position: absolute;
    top: 0;
    left: 0;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
    pointer-events: none;
    transition:
        transform var(--px-motion-slow) var(--px-ease-emphasized),
        width var(--px-motion-slow) var(--px-ease-emphasized),
        height var(--px-motion-slow) var(--px-ease-emphasized),
        opacity var(--px-motion-fast) var(--px-ease-standard);
    will-change: transform;
}

.app-nav__item:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.app-nav__label {
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
}

/* 移动端底部悬浮栏：液态玻璃圆角胶囊，避免贴边与整条不透明底。 */
.app-nav--compact {
    position: fixed;
    z-index: var(--px-z-sticky);
    bottom: calc(var(--px-space-12) + env(safe-area-inset-bottom, 0px));
    left: 50%;
    /* 悬浮在内容之上：宽度略收，居中，不再贴满两侧。 */
    width: min(440px, calc(100vw - 48px));
    transform: translateX(-50%);
    flex: 0 0 auto;
    flex-direction: row;
    justify-content: space-between;
    gap: var(--px-space-2);
    padding: var(--px-space-4);
    border: 1px solid color-mix(in srgb, var(--px-color-text-1) 10%, transparent);
    /* 底栏取最大圆角：整条是胶囊，选中块也随它一起圆。 */
    border-radius: var(--px-radius-full);
    /* 沿用沉浸光感的薄材质 Token，与标题栏/浮层同一档玻璃。 */
    /* 比薄材质再透一档：内容从底栏下面滚过时能看见，而不是被一块白板盖住。 */
    background: color-mix(in srgb, var(--px-material-thin-bg) 72%, transparent);
    box-shadow: var(--px-shadow-3);
    backdrop-filter: blur(var(--px-material-base-blur)) saturate(var(--px-material-saturate));
    -webkit-backdrop-filter: blur(var(--px-material-base-blur))
        saturate(var(--px-material-saturate));
}

.app-nav--compact .app-nav__item {
    flex: 1;
    height: 44px;
    gap: 2px;
    border-radius: var(--px-radius-full);
}

/*
 * 移动端底栏沿用既有薄材质（--px-material-thin-bg + base 模糊），
 * 不做额外的厚玻璃层；只把选中态做成一块会滑动的高亮胶囊。
 * 底栏本身禁止滚动：滚动条会在胶囊里露出一条竖条，视觉上像破图。
 */
.app-nav--compact {
    /* 选中块放大时要溢出底栏，所以不能 overflow: hidden；滚动条单独关掉。 */
    overflow: visible;
    scrollbar-width: none;
    /* 按住拖动选中块时不要触发页面滚动或长按选择。 */
    touch-action: none;
    user-select: none;
}

/* 兜底：底栏内出现的任何自定义/原生滚动条一律不显示。 */
.app-nav--compact::-webkit-scrollbar,
.app-nav--compact .px-scrollbar-bar {
    display: none;
    width: 0;
    height: 0;
}

/* 宿主隐藏底栏：向下滑出屏幕，由 concealed 控制全屏浏览等场景。 */
.app-nav--compact.app-nav--concealed {
    opacity: 0;
    pointer-events: none;
    transform: translate(-50%, calc(100% + var(--px-space-32)));
    transition:
        transform var(--px-motion-base) var(--px-ease-emphasized),
        opacity var(--px-motion-fast) var(--px-ease-standard);
}

.app-nav--compact::-webkit-scrollbar {
    display: none;
}

.app-nav__lens {
    position: absolute;
    z-index: 0;
    /* 选中块是独立的一层磨砂：亮灰底 + 自己的模糊，不依赖底栏材质。 */
    border: 1px solid var(--px-material-hairline);
    border-radius: var(--px-radius-full);
    background: var(--px-material-lens-bg);
    box-shadow:
        inset 0 1px 0 var(--px-material-specular-soft),
        0 2px 10px color-mix(in srgb, var(--px-color-bg-3) 16%, transparent);
    backdrop-filter: blur(var(--px-material-lens-blur)) saturate(165%);
    -webkit-backdrop-filter: blur(var(--px-material-lens-blur)) saturate(165%);
    pointer-events: none;
    transition:
        left 380ms cubic-bezier(0.32, 0.72, 0, 1),
        width 380ms cubic-bezier(0.32, 0.72, 0, 1),
        height 320ms cubic-bezier(0.32, 0.72, 0, 1),
        transform 220ms var(--px-ease-emphasized),
        opacity 200ms var(--px-ease-standard);
    will-change: left, width;
}

.app-nav--compact .app-nav__item {
    position: relative;
    z-index: 1;
    transition:
        color var(--px-motion-fast) var(--px-ease-standard),
        transform 180ms var(--px-ease-emphasized);
}

.app-nav--compact .app-nav__item:active {
    transform: scale(0.94);
}

/* 选中项不再自己铺底色：交给液滴，文字与图标只换色。 */
.app-nav--compact .app-nav__item--active,
.app-nav--compact .app-nav__item--active:hover {
    background: transparent;
    color: var(--px-color-brand);
}

.app-nav--compact .app-nav__label {
    font-size: var(--px-font-size-11);
    line-height: 16px;
}

/* 触控设备把点按目标再放大一档，并去掉 300ms 点击高亮。 */
@media (pointer: coarse) {
    .app-nav--compact .app-nav__item {
        height: 56px;
    }

    .app-nav__item,
    .app-nav__label {
        -webkit-tap-highlight-color: transparent;
    }
}

.app-nav--compact .app-nav__item--footer {
    margin-block-start: 0;
}

.app-nav--compact .app-nav__label {
    font-size: var(--px-font-size-11);
    line-height: 16px;
}

@media (min-width: 840px) {
    .app-nav {
        flex-basis: 96px;
        padding: var(--px-space-12) var(--px-space-8);
    }
}

@media (prefers-reduced-motion: reduce) {
    .app-nav__indicator {
        transition: opacity var(--px-motion-fast) linear;
    }

    /* 减少动效时液滴直接落位，不做流动与压缩。 */
    .app-nav__lens,
    .app-nav--compact .app-nav__item {
        transition: none;
    }

    .app-nav--compact .app-nav__item:active {
        transform: none;
    }
}

/* 性能模式：液态玻璃退化为实色 + 细描边，保留选中块的位置反馈。 */
html[data-visuals='performance'] .app-nav--compact {
    background: var(--px-color-bg-1);
    border-color: var(--px-color-border-subtle);
    box-shadow: var(--px-shadow-2);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
}

html[data-visuals='performance'] .app-nav--compact::before {
    display: none;
}

html[data-visuals='performance'] .app-nav__lens {
    border-color: transparent;
    background: color-mix(in srgb, var(--px-color-brand) 14%, transparent);
    box-shadow: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
}

html[data-visuals='performance'] .app-nav__lens::after {
    display: none;
}
</style>
