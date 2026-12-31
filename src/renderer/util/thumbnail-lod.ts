import { onBeforeUnmount, ref, type Ref } from 'vue'
import { thumbnailTiers, thumbLargeSize, type ThumbnailTier } from '../contracts/thumbnail-sizes'

/** 可选择的缩略图档位：540 中图与 1200 大图。 */
export type ThumbLodSize = ThumbnailTier

/** 由小到大的档位顺序。 */
const lodTiers: readonly ThumbLodSize[] = thumbnailTiers

/** 缩略图加载优先级：可见区 high，近屏 low，远屏 lazy。 */
export type ThumbPriority = 'high' | 'low' | 'lazy'

/** 首屏尚未测量视口时默认优先的前若干张。 */
const initialEagerCount = 24

/** 近屏预加载的前后余量（视口高度的倍数）。 */
const nearScreenFactor = 0.5

/**
 * 按瓦片在滚动视口中的位置判定缩略图优先级。
 *
 * 可见区：`loading="eager"` + `fetchpriority="high"`；
 * 近屏（视口外半屏内）：仍然 eager 但 `fetchpriority="low"`，提前预热；
 * 其余（虚拟窗口缓冲区里的远屏瓦片）：`loading="lazy"`，让浏览器自行推迟。
 *
 * @param tile 瓦片几何（纵向位置与高度）
 * @param scrollTop 当前滚动位置
 * @param viewportHeight 视口高度；未测量时为 0
 * @returns 加载优先级
 */
export function classifyThumbPriority(
    tile: { readonly index: number; readonly y: number; readonly height: number },
    scrollTop: number,
    viewportHeight: number,
): ThumbPriority {
    if (!(viewportHeight > 0)) {
        return tile.index < initialEagerCount ? 'high' : 'lazy'
    }
    const top = tile.y
    const bottom = tile.y + tile.height
    const viewportBottom = scrollTop + viewportHeight
    if (bottom > scrollTop && top < viewportBottom) {
        return 'high'
    }
    const nearTop = scrollTop - viewportHeight * nearScreenFactor
    const nearBottom = viewportBottom + viewportHeight * nearScreenFactor
    if (bottom > nearTop && top < nearBottom) {
        return 'low'
    }
    return 'lazy'
}

/**
 * 根据设备像素比与显示宽度选择缩略图档位。
 *
 * 目标物理像素超过当前档位时才提升，避免普通屏幕无谓地生成大图。
 * 小尺寸统一使用 540 中图，超过阈值时切到 1200 大图。
 *
 * @param devicePixelRatio 设备像素比
 * @param displayWidth 图片在 CSS 像素下的显示宽度
 * @returns 最合适的缩略图档位
 */
export function pickThumbnailSize(devicePixelRatio: number, displayWidth: number): ThumbLodSize {
    const physical = Math.max(1, displayWidth) * Math.max(1, devicePixelRatio)
    // 允许约 1.25 倍的放大，避免为一点差距就跳到下一个大档。
    const target = physical * 0.8
    for (const tier of lodTiers) {
        if (tier >= target) {
            return tier
        }
    }
    return thumbLargeSize
}

/**
 * 判断展示所需的物理像素是否已超过大图档位，需要直接使用原图。
 *
 * @param devicePixelRatio 设备像素比
 * @param displayWidth 图片在 CSS 像素下的显示宽度
 * @returns 需要原图时为 true
 */
export function requiresOriginalImage(devicePixelRatio: number, displayWidth: number): boolean {
    const ratio = Number.isFinite(devicePixelRatio) ? Math.max(1, devicePixelRatio) : 1
    return Math.max(1, displayWidth) * ratio > thumbLargeSize + 0.5
}

/**
 * 订阅设备像素比变化。
 *
 * 窗口在不同 DPI 的显示器之间移动时会重新触发。
 *
 * @returns 当前设备像素比
 */
export function useDevicePixelRatio(): Ref<number> {
    const ratio = ref(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1)
    let query: MediaQueryList | null = null

    const update = (): void => {
        ratio.value = window.devicePixelRatio || 1
        bind()
    }

    const bind = (): void => {
        query?.removeEventListener('change', update)
        query = window.matchMedia(`(resolution: ${String(ratio.value)}dppx)`)
        query.addEventListener('change', update, { once: true })
    }

    bind()
    onBeforeUnmount(() => {
        query?.removeEventListener('change', update)
        query = null
    })
    return ratio
}

/**
 * 各档位的回退顺序缓存。
 *
 * 回退顺序只由「请求档位」决定，与资产无关；过去每次取地址都 filter + sort 一遍，
 * 上百个瓦片、每帧重渲染时就是明显的 CPU 浪费。
 */
const fallbackOrderCache = new Map<ThumbLodSize, readonly ThumbLodSize[]>()

/**
 * 读取某个档位的回退顺序（不含自身）。
 *
 * 先按从小到大的顺序尝试更大的档位，再尝试更小的档位：缩图总是清晰的，
 * 放大必然发糊。只有确实没有更大档时才退回小图，避免明明有 1024 却拿 64 顶上。
 *
 * @param size 请求档位
 * @returns 回退档位列表
 */
function fallbackOrder(size: ThumbLodSize): readonly ThumbLodSize[] {
    const cached = fallbackOrderCache.get(size)
    if (cached) {
        return cached
    }
    const larger = lodTiers.filter((tier) => tier > size)
    const smaller = lodTiers.filter((tier) => tier < size).reverse()
    const order = [...larger, ...smaller]
    fallbackOrderCache.set(size, order)
    return order
}

/**
 * 取指定档位的缩略图地址；缺失时回退到距离最近的可用档位。
 *
 * 回退同时考虑更大与更小的档位，方向与主进程的媒体协议一致：
 * 只生成过大图时，中图请求仍应拿到大图，而不是空地址。
 * 距离相同时优先较小档，避免为了一点差距放大到更高档。
 *
 * @param asset 含多档地址的资产摘要
 * @param size 目标档位
 * @returns 缩略图地址
 */
export function pickThumbUrl(
    asset: {
        thumbUrl: string | null
        thumbUrls?: Partial<Record<ThumbLodSize, string>> | null
    },
    size: ThumbLodSize,
): string | null {
    const urls = asset.thumbUrls
    if (!urls) {
        return asset.thumbUrl
    }
    const exact = urls[size]
    if (exact) {
        return exact
    }
    for (const tier of fallbackOrder(size)) {
        const fallback = urls[tier]
        if (fallback) {
            return fallback
        }
    }
    return asset.thumbUrl
}
