<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'

/**
 * 列表加载细进度条（相册、图库与 Pixiv 共用）。
 *
 * 上游列表只有「请求发出」与「数据到达」两个时刻，拿不到真实百分比，
 * 因此用不确定态动画表达「正在拉取」：成功后先补满、再淡出；失败则退回后淡出。
 * 组件常驻挂在滚动区顶部（吸附），不参与列表布局，也不推动卡片。
 */
const props = withDefaults(
    defineProps<{
        /** 是否有请求在途（首屏或翻页） */
        active: boolean
        /** 上一次请求是否失败；失败时不做补满动画 */
        failed?: boolean
        /** 无障碍文案 */
        label?: string
    }>(),
    { failed: false, label: '' },
)

/** 淡出之后的视觉进度；0 表示整条隐藏。 */
const visual = ref(0)
/** 是否已完成，用于切换成实心渐变。 */
const settled = ref(false)
/** 补满动画的收尾计时器。 */
let finishTimer: number | undefined
/** 淡出计时器。 */
let hideTimer: number | undefined

/**
 * 清掉两个计时器，避免连续请求时旧计时器把新进度条藏掉。
 *
 * @returns 无
 */
function clearTimers(): void {
    if (finishTimer !== undefined) {
        window.clearTimeout(finishTimer)
        finishTimer = undefined
    }
    if (hideTimer !== undefined) {
        window.clearTimeout(hideTimer)
        hideTimer = undefined
    }
}

watch(
    () => props.active,
    (active) => {
        clearTimers()
        if (active) {
            settled.value = false
            visual.value = 1
            return
        }
        if (visual.value === 0) {
            return
        }
        // 数据到达：失败直接收尾，成功先补满一小段再淡出，读起来像「完成」。
        settled.value = !props.failed
        finishTimer = window.setTimeout(
            () => {
                finishTimer = undefined
                visual.value = 0
                hideTimer = window.setTimeout(() => {
                    hideTimer = undefined
                    settled.value = false
                }, 220)
            },
            props.failed ? 0 : 180,
        )
    },
    { immediate: true },
)

onBeforeUnmount(() => {
    clearTimers()
})
</script>

<template>
    <div class="px-load-bar" :class="{ 'px-load-bar--on': visual > 0 }" aria-hidden="true">
        <div
            v-if="props.active"
            class="px-load-bar__track"
            role="progressbar"
            :aria-label="props.label"
        >
            <span class="px-load-bar__indeterminate"></span>
        </div>
        <div v-else class="px-load-bar__track">
            <span
                class="px-load-bar__settle"
                :class="{ 'px-load-bar__settle--done': settled }"
            ></span>
        </div>
    </div>
</template>

<style scoped>
/* 吸附在滚动区顶部：高度固定 2px，显隐只动透明度，不参与列表几何。 */
.px-load-bar {
    position: sticky;
    z-index: 3;
    top: 0;
    height: 2px;
    overflow: hidden;
    flex: 0 0 2px;
    border-radius: var(--px-radius-4);
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.px-load-bar--on {
    opacity: 1;
}

.px-load-bar__track {
    position: relative;
    height: 100%;
    overflow: hidden;
    background: var(--px-color-bg-3);
}

/* 不确定态：一段短光条从左侧扫到右侧，循环往复。 */
.px-load-bar__indeterminate {
    position: absolute;
    width: 38%;
    height: 100%;
    background: linear-gradient(
        90deg,
        transparent,
        var(--px-color-brand) 55%,
        var(--px-color-brand)
    );
    border-radius: var(--px-radius-4);
    animation: px-load-sweep 1.15s var(--px-ease-standard) infinite;
}

/* 完成态：整条补满并淡出，和同步进度条同一套品牌色。 */
.px-load-bar__settle {
    display: block;
    width: 100%;
    height: 100%;
    background: var(--px-color-warning);
    transform: scaleX(1);
    transform-origin: left center;
    transition: transform var(--px-motion-base) var(--px-ease-standard);
}

.px-load-bar__settle--done {
    background: var(--px-color-brand);
}

@keyframes px-load-sweep {
    from {
        transform: translateX(-100%);
    }

    to {
        transform: translateX(280%);
    }
}

@media (prefers-reduced-motion: reduce) {
    .px-load-bar {
        transition: none;
    }

    .px-load-bar__indeterminate {
        width: 100%;
        animation: none;
        opacity: 0.6;
    }

    .px-load-bar__settle {
        transition: none;
    }
}
</style>
