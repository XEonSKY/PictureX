/**
 * 独立文件查看器的媒体状态：当前媒体、兄弟位置、拖入多文件的顺序列表、
 * 解码后换 src 防闪白，以及主进程状态拉取与兜底构造。
 */
import { computed, ref } from 'vue'
import type { OpenFileRequest, ViewerMedia, ViewerMediaState } from '../contracts'

/** 媒体状态组合式依赖。 */
export interface LocalViewerMediaOptions {
    /** 窗口参数（主进程状态不可用时兜底）。 */
    readonly file: () => OpenFileRequest
}

/** 视频扩展名，只在主进程状态不可用时用于兜底判断媒体类型。 */
const videoExtensions = new Set(['mp4', 'mov', 'webm', 'mkv'])
/** 换图令牌：慢解码返回时丢弃已过期的结果。 */
let loadToken = 0

/** 创建媒体状态组合式。 */
export function useLocalViewerMedia(options: LocalViewerMediaOptions) {
    /** 当前展示的媒体。 */
    const media = ref<ViewerMedia | null>(null)
    /** 当前媒体是否为视频。 */
    const isVideo = computed(() => media.value?.kind === 'video')
    /** 当前真正显示的图片地址：解码完成后才换，避免切换时闪白。 */
    const displayUrl = ref<string | null>(null)
    /** 图片是否已经画出过一帧；只在首次加载前透明。 */
    const imageLoaded = ref(false)
    /** 当前媒体在同目录兄弟列表中的位置。 */
    const siblingIndex = ref(0)
    const siblingCount = ref(1)
    /**
     * 一次拖入多个文件时，在渲染层维护的兄弟列表。
     *
     * 主进程的 openPaths 只取第一个文件、兄弟列表按目录重建；为了让「拖入多张」
     * 真正能在这些文件之间前后翻页，这里记住投放顺序，翻页时继续走同一个
     * openPaths API，只把目标换成列表里的下一个文件。
     */
    const droppedSiblings = ref<string[]>([])
    /** 拖入列表里的当前位置。 */
    const droppedIndex = ref(0)

    /** 位置标签；只有一张时隐藏。 */
    const siblingLabel = computed(() => {
        const dropped = droppedSiblings.value
        if (dropped.length > 1) {
            return String(droppedIndex.value + 1) + ' / ' + String(dropped.length)
        }
        return siblingCount.value > 1
            ? String(siblingIndex.value + 1) + ' / ' + String(siblingCount.value)
            : null
    })

    /** 背景铺底：图片用自身画面，视频没有可用帧时回落主题渐变。 */
    const backdropStyle = computed<Record<string, string>>(() => {
        const url = isVideo.value ? null : displayUrl.value
        return { backgroundImage: url ? 'url("' + url + '")' : 'none' }
    })

    /**
     * 换图：先解码再上屏。
     *
     * @param url 目标预览地址
     * @returns 无
     */
    async function showImage(url: string | null): Promise<void> {
        const token = (loadToken += 1)
        if (url === null) {
            displayUrl.value = null
            imageLoaded.value = false
            return
        }
        if (url === displayUrl.value) {
            return
        }
        try {
            const loader = new Image()
            loader.src = url
            await loader.decode()
        } catch {
            // 解码失败也照样挂上，由浏览器给出错误占位，比一直空着更可诊断。
        }
        if (token !== loadToken) {
            return
        }
        displayUrl.value = url
    }

    /** 用主进程状态覆盖本地媒体。 */
    function applyState(state: ViewerMediaState): void {
        siblingCount.value = Math.max(1, state.siblingCount)
        siblingIndex.value = Math.max(0, state.siblingIndex)
        const incoming = state.media
        if (!incoming) {
            return
        }
        if (media.value?.path === incoming.path && media.value?.url === incoming.url) {
            return
        }
        media.value = incoming
    }

    /** 主进程状态不可用时，用窗口参数构造兜底媒体。 */
    function applyFallback(): void {
        const file = options.file()
        if (file.path === '' || file.url === '') {
            return
        }
        const extension = file.name.split('.').at(-1)?.toLowerCase() ?? ''
        media.value = {
            path: file.path,
            url: file.url,
            name: file.name,
            kind: videoExtensions.has(extension) ? 'video' : 'image',
        }
    }

    /** 在同目录兄弟列表里前后翻页。 */
    async function stepMedia(delta: -1 | 1): Promise<void> {
        // 拖入多文件时按投放顺序翻页；列表到头即停，不跨回目录兄弟。
        const dropped = droppedSiblings.value
        if (dropped.length > 1) {
            const next = droppedIndex.value + delta
            const target = dropped[next]
            if (target === undefined) {
                return
            }
            try {
                const state = await window.picturex.viewer.openPaths([target])
                if (state) {
                    droppedIndex.value = next
                    applyState(state)
                }
            } catch {
                // 投放文件已不可读时保持当前画面。
            }
            return
        }
        try {
            const state = await window.picturex.viewer.step(delta)
            if (state) {
                applyState(state)
            }
        } catch {
            // 主进程未就绪或窗口正在关闭时保持当前画面。
        }
    }

    /** 拉取当前窗口的媒体状态。 */
    async function loadState(): Promise<void> {
        try {
            const state = await window.picturex.viewer.getState()
            if (state?.media) {
                applyState(state)
                return
            }
        } catch {
            // 主进程未就绪时继续走兜底，避免窗口空白。
        }
        applyFallback()
    }

    /** 处理拖拽投放：主进程用第一个文件替换当前媒体。 */
    async function onDropped(paths: string[]): Promise<void> {
        const first = paths[0]
        if (first === undefined) {
            return
        }
        // 多文件投放：先建立投放顺序的兄弟列表并跳到第一个；单文件投放清空列表，
        // 回到主进程按目录维护的兄弟列表。
        if (paths.length > 1) {
            droppedSiblings.value = [...paths]
            droppedIndex.value = 0
        } else {
            droppedSiblings.value = []
            droppedIndex.value = 0
        }
        try {
            const state = await window.picturex.viewer.openPaths([first])
            if (state) {
                applyState(state)
            }
        } catch {
            // 投放失败时保持当前媒体，不弹出额外提示。
        }
    }

    return {
        media,
        isVideo,
        displayUrl,
        imageLoaded,
        siblingIndex,
        siblingCount,
        droppedSiblings,
        droppedIndex,
        siblingLabel,
        backdropStyle,
        showImage,
        applyState,
        applyFallback,
        stepMedia,
        loadState,
        onDropped,
    }
}
