<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { useHotzonePan } from '../../util/viewer/hotzone-pan'

/**
 * WSAD 热区叠加层。
 *
 * 只负责在图片上压一层半透明矩形随平移更新，并把窗口级键盘事件里属于
 * W/A/S/D 的按键交给宿主：方向以「屏内指针」记，-1/0/1 三态，向上为 -1。
 * 松开后按住的计时与连发节奏也在这里维护，宿主只处理「移动一步」。
 */
const props = withDefaults(
    defineProps<{
        /** 是否显示并接收按键；关闭或没有可移动内容时为 false。 */
        active?: boolean
        /** X 平移量（屏幕像素），与图片自身的变换保持一致。 */
        x?: number
        /** Y 平移量（屏幕像素）。 */
        y?: number
        /** 叠加层宽度（像素），实际值由宿主按当前可移动范围给出。 */
        width?: number
        /** 叠加层高度（像素）。 */
        height?: number
    }>(),
    { active: false, x: 0, y: 0, width: 0, height: 0 },
)

const emit = defineEmits<{
    /** 请求沿某方向移动一步：dx/dy 为 -1/0/1。 */
    'nudge-offset': [payload: { dx: number; dy: number }]
    /** 热区被实际驱动（按下或连发）：宿主据此让叠加层短暂可见。 */
    activity: []
}>()

/** 按住连发与方向判定统一走共享实现。 */
const pan = useHotzonePan({
    active: () => props.active,
    onStep: (direction) => {
        emit('nudge-offset', direction)
    },
    onActivity: () => {
        emit('activity')
    },
})

/**
 * 处理热区按键；消费后调用方负责阻止默认行为。
 *
 * @param event 键盘事件
 * @returns 按键属于热区且已被处理时为 true
 */
function handleKey(event: KeyboardEvent): boolean {
    return pan.handleKey(event)
}

/**
 * 处理按键松开：全部松开后停止连发。
 *
 * @param event 键盘事件
 * @returns 无
 */
function handleKeyUp(event: KeyboardEvent): void {
    pan.handleKeyUp(event)
}

/** 窗口失焦时收不到 keyup，统一在这里清空按住状态，避免连发不止。 */
function handleBlur(): void {
    pan.stop()
}

onMounted(() => {
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleBlur)
})

onBeforeUnmount(() => {
    pan.stop()
    window.removeEventListener('keyup', handleKeyUp)
    window.removeEventListener('blur', handleBlur)
})

defineExpose({ handleKey })
</script>

<template>
    <div
        v-if="active"
        class="hotzone"
        :style="{ transform: `translate3d(${String(x)}px, ${String(y)}px, 0)` }"
        aria-hidden="true"
    >
        <div
            class="hotzone__box"
            :style="{ width: `${String(width)}px`, height: `${String(height)}px` }"
        />
    </div>
</template>

<style scoped>
/* 叠加层贴着图片原点铺开，位移直接复用图片的平移量，两者始终对齐。 */
.hotzone {
    position: absolute;
    top: 0;
    left: 0;
    pointer-events: none;
    will-change: transform;
}

.hotzone__box {
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-panel-soft);
}
</style>
