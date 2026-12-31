import { shallowRef } from 'vue'
import { thumbMediumSize, type ThumbnailTier } from '../contracts/thumbnail-sizes'

/** 视觉档位：full 完整材质，performance 关闭重效果并降低媒体档位。 */
export type VisualsMode = 'full' | 'performance'

/** 当前视觉档位；App.vue 在材质切换与设置同步时写入。 */
const visualsMode = shallowRef<VisualsMode>('performance')

/**
 * 写入视觉档位：同时同步到共享状态与 html data-visuals 标记。
 *
 * @param mode 目标档位
 * @returns 无
 */
export function setVisualsMode(mode: VisualsMode): void {
    visualsMode.value = mode
    document.documentElement.dataset['visuals'] = mode
}

/** performance 档下调查看器媒体档位，控制解码峰值内存。 */
const VIEWER_PERFORMANCE_TIER = thumbMediumSize

/** 查看器允许的缩略图档位。 */
export type ViewerLodSize = ThumbnailTier

/**
 * 按当前视觉档位取查看器媒体档位。
 *
 * @param tier full 档目标档位（通常按 devicePixelRatio 决定）
 * @returns performance 档固定使用 540 中图，其余原样返回
 */
export function viewerMediaTier(tier: ViewerLodSize): ViewerLodSize {
    return visualsMode.value === 'performance' ? VIEWER_PERFORMANCE_TIER : tier
}
