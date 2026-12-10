import { computed, ref, watch, type Ref } from 'vue'
import type { AssetSummary } from '@picturex/contracts'
import { compareNeighborIndex, type ViewerCompareMode } from './compare'

/** 对比模式依赖。 */
export interface ViewerCompareOptions {
    /** 当前列表 */
    readonly items: Ref<AssetSummary[]>
    /** 当前下标 */
    readonly index: Ref<number>
    /** 是否有单独固定的资产（相似结果覆盖项） */
    readonly pinned: Ref<AssetSummary | null>
    /** 当前是否为视频 */
    readonly isVideo: Ref<boolean>
    /** 是否处于编辑态 */
    readonly editing: Ref<boolean>
}

/** 对比状态与操作。 */
export interface ViewerCompareState {
    /** A/B 对比临时资产 */
    readonly compareAsset: Ref<AssetSummary | null>
    /** A/B 对比地址 */
    readonly compareUrl: Ref<string | null>
    /** 当前模式 */
    readonly mode: Ref<ViewerCompareMode>
    /** 叠加不透明度 0–100 */
    readonly opacity: Ref<number>
    /** 相邻可比对的资产 */
    readonly target: Ref<AssetSummary | null>
    /** 第二张图地址 */
    readonly targetUrl: Ref<string | null>
    /** 是否可进入对比 */
    readonly available: Ref<boolean>
    /** 是否并排 */
    readonly sideBySide: Ref<boolean>
    /** 是否叠加 */
    readonly overlay: Ref<boolean>
    /** 切换模式 */
    readonly setMode: (mode: ViewerCompareMode) => void
    /** 调整不透明度 */
    readonly setOpacity: (value: number) => void
}

/**
 * 查看器的对比模式。
 *
 * 只依赖「列表 + 下标」推断第二张图：任何一项缺失（末项、视频、编辑态、
 * 相似结果覆盖项）都自动退出对比，避免停在半屏空画。
 *
 * @param options 列表与当前状态
 * @returns 对比状态与操作
 */
export function useViewerCompare(options: ViewerCompareOptions): ViewerCompareState {
    const compareAsset = ref<AssetSummary | null>(null)
    const mode = ref<ViewerCompareMode>('off')
    const opacity = ref(50)

    const compareUrl = computed<string | null>(() => {
        const asset = compareAsset.value
        return asset ? (asset.previewUrl ?? asset.originalUrl ?? asset.thumbUrl ?? null) : null
    })

    const target = computed<AssetSummary | null>(() => {
        if (options.pinned.value !== null || options.isVideo.value) {
            return null
        }
        const index = compareNeighborIndex(
            options.index.value,
            options.items.value.length,
            (candidate) => options.items.value[candidate]?.kind === 'image',
        )
        return index === null ? null : (options.items.value[index] ?? null)
    })

    const targetUrl = computed<string | null>(() => {
        const asset = target.value
        return asset ? (asset.previewUrl ?? asset.originalUrl ?? asset.thumbUrl ?? null) : null
    })

    const available = computed(
        () => targetUrl.value !== null && !options.editing.value && !options.isVideo.value,
    )

    const sideBySide = computed(() => mode.value === 'side-by-side' && available.value)
    const overlay = computed(() => mode.value === 'overlay' && available.value)

    /**
     * 切换对比模式；不可用时忽略。
     *
     * @param next 目标模式
     * @returns 无
     */
    function setMode(next: ViewerCompareMode): void {
        if (next !== 'off' && !available.value) {
            return
        }
        mode.value = next
    }

    /**
     * 调整叠加不透明度并夹在 0–100。
     *
     * @param value 滑杆数值
     * @returns 无
     */
    function setOpacity(value: number): void {
        opacity.value = Math.min(100, Math.max(0, Math.round(value)))
    }

    // 对比对象消失（翻到末项、切到视频、进入编辑）时自动退出。
    watch(available, (usable) => {
        if (!usable && mode.value !== 'off') {
            mode.value = 'off'
        }
    })

    return {
        compareAsset,
        compareUrl,
        mode,
        opacity,
        target,
        targetUrl,
        available,
        sideBySide,
        overlay,
        setMode,
        setOpacity,
    }
}
