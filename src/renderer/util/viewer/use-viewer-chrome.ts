/**
 * 查看器工具条能力与舞台背景：按当前资产、回收站与播放器状态决定入口，
 * 并用大档缩略图预铺背景避免解码期间黑屏。
 */
import { computed, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { t } from '../i18n'
import { pickThumbUrl } from '../thumbnail-lod'
import { viewerMediaTier } from '../visuals'
import type { ViewerChromeCapability } from '../../components/viewer/viewer-capabilities'

/** 工具条能力依赖。 */
export interface ViewerChromeOptions {
    /** 当前资产。 */
    readonly current: () => AssetSummary | null
    /** 是否视频。 */
    readonly isVideo: () => boolean
    /** 是否回收站。 */
    readonly trash: () => boolean
    /** 动图播放器（支持状态）。 */
    readonly playerEl: Ref<{ readonly supported?: boolean } | null>
    /** AI 打标模型是否就绪。 */
    readonly taggerReady: Ref<boolean>
    /** 当前设备像素比。 */
    readonly devicePixelRatio: Ref<number>
    /** 详情抽屉是否打开。 */
    readonly infoOpen: Ref<boolean>
    /** 相似抽屉是否打开。 */
    readonly similarOpen: Ref<boolean>
}

/** 创建工具条能力与舞台背景组合式。 */
export function useViewerChrome(options: ViewerChromeOptions) {
    /** 工具条能力：未列入的入口不渲染。 */
    const chromeCapabilities = computed<ViewerChromeCapability[]>(() => {
        const capabilities: ViewerChromeCapability[] = ['slideshow', 'close']
        const asset = options.current()
        if (asset !== null && !options.isVideo()) {
            capabilities.push('zoom')
        }
        if (!options.isVideo() && options.playerEl.value?.supported === true) {
            capabilities.push('animate')
        }
        if (!options.trash() && asset !== null) {
            capabilities.push('save', 'info', 'tags')
            if (!options.isVideo()) {
                if (options.taggerReady.value) {
                    capabilities.push('aiTag')
                }
                if (asset.originalUrl !== null) {
                    capabilities.push('edit')
                }
            }
        }
        if (options.trash() === true && asset !== null) {
            capabilities.push('restore')
        }
        return capabilities
    })

    /** 舞台背景：先铺大档缩略图，原图解码完成后由 <img> 盖住。 */
    const backdropStyle = computed(() => {
        const asset = options.current()
        if (!asset) {
            return { backgroundImage: 'none' }
        }
        const url =
            pickThumbUrl(
                asset,
                viewerMediaTier(options.devicePixelRatio.value > 1.5 ? 4096 : 2048),
            ) ??
            asset.thumbUrl ??
            asset.previewUrl ??
            asset.originalUrl
        // 缩略图缺失（或全部为空）时显式清空背景图，让样式表里的渐变兜底，
        // 而不是留下一块纯黑空洞。
        return { backgroundImage: url ? 'url("' + url + '")' : 'none' }
    })

    /** 抽屉的无障碍名称，随当前展示的面板切换。 */
    const panelLabel = computed(() => {
        if (options.similarOpen.value) {
            return t('similar.title')
        }
        return options.infoOpen.value ? t('viewer.info') : t('tags.panel')
    })

    return { chromeCapabilities, backdropStyle, panelLabel }
}
