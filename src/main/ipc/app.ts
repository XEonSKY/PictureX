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
    AppError,
    buildProxyUrl,
    normalizeExternalUrl,
    windowIpcChannels,
    windowIpcPayloads,
} from '../../renderer/contracts'
import type { NetworkSettings } from '../../renderer/contracts'
import { verifyFileUrl } from '../../renderer/contracts/signing'
import { existsSync } from 'node:fs'
import { copyFile, writeFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { parseSaveBytesRequest, parseSaveMediaRequest, type SaveFilter } from '../util/save-as'
import { resolveCachedImage } from '../protocols/cache'
import { mainLogger } from '../util/logger'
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

/** 复制图片允许的 data URL 最大长度：32M 字符，对应约 24MB 原始字节。 */
const maxCopyImageDataUrlLength = 32 * 1024 * 1024

/** 指标推送间隔，毫秒。 */
const metricsIntervalMs = 1500

/** 每个订阅 webContents 的推送定时器；按 id 记录，停止或销毁时清理。 */
const metricsTimers = new Map<number, NodeJS.Timeout>()
/** 每个 webContents 当前的指标订阅数：同一窗口多个组件订阅时按引用计数，最后一个退订才停（SEC-18）。 */
const metricsSubscribers = new Map<number, number>()
/** 已挂过 destroyed 兜底清理的 webContents，避免重复 start 叠加 once 监听（SEC-18）。 */
const metricsDestroyHooked = new Set<number>()

/**
 * 向订阅方推送一次实时占用。
 *
 * @param contents 目标 webContents
 * @returns 无
 */
function pushMetrics(contents: Electron.WebContents): void {
    if (contents.isDestroyed()) {
        return
    }
    contents.send('app:metrics', readAppMetrics())
}

/**
 * 停止某个 webContents 的指标推送并清理定时器。
 *
 * @param contentsId 订阅方 id
 * @returns 无
 */
function stopMetricsPush(contentsId: number): void {
    const timer = metricsTimers.get(contentsId)
    if (timer) {
        clearInterval(timer)
        metricsTimers.delete(contentsId)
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
export async function applySessionProxy(settings: NetworkSettings): Promise<void> {
    const useProxy =
        settings.proxyMode !== 'none' &&
        (settings.proxyScope === 'all' || settings.proxyModules.updates)
    const targets = [session.defaultSession]
    // electron-updater 使用独立分区会话：自动更新/续传下载也必须沿用同一代理配置。
    if (typeof session.fromPartition === 'function') {
        const updaterSession = session.fromPartition('electron-updater', { cache: false })
        if (updaterSession !== session.defaultSession) {
            targets.push(updaterSession)
        }
    }
    const apply = async (proxyConfig: Electron.ProxyConfig): Promise<void> => {
        await Promise.all(targets.map((target) => target.setProxy(proxyConfig)))
    }
    if (!useProxy) {
        await apply({ mode: 'direct' })
        return
    }
    if (settings.proxyMode === 'system') {
        await apply({ mode: 'system' })
        return
    }
    const proxy = buildProxyUrl(settings)
    if (proxy.length === 0) {
        // 与引擎 resolveProxy 保持一致：手动代理地址为空时直连，不回退系统代理。
        await apply({ mode: 'direct' })
        return
    }
    await apply({ proxyRules: proxy })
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
    // 渲染进程 console 的单向转发：主进程按级别写入控制台与桌面日志，不回传任何界面状态。
    ipcMain.on(windowIpcChannels.appRendererLog, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            return
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appRendererLog].safeParse(payload)
        if (!parsed.success) {
            return
        }
        const message = `[renderer] ${parsed.data.message}`
        if (parsed.data.level === 'error') {
            mainLogger.error(message, undefined, 'renderer')
            return
        }
        if (parsed.data.level === 'warn') {
            mainLogger.warn(message, undefined, 'renderer')
            return
        }
        if (parsed.data.level === 'debug') {
            mainLogger.debug(message, undefined, 'renderer')
            return
        }
        mainLogger.info(message, undefined, 'renderer')
    })

    ipcMain.handle(windowIpcChannels.appApplyAppearance, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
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
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appApplyLanguage].safeParse(payload)
        if (!parsed.success) {
            throw new Error('界面语言非法')
        }
        context.applyMenuLanguage(parsed.data.language)
    })

    ipcMain.handle(windowIpcChannels.appApplyNetwork, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appApplyNetwork].safeParse(payload)
        if (!parsed.success) {
            throw new Error('网络设置非法')
        }
        await applySessionProxy(parsed.data)
    })

    ipcMain.handle(windowIpcChannels.appApplyWindow, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appApplyWindow].safeParse(payload)
        if (!parsed.success) {
            throw new Error('窗口设置非法')
        }
        context.setCloseToTray(parsed.data.closeToTray)
        applyLoginItem(parsed.data.launchAtLogin)
    })

    ipcMain.handle(windowIpcChannels.appOpenDataDir, async (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const failure = await shell.openPath(context.resolveEngineDataDir())
        if (failure.length > 0) {
            throw new AppError('UNAVAILABLE', `打开数据目录失败：${failure}`)
        }
    })

    ipcMain.handle(windowIpcChannels.appShowItemInFolder, (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.appShowItemInFolder].safeParse(payload)
        if (!parsed.success || !isAbsolute(parsed.data) || !existsSync(parsed.data)) {
            throw new AppError('NOT_FOUND', '文件不存在或路径非法')
        }
        shell.showItemInFolder(parsed.data)
    })

    ipcMain.handle(windowIpcChannels.appMetricsWatchStart, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const contents = event.sender
        // 同一窗口可被多个组件订阅：递增计数；仅首个订阅时起定时器与挂 destroyed 清理（SEC-18）。
        metricsSubscribers.set(contents.id, (metricsSubscribers.get(contents.id) ?? 0) + 1)
        if (!metricsDestroyHooked.has(contents.id)) {
            metricsDestroyHooked.add(contents.id)
            // 订阅方销毁时兜底清理，防止向已销毁 webContents 发送与定时器泄漏。
            contents.once('destroyed', () => {
                metricsSubscribers.delete(contents.id)
                metricsDestroyHooked.delete(contents.id)
                stopMetricsPush(contents.id)
            })
        }
        if (metricsTimers.has(contents.id)) {
            return
        }
        // 立即回一帧，渲染层不必等首个间隔；随后定时推送，仅在订阅期间运行。
        pushMetrics(contents)
        const timer = setInterval(() => pushMetrics(contents), metricsIntervalMs)
        timer.unref()
        metricsTimers.set(contents.id, timer)
    })

    ipcMain.handle(windowIpcChannels.appMetricsWatchStop, (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const id = event.sender.id
        const count = metricsSubscribers.get(id) ?? 0
        if (count > 1) {
            metricsSubscribers.set(id, count - 1)
            return
        }
        metricsSubscribers.delete(id)
        stopMetricsPush(id)
    })

    ipcMain.handle(windowIpcChannels.appOpenExternal, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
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
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        /*
         * 三种入参：相册资产走 pxasset://，Pixiv 等模块的缓存图走 pxcache://，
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
            // data URL 由渲染层传入：设置上限，避免一次构造几十 MB 的 Buffer 阻塞主进程。
            if (url.length > maxCopyImageDataUrlLength) {
                throw new Error('图片数据过大')
            }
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
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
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
        try {
            await copyFile(sourcePath, target)
        } catch (error) {
            throw new AppError(
                'UNAVAILABLE',
                `另存为失败：${error instanceof Error ? error.message : String(error)}`,
            )
        }
        return { path: target }
    })

    /** 写出编辑结果：目标路径一律由系统保存对话框决定，渲染层不得指定。 */
    ipcMain.handle(windowIpcChannels.appSaveBytes, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const request = parseSaveBytesRequest(payload)
        if (!request) {
            throw new Error('保存内容非法')
        }
        const target = await askSavePath(context, event, request.suggestedName, request.filters)
        if (!target) {
            return null
        }
        try {
            await writeFile(target, request.bytes)
        } catch (error) {
            throw new AppError(
                'UNAVAILABLE',
                `保存失败：${error instanceof Error ? error.message : String(error)}`,
            )
        }
        return { path: target }
    })
}
