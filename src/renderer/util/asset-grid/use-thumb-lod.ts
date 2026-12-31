import { computed } from 'vue'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../asset-layout'
import { pickThumbUrl, requiresOriginalImage, type ThumbLodSize } from '../thumbnail-lod'
import { resolveThumbSizeGroup, strictTierFor } from './thumb-groups'

/**
 * 缩略图档位解析组合式。
 *
 * 历史背景（防回归）：曾经有“后台预热 + 停留升级”机制，预热被移除后仍按旧契约推进版本号，
 * 导致每次滚动停稳都把整屏缩略图换成新 URL 重新请求。现在只保留根据布局/瓦片宽度/DPR
 * 选择基础档位并生成地址的纯函数职责；缩略图由图片协议在瓦片真正加载时按需生成。
 */
export interface ThumbLodOptions {
    /** 当前布局 */
    readonly layout: () => AssetLayout
    /** 瓦片显示宽度（CSS 像素） */
    readonly tileWidth: () => number
    /** 是否强制最小档：矩阵缩放 ≤50% 且未开启严格清晰度时为真 */
    readonly forceTiny: () => boolean
    /** 严格清晰度：档位不得小于显示像素 */
    readonly strict: () => boolean
    /** 全局缩略图版本号；只在内容真正失效（如系统唤醒重载）时递增 */
    readonly revision: () => number
    /** 设备像素比 */
    readonly devicePixelRatio: { readonly value: number }
}

/** 缩略图解析结果。 */
export interface ThumbLodState {
    /** 读取某张资产应使用的缩略图地址 */
    readonly srcFor: (item: AssetSummary) => string | null
}

/**
 * 创建缩略图档位解析器。
 *
 * @param options 布局、宽度、严格模式与全局版本
 * @returns 缩略图地址解析
 */
export function useThumbLod(options: ThumbLodOptions): ThumbLodState {
    /** 当前尺寸组：只由布局、瓦片宽度与像素比决定，整屏共用一档。 */
    const group = computed(() =>
        resolveThumbSizeGroup({
            layout: options.layout(),
            cssWidth: options.tileWidth(),
            devicePixelRatio: options.devicePixelRatio.value,
            forceTiny: options.forceTiny(),
        }),
    )

    /** 是否处于严格清晰度：档位必须覆盖显示像素。 */
    const strict = computed(() => options.strict())

    /** 基础档位：瓦片进入可见区就按它请求，协议在目标档缺失时就近回退。 */
    const baseTier = computed<ThumbLodSize>(() =>
        strict.value
            ? strictTierFor(options.tileWidth(), options.devicePixelRatio.value)
            : group.value.base,
    )

    /**
     * 解析缩略图地址。
     *
     * 只有整册缩略图失效（`rv`）才附加版本号；绝不因滚动/预热换地址，
     * 同一张图换 URL 等于让浏览器重新请求，表现就是整屏闪烁。
     *
     * @param item 资产摘要
     * @returns 缩略图地址
     */
    function srcFor(item: AssetSummary): string | null {
        if (
            strict.value &&
            item.kind === 'image' &&
            requiresOriginalImage(options.devicePixelRatio.value, options.tileWidth())
        ) {
            const original = item.previewUrl ?? item.originalUrl
            if (original) {
                return original
            }
        }
        const url = pickThumbUrl(item, baseTier.value)
        if (!url) {
            return null
        }
        const revision = options.revision()
        return revision > 0 ? `${url}&rv=${String(revision)}` : url
    }

    return { srcFor }
}
