import {
    app,
    BrowserWindow,
    clipboard,
    ClipboardItem,
    dialog,
    ipcMain,
    nativeImage,
    session,
    shell,
} from 'electron'
import {
    buildProxyUrl,
    normalizeExternalUrl,
    windowIpcChannels,
    windowIpcPayloads,
} from '@picturex/contracts'
import type { NetworkSettings } from '@picturex/contracts'
import { verifyFileUrl } from '@picturex/contracts/signing'
import { copyFile, writeFile } from 'node:fs/promises'
import { parseSaveBytesRequest, parseSaveMediaRequest, type SaveFilter } from '../lib/save-as'
import { applyStandaloneViewerAssociation } from '@picturex/plugin-viewer'
import { resolveCachedImage } from '../protocols/cache'
import type { MainIpcContext } from './context'

/**
 * 读取整个应用的实时占用：CPU 百分比与工作集内存。
 *
 * 统计面板按秒轮询，这里把各进程（主进程、渲染进程、引擎）累加成总量。
 *
 * @returns CPU 百分比与内存 MB
 */
function readAppMetrics(): { cpuPercent: number; memoryMb: number } {
    const metrics = app.getAppMetrics()
    let cpu = 0
    let memoryKb = 0
    for (const metric of metrics) {
        cpu += metric.cpu?.percentCPUUsage ?? 0
        memoryKb += metric.memory?.workingSetSize ?? 0
    }
    return {
        cpuPercent: Math.round(cpu * 10) / 10,
        memoryMb: Math.round(memoryKb / 1024),
    }
}

/**
 * 按设置应用会话代理。
 *
 * 应用层只有「更新」模块与主进程同会话，其余模块由引擎按设置自行应用。
 *
 * @param settings 网络代理选项
 * @returns 无
 */
export function applySessionProxy(settings: NetworkSettings): void {
    const useProxy =
        settings.proxyMode !== 'none' &&
        (settings.proxyScope === 'all' || settings.proxyModules.updates)
    if (!useProxy) {
        void session.defaultSession.setProxy({ mode: 'direct' })
        return
    }
    if (settings.proxyMode === 'system') {
        void session.defaultSession.setProxy({ mode: 'system' })
        return
    }
    const proxy = buildProxyUrl(settings)
    if (proxy.length === 0) {
        void session.defaultSession.setProxy({ mode: 'system' })
        return
    }
    void session.defaultSession.setProxy({ proxyRules: proxy })
}

/**
 * 同步开机自启动状态；仅 Windows 与 macOS 支持。
 *
 * @param openAtLogin 是否登录后启动
 * @returns 无
 */
export function applyLoginItem(openAtLogin: boolean): void {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
        return
    }
    app.setLoginItemSettings({ openAtLogin })
}

/**
 * 把签名媒体地址解析为真实文件路径。
 *
 * 相册资产走 pxasset 协议解析（内含越界校验），外部文件走 pxfile 签名校验。
 *
 * @param context 主进程实时依赖
 * @param url 签名地址
 * @returns 真实路径；非法地址返回 null
 */
async function resolveSignedMediaPath(
    context: MainIpcContext,
    url: string,
): Promise<string | null> {
    const fromMedia = await context.mediaProtocol?.resolveMediaPath(url)
    if (fromMedia) {
        return fromMedia
    }
    return verifyFileUrl(context.mediaSecret, url)
}

/**
 * 弹出系统保存对话框。
 *
 * @param context 主进程实时依赖
 * @param event IPC 事件，用于定位所属窗口
 * @param suggestedName 默认文件名
 * @param filters 文件类型过滤器
 * @returns 目标绝对路径；用户取消返回 null
 */
async function askSavePath(
    context: MainIpcContext,
    event: Electron.IpcMainInvokeEvent,
    suggestedName: string,
    filters: SaveFilter[],
): Promise<string | null> {
    const window = context.windowFrom(event)
    const options: Electron.SaveDialogOptions = {
        title: 'Save as',
        defaultPath: suggestedName,
        filters: filters.length > 0 ? filters : undefined,
    }
    const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options)
    return result.canceled ? null : (result.filePath ?? null)
}

/**
 * 注册应用级 IPC：外观、网络、窗口行为、数据目录、指标、外链与文件保存。
 *
 * @param context 主进程实时依赖
 * @returns 无
 */
export function registerAppIpc(context: MainIpcContext): void {
    ipcMain.handle(windowIpcChannels.appApplyAppearance, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const appearance =
            windowIpcPayloads[windowIpcChannels.appApplyAppearance].safeParse(payload)
        if (!appearance.success) {
            throw new Error('外观选项非法')
        }
        context.setFollowSystemScale(appearance.data.followSystemScale)
        const advancedVisuals = appearance.data.advancedVisuals
        for (const window of BrowserWindow.getAllWindows()) {
            context.applyWindowScale(window, true)
            // 查看器是整块媒体舞台：套上系统材质会变成一张透明磨砂片，
            // 画面与工具栏一起被材质盖住，因此永远保持窗口自身不透明。
            if (typeof advancedVisuals === 'boolean' && !context.isViewerWindow(window.id)) {
                context.applyWindowMaterial(window, advancedVisuals)
            }
        }
    })

    ipcMain.handle(windowIpcChannels.appApplyLanguage, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appApplyLanguage].safeParse(payload)
        if (!parsed.success) {
            throw new Error('界面语言非法')
        }
        context.applyMenuLanguage(parsed.data.language)
    })

    ipcMain.handle(windowIpcChannels.appApplyNetwork, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appApplyNetwork].safeParse(payload)
        if (!parsed.success) {
            throw new Error('网络设置非法')
        }
        applySessionProxy(parsed.data)
    })

    ipcMain.handle(windowIpcChannels.appApplyWindow, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appApplyWindow].safeParse(payload)
        if (!parsed.success) {
            throw new Error('窗口设置非法')
        }
        context.setCloseToTray(parsed.data.closeToTray)
        applyLoginItem(parsed.data.launchAtLogin)
    })

    ipcMain.handle(windowIpcChannels.appApplyExtensions, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appApplyExtensions].safeParse(payload)
        if (!parsed.success) {
            throw new Error('扩展设置非法')
        }
        applyStandaloneViewerAssociation(parsed.data.standaloneViewer, context.log)
    })

    ipcMain.handle(windowIpcChannels.appOpenDataDir, async (event) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        await shell.openPath(context.resolveEngineDataDir())
    })

    ipcMain.handle(windowIpcChannels.appGetMetrics, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        return readAppMetrics()
    })

    ipcMain.handle(windowIpcChannels.appOpenExternal, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        // 只放行白名单主机的 https 地址，避免渲染层被注入后打开任意站点；
        // 白名单与 Web 端共用 {@link normalizeExternalUrl}，两端不会漂移。
        const url = normalizeExternalUrl(typeof payload === 'string' ? payload : '')
        if (url === null) {
            throw new Error('链接非法')
        }
        await shell.openExternal(url)
    })

    ipcMain.handle(windowIpcChannels.appCopyImage, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        /*
         * 三种入参：相册资产走 pxasset://，Pixiv 等插件的缓存图走 pxcache://，
         * 只有本机缩略图时渲染层给的是 data: base64。签名校验与路径守卫都在协议层完成，
         * 这里只负责拿到可解码的图片内容。
         */
        const url = typeof payload === 'string' ? payload : ''
        let image = null
        if (url.startsWith('pxasset:')) {
            const path = (await context.mediaProtocol?.resolveMediaPath(url)) ?? null
            image = path === null ? null : nativeImage.createFromPath(path)
        } else if (url.startsWith('pxcache:')) {
            const cached = await resolveCachedImage(
                context.resolveEngineDataDir(),
                context.mediaSecret,
                url,
            )
            // 资料 pack 里的条目只能拿到字节，单文件走路径解码。
            image =
                cached === null
                    ? null
                    : cached.path === undefined
                      ? nativeImage.createFromBuffer(cached.bytes)
                      : nativeImage.createFromPath(cached.path)
        } else if (url.startsWith('data:image/') && url.includes(',')) {
            image = nativeImage.createFromBuffer(
                Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'),
            )
        } else {
            throw new Error('媒体地址非法')
        }
        if (image === null || image.isEmpty()) {
            // 视频与损坏文件都会解码失败，交给渲染层提示失败原因。
            throw new Error('无法解码该图片')
        }
        // 剪贴板只接受 ClipboardItem，统一转成 PNG 再写入，避免平台差异。
        const png = image.toPNG()
        if (png.length === 0) {
            throw new Error('无法解码该图片')
        }
        const item = new ClipboardItem({
            'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }),
        })
        await clipboard.write([item])
    })

    /** 另存为：把签名媒体地址指向的真实文件复制到用户选定位置。 */
    ipcMain.handle(windowIpcChannels.appSaveMediaAs, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const request = parseSaveMediaRequest(payload)
        if (!request) {
            throw new Error('另存为参数非法')
        }
        const sourcePath = await resolveSignedMediaPath(context, request.sourceUrl)
        if (!sourcePath) {
            throw new Error('媒体地址非法')
        }
        const target = await askSavePath(context, event, request.suggestedName, request.filters)
        if (!target) {
            return null
        }
        await copyFile(sourcePath, target)
        return { path: target }
    })

    /** 写出编辑结果：目标路径一律由系统保存对话框决定，渲染层不得指定。 */
    ipcMain.handle(windowIpcChannels.appSaveBytes, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        const request = parseSaveBytesRequest(payload)
        if (!request) {
            throw new Error('保存内容非法')
        }
        const target = await askSavePath(context, event, request.suggestedName, request.filters)
        if (!target) {
            return null
        }
        await writeFile(target, request.bytes)
        return { path: target }
    })
}
