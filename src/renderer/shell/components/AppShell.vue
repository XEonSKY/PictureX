<script setup lang="ts">
import type { Component } from 'vue'
import AppNav from './AppNav.vue'
import type { AppNavItem } from '../types'

const props = withDefaults(
    defineProps<{
        /** 当前视图 key，同时作为页面缓存与过渡的 key。 */
        view: string
        /** 当前视图组件。 */
        viewComponent: Component
        /** 传给当前视图组件的 props。 */
        viewProps?: Record<string, unknown>
        /** 绑定到当前视图组件的事件监听器。 */
        viewListeners?: Record<string, (...args: unknown[]) => void>
        /** 全部导航项，由导航组件自行拆分主区与底栏。 */
        navItems: readonly AppNavItem[]
        /** 是否使用窄屏布局。 */
        compact?: boolean
        /** 导航区域的无障碍名称。 */
        navLabel?: string
        /** 是否隐藏底栏。 */
        navConcealed?: boolean
        /** 视图过渡方向。 */
        slideDirection?: 'forward' | 'back'
        /** KeepAlive 最多缓存的页面数。 */
        keepAliveMax?: number
        /** 是否启用高级材质（玻璃底色与圆角卡片）。 */
        glow?: boolean
    }>(),
    {
        viewProps: () => ({}),
        viewListeners: () => ({}),
        compact: false,
        navLabel: '',
        navConcealed: false,
        slideDirection: 'forward',
        keepAliveMax: 8,
        glow: false,
    },
)

const emit = defineEmits<{
    select: [key: string]
}>()
</script>

<template>
    <section class="app-shell" :class="{ 'app-shell--glow': props.glow }">
        <slot name="titlebar" :view="props.view" />

        <div
            class="app-shell__body"
            :class="{
                'app-shell__body--compact': props.compact,
                'app-shell__body--concealed': props.compact && props.navConcealed,
            }"
        >
            <slot name="nav" :items="props.navItems" :active="props.view" :compact="props.compact">
                <AppNav
                    :items="props.navItems"
                    :active="props.view"
                    :compact="props.compact"
                    :label="props.navLabel"
                    :concealed="props.navConcealed"
                    @select="emit('select', $event)"
                />
            </slot>

            <main class="app-shell__main">
                <Transition :name="`app-view-${props.slideDirection}`" mode="out-in">
                    <KeepAlive :max="props.keepAliveMax">
                        <component
                            :is="props.viewComponent"
                            :key="props.view"
                            class="app-shell__page"
                            :data-view="props.view"
                            v-bind="props.viewProps"
                            v-on="props.viewListeners"
                        />
                    </KeepAlive>
                </Transition>
            </main>
        </div>

        <slot name="overlay" />
        <slot name="floating" />
    </section>
</template>

<style scoped>
.app-shell {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
    isolation: isolate;
}

/*
 * 高级视觉：整个窗口铺一层玻璃底色，窗口材质（Windows 亚克力 / macOS vibrancy）从它后面透出来。
 * 标题栏与导航都在这一层之上，两者交界不会再露出 1px 的未着色缝隙。
 */
.app-shell--glow {
    background: var(--px-material-thin-bg);
}

/*
 * 内容区是一张半透明圆角卡片：四周留出 8px 玻璃缝，圆角因此是「卡片自己的角」，
 * 而不是被裁掉一块的边——既有圆角，也不会出现缺角或描边白线。
 */
.app-shell--glow .app-shell__body:not(.app-shell__body--compact) .app-shell__main {
    margin: 0;
    /* 只圆左上角，其余三角保持直角，和标题栏/导航贴边。 */
    border-radius: var(--px-radius-24) 0 0 0;
    /* 内容区只做浅染色：卡片、对话框都是半透明的，这里再压到 60% 以上材质就看不见了。 */
    background: color-mix(in srgb, var(--px-color-bg-1) 62%, transparent);
    box-shadow: none;
}

/*
 * 窄屏（移动形态）：标题栏、内容与底栏共用同一层背景。
 *
 * 内容区在桌面是一张圆角卡片；窄屏没有侧栏分隔，再画一张卡片就会在
 * 标题栏下方出现一条色差缝。这里让内容完全透明，背景材质与颜色只由外壳决定。
 */
.app-shell__body--compact .app-shell__main {
    border-radius: 0;
    background: transparent;
    box-shadow: none;
}

/*
 * 标题栏与导航不再各自铺一层材质：它们与外壳共用同一层玻璃底色，
 * 自身透明即可。两层同色玻璃叠在一起会在交界处显出色差，读起来就是一条白色接缝；
 * 背景模糊由系统窗口材质（亚克力 / vibrancy）在窗口层面完成，这里不再重复 blur。
 */
/* 侧边栏与标题栏共用外壳玻璃；移动端悬浮底栏除外，它自己是一块独立玻璃。 */
.app-shell--glow .app-nav:not(.app-nav--compact) {
    border-color: var(--px-material-hairline);
    background: transparent;
}

.app-shell__body {
    display: flex;
    flex: 1;
    min-height: 0;
    background: transparent;
}

.app-shell__body--compact {
    flex-direction: column-reverse;
}

/* 底部栏改为悬浮胶囊后，内容区留出安全区。 */
/*
 * 窄屏底栏浮在内容之上，但内容必须能滚到它上方：
 * 底部留出「底栏高度 52 + 上下间距」，最后一行不会被胶囊挡住。
 */
.app-shell__body--compact .app-shell__main {
    padding-block-end: calc(52px + var(--px-space-24));
}

/* 底栏已隐藏时不再为它留安全区，把内容空间完整让出来。 */
.app-shell__body--compact.app-shell__body--concealed .app-shell__main {
    padding-block-end: var(--px-space-8);
}

.app-shell__main {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    overflow: hidden;
    background: var(--px-color-bg-1);
}

.app-shell__page {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

.app-view-forward-enter-active,
.app-view-forward-leave-active,
.app-view-back-enter-active,
.app-view-back-leave-active {
    transition:
        opacity var(--px-motion-base) var(--px-ease-standard),
        transform var(--px-motion-slow) var(--px-ease-emphasized);
}

.app-view-forward-leave-active,
.app-view-back-leave-active {
    transition-duration: var(--px-motion-fast), var(--px-motion-fast);
}

.app-view-forward-enter-from {
    opacity: 0;
    transform: translate3d(18px, 0, 0);
}

.app-view-forward-leave-to {
    opacity: 0;
    transform: translate3d(-14px, 0, 0);
}

.app-view-back-enter-from {
    opacity: 0;
    transform: translate3d(-18px, 0, 0);
}

.app-view-back-leave-to {
    opacity: 0;
    transform: translate3d(14px, 0, 0);
}

@media (prefers-reduced-motion: reduce) {
    .app-view-forward-enter-active,
    .app-view-forward-leave-active,
    .app-view-back-enter-active,
    .app-view-back-leave-active {
        transition: opacity var(--px-motion-fast) linear;
    }

    .app-view-forward-enter-from,
    .app-view-forward-leave-to,
    .app-view-back-enter-from,
    .app-view-back-leave-to {
        transform: none;
    }
}

.app-shell__body:not(.app-shell__body--compact) .app-shell__main {
    overflow: hidden;
    border-start-start-radius: var(--px-radius-24);
    box-shadow: inset 0 0 0 1px var(--px-color-border-subtle);
}

.app-shell__body:not(.app-shell__body--compact) .app-nav {
    border-inline-end: 0;
}
</style>
