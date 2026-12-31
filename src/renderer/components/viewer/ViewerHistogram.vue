<script setup lang="ts">
import { computed } from 'vue'
import type { Histogram } from '../../util/viewer/histogram'

/**
 * 直方图展示。
 *
 * 只负责把已经算好的计数画成四条通道的柱状图：数据来自 canvas 采样（见 histogram.ts），
 * 组件不读像素、不拿图片地址，因此可以在任何面板里复用。
 */
const props = withDefaults(
    defineProps<{
        /** 直方图数据 */
        histogram: Histogram
        /** 无障碍文案 */
        label: string
        /** 图高（像素） */
        height?: number
        /** 深色媒体面板语气：使用 media 组描边与底色 */
        media?: boolean
    }>(),
    { height: 96, media: false },
)

/** 通道定义：亮度先画，RGB 叠在上层。 */
const channels = computed(() => [
    { key: 'luma', color: 'var(--px-color-text-3)', values: props.histogram.luma },
    { key: 'red', color: 'var(--px-color-danger)', values: props.histogram.red },
    { key: 'green', color: 'var(--px-color-success)', values: props.histogram.green },
    { key: 'blue', color: 'var(--px-color-brand)', values: props.histogram.blue },
])

/**
 * 把一条通道转成 SVG 折线点串。
 *
 * @param values 计数
 * @returns points 属性值
 */
function toPoints(values: readonly number[]): string {
    if (values.length === 0) {
        return ''
    }
    const peak = Math.max(1, props.histogram.peak)
    return values
        .map((count, index) => {
            const x = (index / Math.max(1, values.length - 1)) * 100
            const y = 100 - (count / peak) * 100
            return `${x.toFixed(2)},${y.toFixed(2)}`
        })
        .join(' ')
}
</script>

<template>
    <div
        class="histogram"
        :class="{ 'histogram--media': props.media }"
        :style="{ height: `${String(props.height)}px` }"
        role="img"
        :aria-label="props.label"
    >
        <svg
            class="histogram__plot"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
        >
            <polyline
                v-for="channel in channels"
                :key="channel.key"
                class="histogram__line"
                :style="{ stroke: channel.color }"
                :points="toPoints(channel.values)"
            />
        </svg>
    </div>
</template>

<style scoped>
.histogram {
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

/* 详情抽屉是深色玻璃：图表底色与描边切到 media 组，避免亮底卡片突兀。 */
.histogram--media {
    border-color: var(--px-color-media-line);
    background: var(--px-color-media-veil-flat);
}

.histogram__plot {
    display: block;
    width: 100%;
    height: 100%;
}

/* 折线只做描边：填充会在多通道叠加时糊成一片。 */
.histogram__line {
    fill: none;
    stroke-width: 1.2;
    vector-effect: non-scaling-stroke;
    opacity: 0.85;
}
</style>
