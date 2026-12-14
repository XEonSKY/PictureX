import { ref, watch } from 'vue'

/**
 * 缩放阶梯（非等距）。
 *
 * 每一档都必须在真实几何下换出不同的列数或瓦片边长，否则切换后画面纹丝不动。
 * 矩阵几何（128px 基准边长、minTile 64、间距按档跳跃）决定了 25% 步进在高倍率端会失效：
 * 以 1440px 窗口（可用宽 1408px）为例，各档落在
 * 0.5 → 21 列 / 66px、0.75 → 14 列 / 98px、1 → 10 列 / 137px、1.25 → 8 列 / 172px、
 * 1.5 → 7 列 / 196px、2 → 5 列 / 276px、3 → 3 列 / 464px；
 * 被删掉的 1.75 / 2.25 / 2.5 / 2.75 在同一窗口下要么与相邻档完全同尺寸，
 * 要么只能在部分宽度上换来 1–2px 的差别。
 */
export const gridZoomLadder: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2, 3]

/** 缩放阶梯下限（50%）：极密档，用来一屏扫完上千张小图。 */
export const gridZoomMin = 0.5

/** 缩放阶梯上限（300%）：单屏 3 列，用来逐张看构图与细节。 */
export const gridZoomMax = 3

/**
 * 旧版等距阶梯（0.5–3.0，步进 25%）。
 *
 * 只用于把历史存储里的「档位下标」换算成倍率；新代码不要引用，它已经不再参与吸附。
 */
const legacyLadder: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3]

/** 缩放偏好的本地存储键。 */
const storageKey = 'px.grid-zoom'

/**
 * 把任意比例吸附到最近的阶梯档。
 *
 * 两档距离相同时取更大的一档：旧值 2.5 正好夹在 2 与 3 中间，向上吸附才符合
 * 「保存的倍率不会凭空变小」的直觉。
 *
 * @param value 原始比例
 * @returns 阶梯上的比例；非法值回退 100%
 */
export function snapGridZoom(value: number): number {
    if (!Number.isFinite(value)) {
        return 1
    }
    let best = gridZoomLadder[0] ?? 1
    let bestDelta = Number.POSITIVE_INFINITY
    for (const step of gridZoomLadder) {
        const delta = Math.abs(step - value)
        // 用 <=：并列时留下更大的一档。
        if (delta <= bestDelta) {
            bestDelta = delta
            best = step
        }
    }
    return best
}

/**
 * 把本地存储里的旧值换算成新阶梯上的一档。
 *
 * 现存的存储格式是倍率字符串（如 `"1.25"`），但也兼容早期按「档位下标」写入的
 * 0–10 整数：整数一旦落在倍率区间外（0 或 4–10）就不可能再是倍率，按旧阶梯下标解释。
 * 1 / 2 / 3 这类整数仍按倍率处理，避免把 200% 读成第二档。
 *
 * @param value 存储值解析出的数字
 * @returns 新阶梯上的比例；非法值回退 100%
 */
export function normalizeStoredZoom(value: number): number {
    if (!Number.isFinite(value)) {
        return 1
    }
    const looksLikeIndex =
        Number.isInteger(value) &&
        value >= 0 &&
        value <= legacyLadder.length - 1 &&
        (value < gridZoomMin || value > gridZoomMax)
    if (looksLikeIndex) {
        const legacy = legacyLadder[value]
        if (legacy !== undefined) {
            return snapGridZoom(legacy)
        }
    }
    return snapGridZoom(value)
}

/**
 * 在阶梯上移动一档。
 *
 * @param current 当前比例
 * @param direction 方向：1 放大，-1 缩小
 * @returns 相邻档位；已在端点时保持不变
 */
export function stepGridZoom(current: number, direction: 1 | -1): number {
    const snapped = snapGridZoom(current)
    const index = gridZoomLadder.indexOf(snapped)
    const base = index < 0 ? gridZoomLadder.indexOf(1) : index
    const next = gridZoomLadder[Math.min(gridZoomLadder.length - 1, Math.max(0, base + direction))]
    return next ?? snapped
}

/**
 * 读取本地保存的缩放比例。
 *
 * @returns 阶梯上的比例；读取失败或值非法时回退 100%
 */
function readStoredZoom(): number {
    try {
        const raw = window.localStorage.getItem(storageKey)
        if (raw !== null) {
            const parsed = Number.parseFloat(raw)
            if (Number.isFinite(parsed)) {
                return normalizeStoredZoom(parsed)
            }
        }
    } catch {
        // 隐私模式或禁用存储时忽略，使用默认比例
    }
    return 1
}

/** 矩阵缩放比例：跨页面共享，切换页面后回到同一倍率。 */
const gridZoom = ref<number>(readStoredZoom())

watch(gridZoom, (value) => {
    try {
        // 只写吸附后的档位，避免动画逐帧写盘也避免存下阶梯外的中间值。
        window.localStorage.setItem(storageKey, String(snapGridZoom(value)))
    } catch {
        // 写入失败不影响当前会话
    }
})

/**
 * 读取共享的矩阵缩放比例。
 *
 * @returns 缩放比例引用
 */
export function useGridZoom(): typeof gridZoom {
    return gridZoom
}

/**
 * 读取当前缩放对应的百分比文案。
 *
 * @param zoom 缩放比例
 * @returns 形如 125% 的文案
 */
export function gridZoomPercent(zoom: number): string {
    return `${String(Math.round(snapGridZoom(zoom) * 100))}%`
}
