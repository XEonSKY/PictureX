<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

/**
 * 动图播放器：GIF / APNG / WebP 的播放、暂停与倍速。
 *
 * 浏览器对 <img> 里的动图只有「一直播」一种状态，无法暂停或减速。
 * 这里用 Chromium 自带的 WebCodecs ImageDecoder 把帧解出来，再按自己的节奏画到
 * <canvas> 上；不支持帧解码、帧数过多或解码失败时退回 <img>，由浏览器原生播放，
 * 控制入口随之隐藏（supported 为 false）。不引入任何第三方解码依赖。
 */
const props = withDefaults(
    defineProps<{
        /** 图片地址；支持 http、blob 与自定义协议 */
        src: string
        /** 文件名，用于判断动图格式；缺省时回退到地址本身 */
        filename?: string | null
        /** 读屏标签 */
        label?: string
    }>(),
    {
        filename: null,
        label: '',
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 图片首次可显示（原生图加载完成或第一帧绘制完成） */
    load: []
    /** 原生图片加载失败 */
    error: []
}>()

/** 单次最多解码的帧数；超过这个量退回原生播放，避免占满内存。 */
const MAX_FRAMES = 200
/**
 * 全部帧的总像素上限，约 32MP（RGBA 约 128MB）；超过同样退回原生播放。
 * 原 96MP 对应约 384MB、且全帧位图常驻直到换图，内存压力过大（UI-14）。
 */
const MAX_TOTAL_PIXELS = 32_000_000
/** 单帧时长的兜底值（毫秒），解码器没给 duration 时使用。 */
const FALLBACK_FRAME_MS = 100

/** 原始 <img> 节点：未解码或退回原生播放时使用。 */
const imgEl = ref<HTMLImageElement | null>(null)
/** 逐帧播放的 <canvas> 节点。 */
const canvasEl = ref<HTMLCanvasElement | null>(null)
/** 是否已经切到画布渲染。 */
const useCanvas = ref(false)
/** 当前地址是否支持逐帧控制。 */
const supported = ref(false)
/** 是否正在播放。 */
const playing = ref(true)
/** 播放倍速。 */
const speed = ref<1 | 2>(1)
/** 是否循环。 */
const loop = ref(true)
/** 当前帧下标。 */
const frameIndex = ref(0)
/** 画布宽度，先于挂载写入，避免首帧出现默认 300×150 的闪烁。 */
const frameWidth = ref(0)
/** 画布高度。 */
const frameHeight = ref(0)

/** 解码得到的帧与时长（毫秒）。 */
let frames: { bitmap: ImageBitmap; duration: number }[] = []
/** 当前解码会话，换图或卸载时关闭。 */
let decoder: ImageDecoder | null = null
/** 播放计时器。 */
let timer: ReturnType<typeof setTimeout> | null = null
/** 本次地址是否已经发出过 load。 */
let loadEmitted = false
/** 递增的加载序号，用来丢弃过期的异步解码结果。 */
let generation = 0

/**
 * 当前可交互的节点：画布或原生图片。
 *
 * 宿主的缩放、平移与编辑落位都读这一个节点。
 */
const image = computed<HTMLElement | null>(() => (useCanvas.value ? canvasEl.value : imgEl.value))

/**
 * 从文件名或地址判断动图格式。
 *
 * @param name 文件名或地址
 * @returns 解码器 MIME；不是可解码的动图格式时为 null
 */
function animatedMime(name: string): string | null {
    const path = name.toLowerCase().split(/[?#]/)[0] ?? ''
    if (path.endsWith('.gif')) {
        return 'image/gif'
    }
    if (path.endsWith('.webp')) {
        return 'image/webp'
    }
    if (path.endsWith('.apng')) {
        return 'image/png'
    }
    return null
}

/**
 * 清空播放计时器。
 *
 * @returns 无
 */
function clearTimer(): void {
    if (timer !== null) {
        clearTimeout(timer)
        timer = null
    }
}

/**
 * 释放解码器与全部帧，回到未解码状态。
 *
 * @returns 无
 */
function disposeFrames(): void {
    clearTimer()
    for (const frame of frames) {
        frame.bitmap.close()
    }
    frames = []
    decoder?.close()
    decoder = null
    useCanvas.value = false
    supported.value = false
    frameIndex.value = 0
    frameWidth.value = 0
    frameHeight.value = 0
}

/**
 * 把当前帧画到画布上。
 *
 * @returns 无
 */
function drawFrame(): void {
    const canvas = canvasEl.value
    const frame = frames[frameIndex.value]
    if (!canvas || !frame) {
        return
    }
    const context = canvas.getContext('2d')
    if (!context) {
        return
    }
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(frame.bitmap, 0, 0)
}

/**
 * 发出一次 load；画布切换后不重复通知宿主。
 *
 * @returns 无
 */
function emitLoad(): void {
    if (loadEmitted) {
        return
    }
    loadEmitted = true
    emit('load')
}

/**
 * 原生 <img> 加载完成。
 *
 * @returns 无
 */
function onImgLoad(): void {
    emitLoad()
}

/**
 * 原生 <img> 加载失败。
 *
 * @returns 无
 */
function onImgError(): void {
    emit('error')
}

/**
 * 解码全部帧并切到画布。
 *
 * @param token 发起时的加载序号
 * @param mime 解码器 MIME
 * @returns 无
 */
async function decodeFrames(token: number, mime: string): Promise<void> {
    try {
        const response = await fetch(props.src)
        if (!response.ok) {
            throw new Error(String(response.status))
        }
        const data = await response.arrayBuffer()
        if (token !== generation) {
            return
        }
        const instance = new ImageDecoder({ data, type: mime })
        decoder = instance
        await instance.tracks.ready
        const track = instance.tracks.selectedTrack
        const count = track?.frameCount ?? 0
        if (!track || count <= 1 || count > MAX_FRAMES) {
            throw new Error('unsupported frame count')
        }
        const decoded: { bitmap: ImageBitmap; duration: number }[] = []
        let totalPixels = 0
        try {
            for (let index = 0; index < count; index += 1) {
                if (token !== generation) {
                    for (const item of decoded) {
                        item.bitmap.close()
                    }
                    return
                }
                const { image: frame } = await instance.decode({
                    frameIndex: index,
                    completeFramesOnly: true,
                })
                try {
                    const bitmap = await createImageBitmap(frame)
                    totalPixels += frame.displayWidth * frame.displayHeight
                    decoded.push({
                        bitmap,
                        duration:
                            typeof frame.duration === 'number' && frame.duration > 0
                                ? frame.duration / 1000
                                : FALLBACK_FRAME_MS,
                    })
                } finally {
                    frame.close()
                }
                if (totalPixels > MAX_TOTAL_PIXELS) {
                    throw new Error('too many pixels')
                }
            }
        } catch (error) {
            for (const item of decoded) {
                item.bitmap.close()
            }
            throw error
        }
        if (token !== generation) {
            for (const item of decoded) {
                item.bitmap.close()
            }
            return
        }
        frames = decoded
        supported.value = true
        frameWidth.value = frames[0]?.bitmap.width ?? 0
        frameHeight.value = frames[0]?.bitmap.height ?? 0
        useCanvas.value = true
        await nextTick()
        const canvas = canvasEl.value
        if (!canvas || token !== generation) {
            return
        }
        frameIndex.value = 0
        drawFrame()
        emitLoad()
        if (playing.value) {
            scheduleNext()
        }
    } catch {
        // 解码失败或环境不支持：保持原生 <img>，控制入口由 supported=false 隐藏。
        if (token === generation) {
            disposeFrames()
        }
    }
}

/**
 * 排下一帧；到末尾时按循环开关回到开头或停在最后一帧。
 *
 * @returns 无
 */
function scheduleNext(): void {
    clearTimer()
    if (!playing.value || !useCanvas.value || frames.length === 0) {
        return
    }
    const current = frames[frameIndex.value]
    const duration = Math.max(16, (current?.duration ?? FALLBACK_FRAME_MS) / speed.value)
    timer = setTimeout(() => {
        timer = null
        if (!playing.value) {
            return
        }
        const next = frameIndex.value + 1
        if (next >= frames.length) {
            if (!loop.value) {
                playing.value = false
                return
            }
            frameIndex.value = 0
        } else {
            frameIndex.value = next
        }
        drawFrame()
        scheduleNext()
    }, duration)
}

/**
 * 开始播放；停在末帧且未开启循环时从第一帧重来。
 *
 * @returns 无
 */
function play(): void {
    if (!supported.value) {
        return
    }
    if (!loop.value && frameIndex.value >= frames.length - 1) {
        frameIndex.value = 0
        drawFrame()
    }
    playing.value = true
    scheduleNext()
}

/**
 * 暂停在当前帧。
 *
 * @returns 无
 */
function pause(): void {
    playing.value = false
    clearTimer()
}

/**
 * 切换播放与暂停。
 *
 * @returns 无
 */
function togglePlayback(): void {
    if (!supported.value) {
        return
    }
    if (playing.value) {
        pause()
    } else {
        play()
    }
}

/**
 * 在 1x 与 2x 之间切换，并让正在播放的节奏立即生效。
 *
 * @returns 无
 */
function cycleSpeed(): void {
    speed.value = speed.value === 1 ? 2 : 1
    if (playing.value) {
        scheduleNext()
    }
}

/**
 * 切换循环开关。
 *
 * @returns 无
 */
function toggleLoop(): void {
    loop.value = !loop.value
}

/**
 * 重置状态并重新解码。
 *
 * @returns 无
 */
function reload(): void {
    generation += 1
    disposeFrames()
    loadEmitted = false
    playing.value = true
    speed.value = 1
    loop.value = true
    const mime = animatedMime(props.filename ?? props.src)
    if (mime === null || typeof ImageDecoder === 'undefined') {
        return
    }
    void decodeFrames(generation, mime)
}

watch(
    () => [props.src, props.filename] as const,
    () => {
        reload()
    },
    { immediate: true },
)

onBeforeUnmount(() => {
    generation += 1
    disposeFrames()
})

defineExpose({
    /** 当前可交互节点（画布或原生图片） */
    image,
    /** 是否支持逐帧控制；false 时控制入口应隐藏 */
    supported,
    /** 是否正在播放 */
    playing,
    /** 当前倍速 */
    speed,
    /** 是否循环 */
    loop,
    /** 切换播放 / 暂停 */
    togglePlayback,
    /** 切换倍速 */
    cycleSpeed,
    /** 切换循环 */
    toggleLoop,
})
</script>

<template>
    <canvas
        v-if="useCanvas"
        ref="canvasEl"
        class="px-animated-image"
        role="img"
        :width="frameWidth"
        :height="frameHeight"
        :aria-label="props.label"
    />
    <img
        v-else
        ref="imgEl"
        class="px-animated-image"
        :src="props.src"
        alt=""
        draggable="false"
        decoding="async"
        @load="onImgLoad"
        @error="onImgError"
    />
</template>

<style scoped>
.px-animated-image {
    display: block;
}
</style>
