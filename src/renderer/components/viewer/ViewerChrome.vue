<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import PxPopover from '../../design-system/components/PxPopover.vue'
import PxWindowGlyph from '../../design-system/components/PxWindowGlyph.vue'
import { t } from '../../util/i18n'
import type { ViewerCompareMode } from '../../util/viewer/compare'
import type { ViewerFitMode } from '../../util/viewer/surface'
import type { ViewerChromeCapability } from './viewer-capabilities'

/**
 * 查看器悬浮工具条（胶囊）。
 *
 * 相册查看器、独立查看器窗口与在线作品查看器共用这一份外观：
 * 顶部居中的大胶囊承载缩放与全部动作，底部居中的小胶囊承载元信息。
 * 两者都是绝对定位悬浮层，不占布局高度，也不吞舞台的拖动与点击。
 *
 * 工具条只渲染真正可用的入口：未实装的功能（裁剪、网格等）不再占位。
 * 仅上下文不可用的动作（如无原图时的编辑、非 Pixiv 作品）保留位置并置灰，
 * 避免切换图片时按钮跳动。
 */
const props = withDefaults(
    defineProps<{
        /** 当前缩放百分比，与底部胶囊联动 */
        zoom: number
        /** 当前取景方式，决定工具条菜单的选中项 */
        fitMode?: ViewerFitMode
        /**
         * 本次会话开启的能力集合。
         *
         * 只渲染集合里的入口；默认保留缩放与关闭，其余能力由调用方按上下文追加。
         */
        capabilities?: ViewerChromeCapability[]
        /** 当前是否存在可对比的相邻项：没有时入口置灰 */
        compareReady?: boolean
        /** 当前对比模式 */
        compareMode?: ViewerCompareMode
        /** 叠加对比时第二张的不透明度（0–100） */
        compareOpacity?: number
        /** 取色是否开启 */
        probe?: boolean
        /** 幻灯片是否在播放 */
        slideshow?: boolean
        /** 动图是否正在播放 */
        animationPlaying?: boolean
        /** 动图播放倍速 */
        animationSpeed?: number
        /** 缩放锁定是否开启 */
        zoomLocked?: boolean
        /** 底部元信息里的作品号（不带 #）；没有时不显示 */
        mediaId?: string | null
        /** 底部元信息里的尺寸文案，如 3000 × 3000；没有时不显示 */
        dimension?: string | null
        /** 底部元信息里的位置文案，如 2 / 5；没有时不显示 */
        position?: string | null
        /** 底部元信息里的补充提示，如「当前仅缩略图」 */
        hint?: string | null
        /** 底部元信息里是否显示下载进度条（高清档升级中） */
        progressActive?: boolean
        /** 下载进度 0–100；null 表示长度未知，进度条走不确定态 */
        progress?: number | null
        /** 进度条左侧说明，如「正在加载原图」 */
        progressLabel?: string | null
        /** 进度条右侧读数，如「46%」或「1.2 MB」 */
        progressDetail?: string | null
        /** 信息面板按下态 */
        infoActive?: boolean
        /** 标签面板按下态 */
        tagsActive?: boolean
        /** 独立查看器窗口：胶囊本体作为窗口拖动区 */
        windowDrag?: boolean
        /** 放进顶部栏的流式布局（独立查看器），不再绝对定位悬浮 */
        inline?: boolean
        /** 是否在右上角渲染单个关闭按钮（内嵌查看器替代系统窗口三键） */
        windowClose?: boolean
        /** 编辑模式下淡出顶部胶囊，把舞台让给编辑面板 */
        hidden?: boolean
        /** 编辑模式下隐藏底部信息胶囊，由编辑面板接替 */
        metaHidden?: boolean
        /** 供读屏的标题；空时不渲染 */
        title?: string | null
    }>(),
    {
        fitMode: 'fit',
        capabilities: () => ['zoom'],
        compareReady: true,
        compareMode: 'off',
        compareOpacity: 50,
        zoomLocked: false,
        probe: false,
        slideshow: false,
        animationPlaying: true,
        animationSpeed: 1,
        mediaId: null,
        dimension: null,
        position: null,
        hint: null,
        progressActive: false,
        progress: null,
        progressLabel: null,
        progressDetail: null,
        infoActive: false,
        tagsActive: false,
        windowDrag: false,
        inline: false,
        windowClose: false,
        hidden: false,
        metaHidden: false,
        title: null,
    },
)

/** 组件事件：全部为动作请求，缩放百分比走 zoom-change。 */
const emit = defineEmits<{
    /** 放大一档 */
    'zoom-in': []
    /** 缩小一档 */
    'zoom-out': []
    /** 适应窗口 */
    'zoom-fit': []
    /** 切换取景方式 */
    'fit-mode': [mode: ViewerFitMode]
    /** 切换对比模式 */
    'compare-mode': [mode: ViewerCompareMode]
    /** 调整叠加对比的不透明度 */
    'compare-opacity': [value: number]
    /** 切换缩放锁定 */
    'toggle-zoom-lock': []
    /** 切换幻灯片播放 */
    'toggle-slideshow': []
    /** 切换动图播放 / 暂停 */
    'toggle-animation': []
    /** 切换动图播放倍速 */
    'cycle-animation-speed': []
    /** 切换取色 */
    'toggle-probe': []
    /** 直接输入缩放百分比 */
    'zoom-change': [percent: number]
    /** 编辑 */
    edit: []
    /** 保存 / 下载 */
    save: []
    /** 信息面板 */
    info: []
    /** 标签面板 */
    tags: []
    /** 从回收站恢复 */
    restore: []
    /** 切换全屏 */
    fullscreen: []
    /** 关闭 */
    close: []
}>()

/**
 * 判断当前会话是否开启某项能力。
 *
 * @param capability 能力标识
 * @returns 是否开启
 */
function has(capability: ViewerChromeCapability): boolean {
    return props.capabilities.includes(capability)
}

/** 是否存在需要分隔线的右侧动作组：避免只有缩放能力时右侧凭空多一条竖线。 */
const hasSecondaryActions = computed<boolean>(() => has('save') || has('info') || has('tags'))

/** 环形进度条的半径与描边宽度（SVG 坐标系）。 */
const progressRingRadius = 7
const progressRingStroke = 2.2
/** 环形进度条的圆周长，用于把百分比换算成弧线长度。 */
const progressRingCircumference = 2 * Math.PI * progressRingRadius
/** 环形进度条的虚线偏移：进度越大弧线越长。 */
const progressRingOffset = computed<number>(() => {
    const clamped = Math.min(100, Math.max(0, props.progress ?? 0))
    return progressRingCircumference * (1 - clamped / 100)
})

/** 取景方式菜单的展开状态。 */
const fitMenuOpen = ref(false)

/** 工具条菜单里的取景方式：顺序与双击三态的推进顺序一致。 */
const fitModes: readonly { value: ViewerFitMode; label: string }[] = [
    { value: 'fit', label: 'viewer.fit' },
    { value: 'actual', label: 'viewer.fitActual' },
    { value: 'fill', label: 'viewer.fitFill' },
    { value: 'fit-width', label: 'viewer.fitWidth' },
]

/** 选中某个取景方式并收起菜单。 */
function chooseFitMode(mode: ViewerFitMode): void {
    fitMenuOpen.value = false
    emit('fit-mode', mode)
}

/** 缩放输入框的本地点击态：聚焦期间不跟随外部值覆盖用户输入。 */
const zoomText = ref(String(Math.round(props.zoom)))
/** 输入框是否处于编辑中。 */
const zoomEditing = ref(false)

watch(
    () => props.zoom,
    (value) => {
        if (!zoomEditing.value) {
            zoomText.value = String(Math.round(value))
        }
    },
)

/**
 * 提交输入框里的缩放百分比。
 *
 * 宿主会把百分比钳进 5%~2000%，因此提交后按「实际生效的缩放」回写文本：
 * 输入 99999 失焦后显示的是 2000，而不是用户键入的越界值。
 *
 * @returns 无
 */
function applyZoomText(): void {
    zoomEditing.value = false
    const parsed = Number.parseFloat(zoomText.value.replace('%', '').trim())
    if (!Number.isFinite(parsed)) {
        zoomText.value = String(Math.round(props.zoom))
        return
    }
    emit('zoom-change', parsed)
    // 等宿主应用后再回写，显示的一定是真正生效的缩放值。
    void nextTick(() => {
        zoomText.value = String(Math.round(props.zoom))
    })
}

/**
 * 聚焦输入框并全选，方便直接改写。
 *
 * @param event 焦点事件
 * @returns 无
 */
function onZoomFocus(event: FocusEvent): void {
    zoomEditing.value = true
    const input = event.target
    if (input instanceof HTMLInputElement) {
        input.select()
    }
}
</script>

<template>
    <!-- 顶部胶囊：缩放分段 + 已实装的全部动作；仅上下文不可用者置灰。 -->
    <div
        class="chrome"
        :class="{
            'chrome--drag': props.windowDrag,
            'chrome--hidden': props.hidden,
            'chrome--inline': props.inline,
        }"
        role="toolbar"
        :aria-label="props.title ?? t('viewer.toolbar')"
        @dblclick.stop
    >
        <template v-if="has('zoom')">
            <PxIconButton
                class="chrome__action"
                type="text"
                size="small"
                :label="t('viewer.zoomOut')"
                :disabled="props.zoom <= 5"
                @click="emit('zoom-out')"
            >
                <PxIcon name="zoom-out" :size="16" />
            </PxIconButton>
            <label class="chrome__zoom">
                <input
                    v-model="zoomText"
                    class="chrome__zoom-input"
                    inputmode="numeric"
                    :aria-label="t('viewer.zoom')"
                    @focus="onZoomFocus"
                    @blur="applyZoomText"
                    @keydown.enter.prevent="applyZoomText"
                />
                <span class="chrome__zoom-unit" aria-hidden="true">%</span>
            </label>
            <PxIconButton
                class="chrome__action"
                type="text"
                size="small"
                :label="t('viewer.zoomIn')"
                :disabled="props.zoom >= 2000"
                @click="emit('zoom-in')"
            >
                <PxIcon name="zoom-in" :size="16" />
            </PxIconButton>
            <PxPopover v-model:open="fitMenuOpen" placement="bottom" tone="media">
                <template #trigger>
                    <PxButton
                        class="chrome__text"
                        type="text"
                        size="small"
                        :aria-label="t('viewer.fit')"
                        aria-haspopup="menu"
                        :aria-expanded="fitMenuOpen"
                    >
                        {{ t('viewer.fit') }}
                    </PxButton>
                </template>
                <div class="chrome__menu" role="menu" :aria-label="t('viewer.fit')">
                    <button
                        v-for="mode in fitModes"
                        :key="mode.value"
                        class="chrome__menu-item"
                        :class="{ 'chrome__menu-item--on': props.fitMode === mode.value }"
                        type="button"
                        role="menuitemradio"
                        :aria-checked="props.fitMode === mode.value"
                        @click="chooseFitMode(mode.value)"
                    >
                        {{ t(mode.label) }}
                    </button>
                </div>
            </PxPopover>
        </template>
        <PxIconButton
            v-if="has('slideshow')"
            class="chrome__action"
            :class="{ 'chrome__action--on': props.slideshow }"
            type="text"
            size="small"
            :label="props.slideshow ? t('viewer.slideshowStop') : t('viewer.slideshow')"
            :aria-pressed="props.slideshow"
            @click="emit('toggle-slideshow')"
        >
            <PxIcon :name="props.slideshow ? 'pause' : 'play'" :size="16" />
        </PxIconButton>
        <template v-if="has('animate')">
            <PxIconButton
                class="chrome__action"
                :class="{ 'chrome__action--on': props.animationPlaying }"
                type="text"
                size="small"
                :label="
                    props.animationPlaying ? t('viewer.animationPause') : t('viewer.animationPlay')
                "
                :aria-pressed="props.animationPlaying"
                @click="emit('toggle-animation')"
            >
                <PxIcon :name="props.animationPlaying ? 'pause' : 'play'" :size="16" />
            </PxIconButton>
            <PxButton
                class="chrome__text"
                type="text"
                size="small"
                :aria-label="t('viewer.animationSpeed')"
                @click="emit('cycle-animation-speed')"
            >
                {{ props.animationSpeed }}×
            </PxButton>
        </template>
        <PxIconButton
            v-if="has('edit')"
            class="chrome__action"
            type="text"
            size="small"
            :label="t('editor.title')"
            @click="emit('edit')"
        >
            <PxIcon name="edit" :size="16" />
        </PxIconButton>
        <PxIconButton
            v-if="has('restore')"
            class="chrome__action"
            type="text"
            size="small"
            :label="t('asset.restore')"
            @click="emit('restore')"
        >
            <PxIcon name="restore" :size="16" />
        </PxIconButton>
        <PxIconButton
            v-if="has('fullscreen')"
            class="chrome__action"
            type="text"
            size="small"
            :label="t('viewer.fullscreen')"
            @click="emit('fullscreen')"
        >
            <PxIcon name="fullscreen" :size="16" />
        </PxIconButton>
        <span v-if="hasSecondaryActions" class="chrome__divider" aria-hidden="true" />
        <PxIconButton
            v-if="has('save')"
            class="chrome__action"
            type="text"
            size="small"
            :label="t('viewer.save')"
            @click="emit('save')"
        >
            <PxIcon name="save" :size="16" />
        </PxIconButton>
        <PxIconButton
            v-if="has('info')"
            class="chrome__action"
            type="text"
            size="small"
            :label="t('viewer.info')"
            :aria-pressed="props.infoActive"
            @click="emit('info')"
        >
            <PxIcon name="info" :size="16" />
        </PxIconButton>
        <PxIconButton
            v-if="has('tags')"
            class="chrome__action"
            type="text"
            size="small"
            :label="t('tags.panel')"
            :aria-pressed="props.tagsActive"
            @click="emit('tags')"
        >
            <PxIcon name="tag" :size="16" />
        </PxIconButton>
    </div>

    <!-- 右上角关闭：内嵌查看器替代系统窗口三键，只保留一个关闭入口。 -->
    <div v-if="props.windowClose" class="chrome-window" role="group">
        <button
            type="button"
            class="chrome-window__close"
            :aria-label="t('viewer.close')"
            :title="t('viewer.close')"
            @click="emit('close')"
        >
            <PxWindowGlyph kind="close" />
        </button>
    </div>

    <!-- 底部小胶囊：元信息与缩放百分比，与顶部胶囊联动；至少显示缩放值。编辑时让位给编辑面板。 -->
    <div v-if="!props.metaHidden" class="chrome-meta" role="status">
        <span v-if="props.mediaId" class="chrome-meta__item">{{ props.mediaId }}</span>
        <span v-if="props.dimension" class="chrome-meta__item">{{ props.dimension }}</span>
        <span v-if="props.position" class="chrome-meta__item">{{ props.position }}</span>
        <!-- 下载进度：与元信息同处一条胶囊，不额外浮一层遮挡画面。 -->
        <span
            v-if="props.progressActive"
            class="chrome-meta__item chrome-meta__progress"
            :aria-label="props.progressLabel ?? undefined"
        >
            <span v-if="props.progressLabel" class="chrome-meta__progress-label">
                {{ props.progressLabel }}
            </span>
            <svg
                class="chrome-meta__progress-ring"
                :class="{ 'chrome-meta__progress-ring--indeterminate': props.progress === null }"
                viewBox="0 0 20 20"
                role="progressbar"
                :aria-valuenow="props.progress ?? undefined"
                aria-valuemin="0"
                aria-valuemax="100"
            >
                <circle
                    class="chrome-meta__progress-ring-track"
                    cx="10"
                    cy="10"
                    :r="progressRingRadius"
                    fill="none"
                    :stroke-width="progressRingStroke"
                />
                <circle
                    class="chrome-meta__progress-ring-arc"
                    cx="10"
                    cy="10"
                    :r="progressRingRadius"
                    fill="none"
                    :stroke-width="progressRingStroke"
                    stroke-linecap="round"
                    :stroke-dasharray="progressRingCircumference"
                    :stroke-dashoffset="props.progress === null ? undefined : progressRingOffset"
                />
            </svg>
            <span v-if="props.progressDetail" class="chrome-meta__progress-value px-num">
                {{ props.progressDetail }}
            </span>
        </span>
        <span v-else-if="props.hint" class="chrome-meta__item chrome-meta__item--hint">
            {{ props.hint }}
        </span>
        <span class="chrome-meta__item chrome-meta__zoom">{{ Math.round(props.zoom) }}%</span>
    </div>
</template>

<style scoped>
/* 顶部胶囊：全圆角、玻璃底、1px 描边与柔和投影；绝对定位不占布局。 */
.chrome {
    position: absolute;
    z-index: 8;
    top: var(--px-space-12);
    left: 50%;
    display: flex;
    align-items: center;
    gap: var(--px-space-2);
    max-width: calc(100% - var(--px-space-24));
    padding: var(--px-space-4) var(--px-space-8);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-panel-soft);
    box-shadow: var(--px-color-media-shadow-3);
    overflow-x: auto;
    scrollbar-width: none;
    transform: translateX(-50%);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    transition:
        opacity 220ms var(--px-ease-standard),
        transform 260ms var(--px-ease-emphasized);
}

/* 编辑模式：顶部胶囊淡出并让出指针，舞台只剩图片与编辑面板。 */
.chrome--hidden {
    opacity: 0;
    pointer-events: none;
    transform: translate(-50%, -10px);
}

/*
 * 独立查看器顶部栏里的流式胶囊：不再绝对定位，由顶部栏居中。
 * 顶部栏本身承担窗口拖动，胶囊保留自己的拖动区让空白处也能拖。
 */
.chrome--inline {
    position: relative;
    z-index: var(--px-z-sticky-raised);
    top: auto;
    left: auto;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    justify-self: center;
    margin: 0;
    transform: none;
}

.chrome--inline.chrome--hidden {
    transform: translateY(-8px);
}

.chrome::-webkit-scrollbar {
    display: none;
}

/*
 * 独立查看器窗口：胶囊空白处即窗口拖动区，按钮各自 no-drag。
 *
 * 只有真正独占整个窗口的查看器才能开这个类：内嵌在主窗口里的覆盖层一旦带上
 * drag 区，按钮的点击会被当成拖动窗口，表现就是「能拖不能点」。
 */
.chrome--drag {
    -webkit-app-region: drag;
}

/*
 * 流式胶囊放在顶栏里，拖动由顶栏统一承担：胶囊本体（含空白处）保持可点击，
 * 否则整条顶栏的拖动区会把胶囊空白也吞成窗口拖动。后置且双类选择器保证
 * 无论 windowDrag 是否开启都压过上面的 drag 声明。
 */
.chrome--inline,
.chrome--inline.chrome--drag {
    -webkit-app-region: no-drag;
}

.chrome--drag :deep(.ant-btn),
.chrome--drag .chrome__zoom,
.chrome--drag .chrome__zoom-input {
    -webkit-app-region: no-drag;
}

/* 任何情况下都显式复位：外层若意外透传 drag，按钮与输入仍保持可点击。 */
.chrome :deep(.ant-btn),
.chrome .chrome__zoom,
.chrome .chrome__zoom-input {
    -webkit-app-region: no-drag;
}

/* 缩放输入框：高度对齐工具栏最小可点高度（32），左右留白收到 4px。 */
.chrome__zoom {
    display: inline-flex;
    height: var(--px-control-h-sm);
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-2);
    margin-inline-end: var(--px-space-2);
    padding: 0 var(--px-space-4);
    border-radius: var(--px-radius-full);
    /*
     * 不再在胶囊里再铺一层实心底：双层圆角叠在一起会显得「套娃」且百分比被压扁。
     * 改用与胶囊同色的轻描边，视觉上是一个整体。
     */
    border: 1px solid var(--px-color-media-line-strong);
    background: transparent;
    transition: border-color var(--px-motion-fast) var(--px-ease-standard);
}

.chrome__zoom:focus-within {
    border-color: var(--px-color-brand);
}

.chrome__zoom--disabled {
    opacity: 0.45;
}

.chrome__zoom-input {
    /* 只留四位数字（最大 2000）的宽度，不再撑成一根横条。 */
    width: 30px;
    height: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 1;
    text-align: center;
    outline: none;
}

.chrome__text--on {
    color: var(--px-color-brand);
}

.chrome__zoom-unit {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

/* 取景方式菜单：竖排单列，选中项靠文字色与左侧指示条区分，不再加一层底。 */
.chrome__menu {
    display: flex;
    min-width: 148px;
    flex-direction: column;
    gap: var(--px-space-2);
    padding: var(--px-space-4);
}

.chrome__menu-item {
    position: relative;
    padding: var(--px-space-8) var(--px-space-12) var(--px-space-8) var(--px-space-16);
    border: 0;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-media-ink-2);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-14);
    line-height: 20px;
    text-align: start;
}

.chrome__menu-item:hover {
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

.chrome__menu-item--on {
    color: var(--px-color-text-on-accent);
    font-weight: var(--px-font-weight-medium);
}

.chrome__menu-item--on::before {
    position: absolute;
    top: 50%;
    left: var(--px-space-4);
    width: 2px;
    height: 14px;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
    content: '';
    transform: translateY(-50%);
}

/* 锁定缩放是持续状态：按下期间图标落在品牌色上，与其它一次性按钮区分。 */
.chrome__action--on {
    color: var(--px-color-brand);
}

/* 右上角窗口三键：不带背景，浮在舞台之上，靠留白与图标本身区分。 */
.chrome-window {
    position: absolute;
    z-index: 9;
    top: var(--px-space-12);
    inset-inline-end: var(--px-space-12);
    display: flex;
    align-items: center;
    gap: var(--px-space-2);
    -webkit-app-region: no-drag;
}

.chrome-window :deep(.ant-btn) {
    color: var(--px-color-text-on-accent);
    background: transparent;
    border-color: transparent;
    box-shadow: none;
}

.chrome-window :deep(.ant-btn:hover) {
    background: var(--px-color-media-fill);
}

.chrome-window :deep(.ant-btn:disabled) {
    opacity: 0.45;
}

/* 右上角单个关闭按钮：沿用系统窗口关闭语义（悬停红底），但不带最小化/最大化。 */
.chrome-window__close {
    display: inline-flex;
    width: var(--px-control-h-sm);
    height: var(--px-control-h-sm);
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.chrome-window__close:hover {
    background: var(--px-color-danger);
    color: var(--px-color-text-on-accent);
}

.chrome-window__close:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}
.chrome__divider {
    width: 1px;
    height: 16px;
    flex: 0 0 auto;
    margin-inline: var(--px-space-4);
    background: var(--px-color-media-line-strong);
}

/* AntdvNext 的浅色主题前景会压在玻璃上，这里统一到反色。 */
.chrome :deep(.ant-btn) {
    color: var(--px-color-text-on-accent);
    background: transparent;
    box-shadow: none;
}

.chrome :deep(.ant-btn:hover) {
    background: var(--px-color-media-fill-hover);
}

.chrome :deep(.ant-btn[disabled]),
.chrome :deep(.ant-btn.ant-btn-disabled) {
    color: var(--px-color-media-ink-3);
    opacity: 1;
}

.chrome :deep(.anticon) {
    color: inherit;
    fill: currentColor;
}

.chrome__action[aria-pressed='true'] {
    background: var(--px-color-media-fill-selected);
    color: var(--px-color-brand);
}

.chrome__text {
    padding-inline: var(--px-space-8);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

/* 对比入口开启时点亮文字：它是持续状态，不是一次性动作。 */
.chrome__text--on {
    color: var(--px-color-brand);
}

/* 叠加对比的滑杆行：菜单里独占一行，标签与百分比夹住滑杆。 */
.chrome__compare-opacity {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-8) var(--px-space-12);
    border-top: 1px solid var(--px-color-media-line);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.chrome__compare-label {
    flex: 0 0 auto;
    white-space: nowrap;
}

.chrome__compare-range {
    min-width: 0;
    flex: 1 1 auto;
    accent-color: var(--px-color-brand);
}

.chrome__compare-value {
    flex: 0 0 auto;
    min-width: var(--px-space-40);
    font-variant-numeric: tabular-nums;
    text-align: end;
}

/* 底部小胶囊：只承载文字，点它不触发舞台拖动或关闭。 */
.chrome-meta {
    position: absolute;
    z-index: 8;
    bottom: var(--px-space-12);
    left: 50%;
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-panel-soft);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-base)) saturate(var(--px-media-saturate));
    transform: translateX(-50%);
    -webkit-app-region: no-drag;
}

.chrome-meta__item--hint {
    color: var(--px-color-media-ink-2);
}

/* 进度块：说明 + 环形进度 + 读数，与元信息同一行，尺寸变化不推开胶囊。 */
.chrome-meta__progress {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-media-ink-2);
}

.chrome-meta__progress-ring {
    flex: none;
    width: 16px;
    height: 16px;
    transform: rotate(-90deg);
}

.chrome-meta__progress-ring-track {
    stroke: var(--px-color-media-line-strong);
}

.chrome-meta__progress-ring-arc {
    stroke: var(--px-color-brand);
    transition: stroke-dashoffset var(--px-motion-fast) linear;
}

/* 长度未知时走不确定态：环匀速旋转并只露一小段弧线。 */
.chrome-meta__progress-ring--indeterminate {
    animation: chrome-ring-spin var(--px-motion-slow) linear infinite;
}

.chrome-meta__progress-ring--indeterminate .chrome-meta__progress-ring-arc {
    stroke-dasharray: 14 44;
    stroke-dashoffset: 0;
    transition: none;
}

@keyframes chrome-ring-spin {
    from {
        transform: rotate(-90deg);
    }

    to {
        transform: rotate(270deg);
    }
}

.chrome-meta__progress-value {
    min-width: 4ch;
    color: var(--px-color-text-on-accent);
    text-align: end;
}

.chrome-meta__zoom {
    color: var(--px-color-media-ink-2);
}

/* 性能模式关掉背景模糊，改用高不透明度底保证对比度。 */
html[data-visuals='performance'] .chrome,
html[data-visuals='performance'] .chrome-meta {
    background: var(--px-color-media-veil-strong);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
}

/* 减少动效偏好下不做任何过渡。 */
@media (prefers-reduced-motion: reduce) {
    .chrome-meta__progress-ring--indeterminate {
        animation: none;
    }

    .chrome-meta__progress-ring--indeterminate .chrome-meta__progress-ring-arc {
        opacity: 0.6;
    }

    .chrome-meta__progress-ring-arc {
        transition: none;
    }

    .chrome,
    .chrome :deep(.ant-btn),
    .chrome-meta {
        transition: none;
    }
}

@media (max-width: 599px) {
    .chrome {
        gap: 0;
        padding-inline: var(--px-space-4);
    }

    .chrome__text {
        display: none;
    }

    .chrome-meta {
        max-width: calc(100% - var(--px-space-24));
        overflow: hidden;
    }
}
</style>
