/**
 * 独立文件查看器的工具条能力：按媒体类型、关联资产、模型状态与窗口形态拼装。
 */
import { computed, type ComputedRef, type Ref } from 'vue'
import type { ViewerMedia } from '../contracts'
import type { ViewerChromeCapability } from '../components/viewer/viewer-capabilities'

/** 工具条能力依赖。 */
export interface LocalViewerCapabilitiesOptions {
    /** 当前媒体。 */
    readonly media: Ref<ViewerMedia | null>
    /** 是否视频。 */
    readonly isVideo: ComputedRef<boolean>
    /** 动图播放器（支持状态）。 */
    readonly playerEl: Ref<{ readonly supported?: boolean } | null>
    /** 当前媒体关联到的资产身份。 */
    readonly linkedAsset: ComputedRef<{ readonly albumId: string; readonly seq: number } | null>
    /** 是否独立查看器窗口。 */
    readonly standalone: Ref<boolean>
    /** AI 打标模型是否就绪。 */
    readonly taggerReady: Ref<boolean>
}

/** 创建工具条能力组合式。 */
export function useLocalViewerCapabilities(options: LocalViewerCapabilitiesOptions) {
    /** 工具条能力：未列入的入口不渲染。 */
    const chromeCapabilities = computed<ViewerChromeCapability[]>(() => {
        const capabilities: ViewerChromeCapability[] = ['slideshow']
        const hasMedia = options.media.value !== null
        if (hasMedia && !options.isVideo.value) {
            capabilities.push('zoom')
        }
        if (!options.isVideo.value && options.playerEl.value?.supported === true) {
            capabilities.push('animate')
        }
        if (hasMedia) {
            capabilities.push('save', 'info', 'tags', 'fullscreen')
        }
        if (hasMedia && !options.isVideo.value) {
            capabilities.push('edit')
        }
        if (
            options.linkedAsset.value !== null &&
            !options.isVideo.value &&
            options.taggerReady.value
        ) {
            capabilities.push('aiTag')
        }
        if (!options.standalone.value) {
            capabilities.push('close')
        }
        return capabilities
    })
    return { chromeCapabilities }
}
