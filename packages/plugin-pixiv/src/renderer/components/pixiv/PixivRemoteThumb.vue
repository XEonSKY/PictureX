<script setup lang="ts">
import { computed, ref } from 'vue'
import { PxIcon } from '@xeonsky/app-ui'
import PixivThumbRing from './PixivThumbRing.vue'
import { usePixivThumb } from './use-pixiv-thumb'
import { usePixivOfflineMode } from '../../lib/pixiv-offline'

/**
 * 作品封面：本地优先，其次走上游代理，最后落到精致占位。
 *
 * 本地地址（pxasset 签名地址）直接可用；上游地址必须先经 `POST /pixiv/image`
 * 换成签名地址，否则会被 pximg 的 Referer 校验拒绝。取图过程用环形进度表示：
 * 未命中缓存时转圈，完成淡出，失败给重试入口。图片进入视口才开始解析，
 * 长列表因此不会一次性打满代理请求。
 */
const props = withDefaults(
    defineProps<{
        /** 本地封面地址，本机有资产时优先 */
        localUrl?: string | null
        /** 上游缩略图原始地址，需要代理 */
        remoteUrl?: string | null
        /** 占位文案，缺省为「未下载」 */
        label?: string
        /** 是否立即解析，跳过大图/查看器等首屏场景的懒加载 */
        eager?: boolean
        /** 缓存分区：列表缩略图用 thumb，作者头像用 avatar，封面用 cover */
        usage?: 'thumb' | 'avatar' | 'cover' | 'original'
        /** 是否显示取图转圈；查看器大图自带状态块时关掉 */
        showRing?: boolean
        /** 是否模糊封面（限制级作品）；模糊半径与缩放由外层变量下发 */
        blur?: boolean
        /** 失败重试的无障碍文案 */
        retryLabel?: string
        /** 没有封面时展示的默认图（本地官方占位图） */
        placeholderSrc?: string | null
    }>(),
    {
        localUrl: null,
        remoteUrl: null,
        label: '',
        eager: false,
        usage: 'thumb',
        showRing: true,
        blur: false,
        retryLabel: '',
        placeholderSrc: null,
    },
)

/** 根节点，用于观察是否进入视口。 */
const rootRef = ref<HTMLElement | null>(null)

/** 本地模式：远程封面一律不加载。 */
const offline = usePixivOfflineMode()

/** 是否有任何可用封面源；没有时直接显示占位，而不是一直骨架。 */
const hasSource = computed<boolean>(
    () => Boolean(props.localUrl) || (!offline.value && Boolean(props.remoteUrl)),
)

/** 取图状态：地址、阶段、进度与重试。 */
const thumb = usePixivThumb({
    localUrl: () => props.localUrl,
    remoteUrl: () => (offline.value ? null : props.remoteUrl),
    usage: () => props.usage,
    eager: () => props.eager,
    root: () => rootRef.value,
})

/** 可展示地址。 */
const src = thumb.src
/** 当前阶段。 */
const phase = thumb.phase
/** 取图状态：转圈中、完成、失败。 */
const status = thumb.status
/** 取图进度，供环形进度显示。 */
const progress = thumb.progress
/** 图片是否已解码完成。 */
const loaded = thumb.loaded

/** 转圈是否应该出现：取图过程中与失败时出现，有图之后不再显示。 */
const ringVisible = computed<boolean>(
    () => props.showRing && thumb.ringVisible.value && src.value === null,
)

/** 是否显示占位：没有封面源，或取图失败且没有再试入口。 */
const showPlaceholder = computed<boolean>(
    () => !hasSource.value || (phase.value === 'failed' && !ringVisible.value),
)
</script>

<template>
    <span ref="rootRef" class="remote-thumb" :class="{ 'remote-thumb--blurred': props.blur }">
        <!-- 失败且不转圈时退到「图标 + 文案」占位块，一眼能看出「这张还没下载」。 -->
        <span v-if="showPlaceholder" class="remote-thumb__fallback">
            <img
                v-if="props.placeholderSrc"
                class="remote-thumb__default"
                :src="props.placeholderSrc"
                alt=""
                draggable="false"
            />
            <slot v-else name="fallback">
                <PxIcon name="picture" :size="20" />
                <span v-if="props.label" class="remote-thumb__label">{{ props.label }}</span>
            </slot>
        </span>
        <span
            v-else-if="src === null && !ringVisible"
            class="remote-thumb__skeleton"
            aria-hidden="true"
        ></span>
        <img
            v-if="src"
            class="remote-thumb__image"
            :class="{ 'remote-thumb__image--loaded': loaded }"
            :src="src"
            alt=""
            :loading="props.eager ? 'eager' : 'lazy'"
            decoding="async"
            draggable="false"
            @load="thumb.onLoad"
            @error="thumb.onError"
        />
        <!-- 取图中走环形进度，失败换成重试入口：与查看器里的取图提示同一套视觉。 -->
        <PixivThumbRing
            v-if="ringVisible"
            :status="status"
            :progress="progress"
            :size="36"
            :retry-label="props.retryLabel"
            @retry="thumb.retry"
        />
    </span>
</template>

<style scoped>
.remote-thumb {
    position: absolute;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--px-color-bg-3);
    inset: 0;
}

/* 图片淡入：转圈淡出的同时图浮现，读起来是一次平滑交接。 */
.remote-thumb__image {
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity var(--px-motion-slow) var(--px-ease-standard);
}

.remote-thumb__image--loaded {
    opacity: 1;
}

/* 限制级封面：模糊量与外层给的缩放变量都由父级下发，图片节点仍归组件自己管。 */
.remote-thumb--blurred .remote-thumb__image {
    filter: blur(var(--remote-thumb-blur, var(--px-media-blur-thick)));
    transform: scale(var(--remote-thumb-scale, 1.04));
}

.remote-thumb__fallback {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-4);
    color: var(--px-color-text-4);
}

.remote-thumb__label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

/* 默认图：与封面同样裁切，视觉上仍是一块完整的标签代表图。 */
.remote-thumb__default {
    width: 100%;
    height: 100%;
    object-fit: cover;
}

/* 未进视口时只留极轻的呼吸底，不整块闪烁，避免长列表滚动时晃眼。 */
.remote-thumb__skeleton {
    width: 100%;
    height: 100%;
    background: var(--px-color-bg-2);
    animation: remote-thumb-pulse var(--px-motion-slow) var(--px-ease-standard) infinite alternate;
}

@keyframes remote-thumb-pulse {
    from {
        opacity: 0.6;
    }

    to {
        opacity: 1;
    }
}

/* 列表布局里缩略图只有 56px，文案收起避免挤压。 */
.remote-thumb__fallback .remote-thumb__label {
    overflow: hidden;
    max-width: 100%;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 环形进度自己负责铺满与居中，容器尺寸变化时不会推动封面。 */

@media (prefers-reduced-motion: reduce) {
    .remote-thumb__skeleton {
        animation: none;
    }

    .remote-thumb__image {
        transition: none;
        opacity: 1;
    }
}
</style>
