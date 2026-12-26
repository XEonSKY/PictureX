<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { PxIcon } from '../../design-system'
import { useStableImage } from '../../util/image-cache'

/**
 * 缩略图：底 + 图 + 等待三层，尺寸完全交给宿主瓦片。
 *
 * 双缓冲与已解码缓存都在 lib/image-cache：换档时旧图不闪、重建瓦片不重复淡入。
 * 新图首次出现时播放一次进入动画；换档则先让新图在预加载层淡入，再顶替旧图。
 */
const props = withDefaults(
    defineProps<{
        /** 缩略图地址；为空表示引擎尚未生成 */
        src: string | null
        /** 是否播放骨架呼吸与进入动画；密集列表关闭以省合成 */
        animate?: boolean
        /** 是否按 contain 显示（列表缩略图） */
        contain?: boolean
        /** 资产所属相册 ID；提供后才支持加载失败时重签重试 */
        albumId?: number | null
        /** 资产序号；与 albumId 配合使用 */
        seq?: number | null
    }>(),
    { animate: true, contain: false, albumId: null, seq: null },
)

const emit = defineEmits<{
    /** 主图加载失败：携带资产定位，宿主可重取摘要拿到新签名地址 */
    resign: [albumId: number, seq: number, src: string]
}>()

/** 换档交叉淡入时长，与 CSS 中的过渡一致。 */
const FADE_MS = 180

const image = useStableImage(() => props.src)

const currentSrc = image.current
const pendingSrc = image.pending
const pending = image.waiting
const failed = image.failed
const reveal = image.revealed

/** 正在淡入的预加载地址；淡入完成后由它顶替当前图。 */
const fadingSrc = ref<string | null>(null)
/** 交叉淡入计时器。 */
let fadeTimer: number | null = null

/**
 * 清理交叉淡入计时器。
 *
 * @returns 无
 */
function clearFadeTimer(): void {
    if (fadeTimer !== null) {
        window.clearTimeout(fadeTimer)
        fadeTimer = null
    }
}

/**
 * 图片解码完成：当前图直接上屏，换档图先淡入再顶替。
 *
 * @param src 完成解码的地址
 * @returns 无
 */
function handleLoad(src: string | null): void {
    if (src === null) {
        return
    }
    if (src === pendingSrc.value && currentSrc.value !== null) {
        if (fadingSrc.value === src) {
            return
        }
        fadingSrc.value = src
        clearFadeTimer()
        fadeTimer = window.setTimeout(() => {
            fadeTimer = null
            // 淡入期间地址可能又被换掉：只接受仍是当前预加载目标的结束回调。
            if (image.pending.value === src) {
                image.onLoad(src)
                // 交叉淡入已经完成，顶替时不再重复播放一次进入动画。
                image.acknowledgeReveal()
            }
            fadingSrc.value = null
        }, FADE_MS)
        return
    }
    image.onLoad(src)
}

/** 当前地址是否已尝试过重签重试；每个 src 只重试一次。 */
let resignedSrc: string | null = null

/**
 * 图片加载失败：交叉淡入中的失败直接放弃，保留旧图。
 *
 * 主图失败且提供资产定位时，向宿主发一次重签请求（换新签名地址重试）；
 * 同一地址只重试一次，避免持续失败时打爆引擎。
 *
 * @param src 失败的地址
 * @returns 无
 */
function handleError(src: string | null): void {
    if (src === fadingSrc.value) {
        clearFadeTimer()
        fadingSrc.value = null
    }
    if (
        src !== null &&
        src === currentSrc.value &&
        props.albumId &&
        props.seq !== null &&
        props.seq !== undefined &&
        resignedSrc !== src
    ) {
        resignedSrc = src
        emit('resign', props.albumId, props.seq, src)
    }
    image.onError(src)
}

onBeforeUnmount(clearFadeTimer)
</script>

<template>
    <span class="thumb" :class="{ 'thumb--animate': animate, 'thumb--failed': failed }">
        <span v-if="pending" class="thumb__skeleton" aria-hidden="true" />
        <img
            v-if="currentSrc !== null && !failed"
            class="thumb__img"
            :class="{
                'thumb__img--contain': contain,
                'thumb__img--reveal': animate && reveal,
            }"
            :src="currentSrc"
            alt=""
            decoding="async"
            loading="lazy"
            draggable="false"
            @load="handleLoad(currentSrc)"
            @error="handleError(currentSrc)"
            @animationend="image.acknowledgeReveal()"
        />
        <img
            v-if="pendingSrc !== null"
            class="thumb__preload"
            :class="{ 'thumb__preload--fading': fadingSrc === pendingSrc }"
            :src="pendingSrc"
            alt=""
            decoding="async"
            loading="eager"
            draggable="false"
            aria-hidden="true"
            @load="handleLoad(pendingSrc)"
            @error="handleError(pendingSrc)"
        />
        <span v-if="failed" class="thumb__broken" aria-hidden="true">
            <PxIcon name="picture" :size="20" />
        </span>
    </span>
</template>

<style scoped>
/* 缩略图只负责「底 + 图 + 等待」三层，尺寸完全交给宿主瓦片。 */
.thumb {
    position: absolute;
    display: block;
    overflow: hidden;
    inset: 0;
    background: var(--px-color-bg-3);
}

.thumb__skeleton {
    position: absolute;
    display: block;
    inset: 0;
    background: linear-gradient(
        100deg,
        var(--px-color-bg-3) 20%,
        var(--px-color-bg-2) 42%,
        var(--px-color-bg-3) 64%
    );
    background-size: 220% 100%;
}

/* 等待态用微光扫过，不用空图片图标——空图标会被误读成图片损坏。 */
.thumb--animate .thumb__skeleton {
    animation: px-thumb-shimmer 1.6s var(--px-ease-standard) infinite;
}

.thumb__img,
.thumb__preload {
    position: absolute;
    display: block;
    width: 100%;
    height: 100%;
    inset: 0;
    object-fit: cover;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.thumb__img--contain {
    object-fit: contain;
}

/* 首次解码时淡入并轻微收拢；已解码的瓦片重建时不会重复播放。 */
.thumb__img--reveal {
    animation: px-thumb-in var(--px-motion-slow) var(--px-ease-emphasized) both;
    will-change: opacity, transform;
}

/* 预加载层只负责解码，不可见也不参与命中测试。 */
.thumb__preload {
    z-index: 1;
    opacity: 0;
    pointer-events: none;
}

/* 换档：新图在预加载层淡入，完成后由 handleLoad 顶替当前图。 */
.thumb__preload--fading {
    opacity: 1;
}

.thumb__broken {
    position: absolute;
    display: flex;
    align-items: center;
    justify-content: center;
    inset: 0;
    color: var(--px-color-text-4);
}

@keyframes px-thumb-shimmer {
    0% {
        background-position: 120% 0;
    }

    100% {
        background-position: -120% 0;
    }
}

@keyframes px-thumb-in {
    from {
        opacity: 0;
        transform: scale(1.015);
    }

    to {
        opacity: 1;
        transform: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .thumb--animate .thumb__skeleton {
        animation: none;
    }

    .thumb__img--reveal {
        animation: none;
        will-change: auto;
    }
}
</style>
