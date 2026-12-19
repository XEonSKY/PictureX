/**
 * 查看器媒体显示：解码后换 src 防闪白、相邻缩略图预热、默认缩放与缩略图档位预热。
 */
import { ref, watch, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { warmThumbnails } from '../engine'
import { viewerMediaTier } from '../visuals'
import { naturalWidthOf } from './media-size'

/** 显示组合式依赖。 */
export interface ViewerDisplayOptions {
    /** 当前展示资产。 */
    readonly current: () => AssetSummary | null
    /** 宿主资产列表。 */
    readonly items: () => AssetSummary[]
    /** 当前列表下标。 */
    readonly index: () => number
    /** 当前承载画面的节点。 */
    readonly imageEl: () => HTMLElement | null
    /** 默认缩放方式偏好。 */
    readonly viewerDefaultZoom: Ref<string>
    /** 当前设备像素比。 */
    readonly devicePixelRatio: Ref<number>
    /** 应用缩放比例。 */
    readonly setScale: (scale: number) => void
    /** 同步变换样式。 */
    readonly syncTransform: () => void
    /** 换图后重置探针与变换。 */
    readonly onAssetChanged: () => void
    /** 请求宿主续页。 */
    readonly onRequestMore: () => void
}

/** 创建媒体显示组合式。 */
export function useViewerDisplay(options: ViewerDisplayOptions) {
    /** 当前真正显示的媒体地址（只在切换资产时更新）。 */
    const displayUrl = ref<string | null>(null)
    /** 图片是否加载完成。 */
    const imageLoaded = ref(false)
    /** 换图令牌：解码较慢的旧请求返回时直接丢弃，不会把画面拉回上一张。 */
    let displayToken = 0
    /** 当前在途解码器：换图时主动释放，避免快速翻页堆积全分辨率解码。 */
    let activeLoader: HTMLImageElement | null = null

    /** 取消在途解码。 */
    function cancelDecode(): void {
        if (activeLoader !== null) {
            activeLoader.src = ''
            activeLoader = null
        }
    }

    /**
     * 换图：先解码再换 src。
     *
     * @param url 目标预览地址
     * @returns 无
     */
    async function showImage(url: string | null): Promise<void> {
        const token = (displayToken += 1)
        cancelDecode()
        if (url === null) {
            displayUrl.value = null
            imageLoaded.value = false
            return
        }
        if (url === displayUrl.value) {
            return
        }
        const loader = new Image()
        activeLoader = loader
        try {
            loader.src = url
            await loader.decode()
        } catch {
            // 解码失败也照样挂上，交给浏览器显示错误占位，比一直空着更可诊断。
        }
        if (token !== displayToken) {
            return
        }
        if (activeLoader === loader) {
            activeLoader = null
        }
        displayUrl.value = url
    }

    /** 预加载相邻缩略图；到达列表末尾时请求宿主续页。 */
    function prefetchNeighbors(): void {
        const items = options.items()
        const index = options.index()
        const count = items.length
        // 已到最后一张：请宿主续页，避免「翻到边界要等下页请求」。
        if (count > 0 && index + 1 >= count) {
            options.onRequestMore()
        }
        // 预热前后相邻两张，并压到 1024 档：连续翻页方向可预测，大档留给当前图解码。
        const tier = viewerMediaTier(1024)
        for (const offset of [1, -1]) {
            const neighbor = items[index + offset]
            const url = neighbor?.thumbUrls?.[tier] ?? neighbor?.thumbUrl
            if (url) {
                const image = new Image()
                image.src = url
            }
        }
    }

    /** 按设置里的默认缩放方式摆放刚加载完成的图片。 */
    function applyDefaultZoom(): void {
        if (options.viewerDefaultZoom.value !== 'actual') {
            return
        }
        const element = options.imageEl()
        const naturalWidth = naturalWidthOf(element)
        if (!element || element.clientWidth <= 0 || naturalWidth <= 0) {
            return
        }
        options.setScale(naturalWidth / element.clientWidth)
    }

    /** 标记图片已加载并应用当前变换。 */
    function onImageLoad(): void {
        imageLoaded.value = true
        applyDefaultZoom()
        options.syncTransform()
    }

    watch(
        () => options.current()?.id,
        () => {
            options.onAssetChanged()
            // 只有真正换图才更换地址；列表刷新带来的新签名地址不会让当前图重新解码。
            // 没有签名原图时（分P 覆盖项）退回缩略图，至少能看清这一页。
            const asset = options.current()
            void showImage(asset?.previewUrl ?? asset?.originalUrl ?? asset?.thumbUrl ?? null)
            prefetchNeighbors()
        },
        { immediate: true },
    )

    watch(
        () => options.current(),
        (asset) => {
            if (!asset || asset.kind !== 'image') {
                return
            }
            // 只在展示地址落到缩略图档时才预热该档：有签名原图/预览地址时
            // 解码直接来自它们，再预热大档只会白白占内存（与实际取图去重）。
            if (asset.previewUrl || asset.originalUrl) {
                return
            }
            const tier = viewerMediaTier(options.devicePixelRatio.value > 1.5 ? 4096 : 2048)
            void warmThumbnails(asset.albumId, tier, [asset.seq]).catch(() => undefined)
        },
        { immediate: true },
    )

    return { displayUrl, imageLoaded, showImage, onImageLoad }
}
