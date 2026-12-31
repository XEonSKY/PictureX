<script setup lang="ts">
import { computed } from 'vue'

/**
 * 统计折线图：与播放器同宽的小型 SVG 趋势图。
 *
 * 只画面积填充与折线，不引图表库；数值随采样数组增长自动归一。
 */
const props = withDefaults(
    defineProps<{
        /** 图表标题 */
        label: string
        /** 采样值，按时间顺序 */
        values: number[]
        /** 数值单位 */
        unit?: string
        /** 数值保留的小数位 */
        digits?: number
    }>(),
    { unit: '', digits: 0 },
)

/** SVG 内部坐标系宽高。 */
const width = 100
const height = 28

/**
 * 换算成 SVG 坐标：按当前最大值归一，最新值排在右侧。
 *
 * @returns 折线点、面积多边形与当前值
 */
const geometry = computed(() => {
    const source = props.values.length > 0 ? props.values : [0]
    const max = Math.max(...source, 1)
    const step = source.length > 1 ? width / (source.length - 1) : width
    const points = source.map((value, index) => {
        const x = (index * step).toFixed(2)
        const y = (height - (value / max) * height).toFixed(2)
        return x + ',' + y
    })
    return {
        line: points.join(' '),
        area:
            '0,' +
            String(height) +
            ' ' +
            points.join(' ') +
            ' ' +
            String(width) +
            ',' +
            String(height),
        current: source[source.length - 1] ?? 0,
    }
})

/** 当前值文本。 */
const currentText = computed(
    () => geometry.value.current.toFixed(props.digits) + (props.unit ? ' ' + props.unit : ''),
)
</script>

<template>
    <div class="stat-chart">
        <div class="stat-chart__head">
            <span class="stat-chart__label">{{ props.label }}</span>
            <span class="stat-chart__value">{{ currentText }}</span>
        </div>
        <svg
            class="stat-chart__svg"
            viewBox="0 0 100 28"
            preserveAspectRatio="none"
            aria-hidden="true"
        >
            <polygon class="stat-chart__area" :points="geometry.area" />
            <polyline class="stat-chart__line" :points="geometry.line" />
        </svg>
    </div>
</template>

<style scoped>
.stat-chart {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-2);
}

.stat-chart__head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.stat-chart__label {
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.stat-chart__value {
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.stat-chart__svg {
    display: block;
    width: 100%;
    height: 28px;
    overflow: visible;
}

.stat-chart__area {
    fill: color-mix(in srgb, var(--px-color-brand) 18%, transparent);
    stroke: none;
}

.stat-chart__line {
    fill: none;
    stroke: var(--px-color-brand);
    stroke-linejoin: round;
    stroke-linecap: round;
    stroke-width: 1.4;
    vector-effect: non-scaling-stroke;
}
</style>
