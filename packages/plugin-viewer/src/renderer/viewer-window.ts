import { ref, type Ref } from 'vue'
import type { ViewerMediaState } from '@picturex/contracts'

/**
 * 判断当前渲染进程是否运行在独立查看器窗口里。
 *
 * 应用主窗口与独立查看器窗口共用同一套渲染层：只有后者是自带标题栏的无边框窗口，
 * 才需要「最小化 / 最大化 / 关闭」三键。主窗口内的查看器与文件浮层若也渲染三键，
 * 就会出现「详情面板里冒出窗口按钮、点关闭把主窗口关掉」的怪现象。
 *
 * 判定取两路来源的并集：
 * 1. 地址栏的 `viewer=1` 标记（主进程创建窗口时写入）；
 * 2. 主进程的查看器窗口注册表（`viewer.getState()` 只对查看器窗口返回状态，其余返回 null）。
 *
 * 任一路命中即视为查看器窗口，地址栏参数缺失时三键也不会再消失。
 */

/** 独立查看器窗口的查询参数标记。 */
const standaloneFlag = 'viewer'

/**
 * 读取窗口形态。
 *
 * 地址栏在窗口生命周期内不变，因此在模块加载时判定一次即可。
 *
 * @returns 独立查看器窗口时为 true
 */
function detectStandaloneViewer(): boolean {
    if (typeof window === 'undefined') {
        return false
    }
    return new URLSearchParams(window.location.search).get(standaloneFlag) === '1'
}

/** 当前是否为独立查看器窗口（仅按地址栏判定）。 */
const standaloneViewerWindow: boolean = detectStandaloneViewer()

/** 主进程注册表已确认本窗口是查看器窗口；确认后不再重复询问。 */
let registryConfirmed = false

/** 在途的注册表询问；并发挂载的组件共用同一次请求。 */
let registryRequest: Promise<boolean> | null = null

/**
 * 读取主进程的查看器窗口媒体状态。
 *
 * @returns 查看器窗口的状态；主窗口或接口不可用时为 null
 */
async function readViewerMediaState(): Promise<ViewerMediaState | null> {
    try {
        return await window.picturex.viewer.getState()
    } catch {
        // 主进程未就绪或窗口正在销毁时按「不是查看器窗口」处理，下一轮再问。
        return null
    }
}

/**
 * 按主进程的窗口注册表判定当前窗口形态。
 *
 * 主进程只给独立查看器窗口登记媒体状态，主窗口与文件浮层一律拿到 null，
 * 因此「有状态且带媒体」即可确认本窗口就是查看器窗口。
 *
 * 只有成功命中才缓存；未命中时允许后续重新询问，避免早期竞态把结论固化成「不是」。
 *
 * @returns 属于独立查看器窗口时为 true
 */
function detectStandaloneViewerByRegistry(): Promise<boolean> {
    if (registryConfirmed) {
        return Promise.resolve(true)
    }
    if (registryRequest) {
        return registryRequest
    }
    if (typeof window === 'undefined' || !window.picturex?.viewer) {
        return Promise.resolve(false)
    }
    registryRequest = readViewerMediaState().then((state) => {
        registryRequest = null
        const result = state !== null && state.media !== null
        registryConfirmed = result
        return result
    })
    return registryRequest
}

/**
 * 组合式：合并地址栏与主进程注册表两个判定。
 *
 * @returns 是否为独立查看器窗口的响应式判定
 */
export function useStandaloneViewerWindow(): Ref<boolean> {
    const standalone = ref(standaloneViewerWindow)
    if (!standalone.value) {
        void detectStandaloneViewerByRegistry().then((result) => {
            standalone.value = result
        })
    }
    return standalone
}
