/**
 * 查看器媒体显示：本地图片按中图 → 大图 → 原图渐进上屏，
 * 解码后换 src 防闪白，并预热相邻缩略图。
 */
import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { thumbLargeSize, thumbMediumSize } from '../../contracts/thumbnail-sizes'
import { pickThumbUrl } from '../thumbnail-lod'
import { naturalWidthOf } from './media-size'
import { resolveLocalImageStages } from './local-image-stages'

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
    const activeLoaders = new Set<HTMLImageElement>()

    /** 取消在途解码。 */
    function cancelDecode(): void {
        for (const loader of activeLoaders) {
            loader.src = ''
        }
        activeLoaders.clear()
    }

    /**
     * 解码一个图片地址；失败时返回 false，由调用方决定回退。
     *
     * @param loader 解码用图片节点
     * @param url 图片地址
     * @returns 是否解码成功
     */
    async function decodeImage(loader: HTMLImageElement, url: string): Promise<boolean> {
        activeLoaders.add(loader)
        try {
            loader.src = url
            await loader.decode()
            return true
        } catch {
            return false
        } finally {
            activeLoaders.delete(loader)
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
        if (url === displayUrl.value && imageLoaded.value) {
            return
        }
        imageLoaded.value = false
        const loader = new Image()
        // 解码失败也照样挂上，交给浏览器显示错误占位，比一直空着更可诊断。
        await decodeImage(loader, url)
        if (token !== displayToken) {
            return
        }
        displayUrl.value = url
        imageLoaded.value = true
    }

    /**
     * 本地大图：先上大图，再无缝替换为原图。
     *
     * 与原图并行解码，谁先完成谁先上屏；原图先完成时直接跳过过渡，
     * 避免为了展示大图拖慢正常图片。大图失败时自动等待原图或保留原图错误。
     *
     * @param largeUrl 大图地址
     * @param originalUrl 原图地址
     * @returns 无
     */
    async function showStagedImage(largeUrl: string, originalUrl: string): Promise<void> {
        const token = (displayToken += 1)
        cancelDecode()
        imageLoaded.value = false
        const largeLoader = new Image()
        const originalLoader = new Image()
        const largeTask = decodeImage(largeLoader, largeUrl)
        const originalTask = decodeImage(originalLoader, originalUrl)
        const first = await Promise.race([
            largeTask.then((ok) => ({ kind: 'large' as const, ok })),
            originalTask.then((ok) => ({ kind: 'original' as const, ok })),
        ])
        if (token !== displayToken) {
            return
        }
        if (first.kind === 'original' && first.ok) {
            largeLoader.src = ''
            displayUrl.value = originalUrl
            imageLoaded.value = true
            return
        }
        if (first.kind === 'large' && first.ok) {
            displayUrl.value = largeUrl
            imageLoaded.value = true
            const originalOk = await originalTask
            if (token !== displayToken) {
                return
            }
            if (originalOk) {
                displayUrl.value = originalUrl
                imageLoaded.value = true
            }
            return
        }
        const [largeOk, originalOk] = await Promise.all([largeTask, originalTask])
        if (token !== displayToken) {
            return
        }
        if (largeOk) {
            displayUrl.value = largeUrl
            imageLoaded.value = true
        }
        if (originalOk || !largeOk) {
            displayUrl.value = originalUrl
            imageLoaded.value = true
        }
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
        // 只预取中图：大图在原图解码前按需加载，翻页时预取避免抢占大档生成槽位。
        for (const offset of [1, -1]) {
            const neighbor = items[index + offset]
            const url = neighbor
                ? (pickThumbUrl(neighbor, thumbMediumSize) ?? neighbor.thumbUrl)
                : null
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
            // 没有签名原图时退回大图或中图，至少能看清这一页。
            const asset = options.current()
            if (!asset) {
                void showImage(null)
                return
            }
            const stages = resolveLocalImageStages(asset)
            const needsLargeStage =
                asset.kind !== 'video' &&
                stages.original !== null &&
                stages.large !== null &&
                (asset.previewUrl !== null || Math.max(asset.width, asset.height) > thumbLargeSize)
            if (needsLargeStage && stages.large !== null && stages.original !== null) {
                void showStagedImage(stages.large, stages.original)
            } else {
                void showImage(stages.original ?? stages.large ?? stages.medium)
            }
            prefetchNeighbors()
        },
        { immediate: true },
    )

    // 长会话/频繁开关查看器时释放仍在解码的大图引用，避免离屏 Image 持续占用内存。
    onScopeDispose(() => {
        displayToken += 1
        cancelDecode()
    })

    return { displayUrl, imageLoaded, showImage, onImageLoad }
}
