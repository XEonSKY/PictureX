import { shallowRef } from 'vue'

/** 视觉档位：full 完整材质，performance 关闭重效果并降低媒体档位。 */
export type VisualsMode = 'full' | 'performance'

/** 当前视觉档位；App.vue 在材质切换与设置同步时写入。 */
export const visualsMode = shallowRef<VisualsMode>('performance')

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
export const VIEWER_PERFORMANCE_TIER = 1024

/** 查看器允许的缩略图档位。 */
export type ViewerLodSize = 64 | 256 | 1024 | 2048 | 4096

/**
 * 按当前视觉档位取查看器媒体档位。
 *
 * @param tier full 档目标档位（通常按 devicePixelRatio 决定）
 * @returns performance 档固定 1024，其余原样返回
 */
export function viewerMediaTier(tier: ViewerLodSize): ViewerLodSize {
    return visualsMode.value === 'performance' ? VIEWER_PERFORMANCE_TIER : tier
}
