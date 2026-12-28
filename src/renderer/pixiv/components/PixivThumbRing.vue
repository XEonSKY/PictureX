<script setup lang="ts">
import { computed } from 'vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import type { PixivThumbStatus } from './use-pixiv-thumb'

/**
 * 单张 Pixiv 在线图的环形进度。
 *
 * 进度来自引擎 `pixiv.image` 事件的真实阶段，不做假动画：
 * 有可信进度时画确定态弧线，没有时画旋臂；完成停在 100% 后由外层淡出；
 * 失败转危险色并在中心给重试图标。尺寸随容器收缩，列表行里也能看清。
 */
const props = withDefaults(
    defineProps<{
        /** 视觉状态：取图中、完成、失败 */
        status?: PixivThumbStatus
        /** 0..1 的真实进度；null 表示不确定态 */
        progress?: number | null
        /** 环直径上限（像素），容器更小时按容器收缩 */
        size?: number
        /** 是否淡出（完成后的收尾） */
        fading?: boolean
        /** 失败重试的无障碍文案 */
        retryLabel?: string
    }>(),
    { status: 'loading', progress: null, size: 40, fading: false, retryLabel: '' },
)

defineEmits<{
    /** 点击重试 */
    retry: []
}>()

/** 环半径（SVG 坐标系）。 */
const radius = 18
/** 描边宽度（SVG 坐标系）。 */
const strokeWidth = 3
/** 圆周长度：把进度换算成虚线偏移。 */
const circumference = 2 * Math.PI * radius

/** 是否确定态：已完成或失败都画完整静态环，只有取图中可按进度画弧线。 */
const determinate = computed<boolean>(
    () =>
        props.status === 'success' ||
        props.status === 'error' ||
        (props.progress !== null && props.progress !== undefined),
)

/** 是否走不确定态旋臂：失败是终态，不能继续旋转让用户误以为仍在加载。 */
const indeterminate = computed<boolean>(() => props.status === 'loading' && !determinate.value)

/** 实际进度，钳在 0..1；失败画完整静止环以承载根错误提示。 */
const ratio = computed<number>(() => {
    if (props.status === 'success' || props.status === 'error') {
        return 1
    }
    const value = props.progress ?? 0
    return Math.min(1, Math.max(0, value))
})

/** 弧线的虚线偏移：整圈减去已完成部分。 */
const dashOffset = computed<number>(() => circumference * (1 - ratio.value))

/** 无障碍进度值：确定态给百分比；失败不冒充进度，交给根错误文案表达。 */
const ariaValue = computed<number | null>(() =>
    props.status === 'error' || !determinate.value ? null : Math.round(ratio.value * 100),
)
</script>

<template>
    <span
        class="thumb-ring"
        :class="[
            `thumb-ring--${props.status}`,
            { 'thumb-ring--fading': props.fading, 'thumb-ring--indeterminate': indeterminate },
        ]"
        :style="{ '--ring-size': `${String(props.size)}px` }"
        role="progressbar"
        :aria-valuemin="0"
        :aria-valuemax="100"
        :aria-valuenow="ariaValue ?? undefined"
        :aria-busy="props.status === 'loading'"
    >
        <svg class="thumb-ring__svg" viewBox="0 0 44 44" aria-hidden="true">
            <circle
                class="thumb-ring__track"
                cx="22"
                cy="22"
                :r="radius"
                fill="none"
                :stroke-width="strokeWidth"
            />
            <circle
                class="thumb-ring__arc"
                cx="22"
                cy="22"
                :r="radius"
                fill="none"
                :stroke-width="strokeWidth"
                stroke-linecap="round"
                :stroke-dasharray="circumference"
                :stroke-dashoffset="dashOffset"
            />
        </svg>
        <button
            v-if="props.status === 'error'"
            type="button"
            class="thumb-ring__retry"
            :aria-label="props.retryLabel"
            :title="props.retryLabel"
            @click.stop="$emit('retry')"
        >
            <PxIcon name="refresh" :size="14" />
        </button>
    </span>
</template>

<style scoped>
/* 环铺满父容器，由 flex 居中，尺寸只由 SVG 决定。
 * 旧写法用 inset + auto 外边距居中，父容器尺寸不确定时环会被挤到边框上乱跳；
 * 铺满 + 居中不依赖百分比尺寸，父容器怎么变环都待在正中。 */
.thumb-ring {
    position: absolute;
    z-index: 2;
    display: grid;
    place-items: center;
    opacity: 1;
    pointer-events: none;
    transition: opacity var(--px-motion-slow) var(--px-ease-standard);
    inset: 0;
}

/* 完成后的淡出由外层控制 fading 标记，避免一上来就消失。 */
.thumb-ring--fading {
    opacity: 0;
}

/* 环与重试按钮叠在同一个网格格里，尺寸都夹在 --ring-size 与容器之间：
 * 父容器再窄也只是缩小，不会有百分比宽高互相推挤导致的漂移。 */
.thumb-ring__svg,
.thumb-ring__retry {
    max-height: 100%;
    grid-area: 1 / 1;
    width: min(var(--ring-size), 100%);
    aspect-ratio: 1;
}

.thumb-ring__svg {
    height: auto;
    transform: rotate(-90deg);
}

.thumb-ring__track {
    stroke: var(--px-color-bg-3);
    opacity: 0.6;
}

/* 进行中与完成都用同一支弧线，完成只换成功色并停顿后淡出。 */
.thumb-ring__arc {
    /* 不确定态会旋转这段弧线；以自身包围盒中心为原点，避免绕 SVG 左上角甩出去。 */
    transform-box: fill-box;
    transform-origin: center;
    stroke: var(--px-color-brand);
    transition: stroke-dashoffset var(--px-motion-base) var(--px-ease-standard);
}

.thumb-ring--success .thumb-ring__arc {
    stroke: var(--px-color-success);
}

.thumb-ring--error .thumb-ring__arc {
    stroke: var(--px-color-danger);
}

/* 不确定态：只露一小段弧线并匀速旋转，不冒充百分比。
 * 旋转整枚 SVG（可走合成层）而不是 SVG 内部路径，避免长列表几十张封面同时
 * 取图时每帧重绘内部矢量导致等待期间卡顿。 */
.thumb-ring--indeterminate .thumb-ring__svg {
    animation: thumb-ring-spin 0.9s linear infinite;
    will-change: transform;
}

.thumb-ring--indeterminate .thumb-ring__arc {
    stroke: var(--px-color-brand);
    stroke-dasharray: 34 100;
}

.thumb-ring__retry {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--px-material-solid-bg);
    color: var(--px-color-danger-fg);
    cursor: pointer;
    pointer-events: auto;
}

.thumb-ring__retry:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

@keyframes thumb-ring-spin {
    from {
        transform: rotate(-90deg);
    }

    to {
        transform: rotate(270deg);
    }
}

/* 减少动效：不旋转、不淡出，进度只按弧线长度变化。 */
@media (prefers-reduced-motion: reduce) {
    .thumb-ring {
        transition: none;
    }

    .thumb-ring__arc {
        transition: none;
    }

    .thumb-ring--indeterminate .thumb-ring__arc {
        stroke-dasharray: 24 100;
    }

    .thumb-ring--indeterminate .thumb-ring__svg {
        animation: none;
    }
}
</style>
