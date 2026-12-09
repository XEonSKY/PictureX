<script setup lang="ts">
/**
 * Windows 系统标题栏三键的矢量字形。
 *
 * 形状与 Segoe Fluent Icons 的 ChromeMinimize / ChromeMaximize /
 * ChromeRestore / ChromeClose（E921 / E922 / E923 / E8BB）一致，
 * 用 10×10 viewBox 直接绘制，避免依赖系统字体是否安装。
 */
withDefaults(
    defineProps<{
        /** 字形：最小化、最大化、还原、关闭 */
        kind: 'minimize' | 'maximize' | 'restore' | 'close'
        /** 显示尺寸，单位像素 */
        size?: number
    }>(),
    { size: 10 },
)
</script>

<template>
    <svg
        class="window-glyph"
        :width="size"
        :height="size"
        viewBox="0 0 10 10"
        fill="none"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="square"
        aria-hidden="true"
        focusable="false"
    >
        <path v-if="kind === 'minimize'" d="M0.5 5.5H9.5" />
        <rect v-else-if="kind === 'maximize'" x="0.5" y="0.5" width="9" height="9" />
        <g v-else-if="kind === 'restore'">
            <path d="M2.5 2.5V0.5H9.5V7.5H7.5" />
            <rect x="0.5" y="2.5" width="7" height="7" />
        </g>
        <path v-else d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" />
    </svg>
</template>

<style scoped>
.window-glyph {
    display: block;
    flex: 0 0 auto;
    overflow: visible;
    shape-rendering: geometricPrecision;
}
</style>
