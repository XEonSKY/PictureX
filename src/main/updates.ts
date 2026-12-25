import { app, BrowserWindow, session } from 'electron'
import { basename } from 'node:path'
import { mainLogger } from './util/logger'
import { autoUpdater } from 'electron-updater'
import { digestUpdatePackage, packageMatchesMetadata } from './util/update-package'
import { detectCurrentAppSignature, installPrivateTrustVerifier } from './util/update-signature'
import { downloadUpdateResumable } from './util/update-download'
import type { UpdateStatus } from '../renderer/contracts'

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 当前更新通道来源；由主进程注入设置读取器。 */
let channelSetting: () => UpdateChannelSetting = () => 'stable'

/** 自动更新开关来源；关闭后只保留手动检查，默认开启。 */
let autoUpdateSetting: () => boolean = () => true

/** 可被续传下载器替换的 electron-updater 执行器最小形状。 */
interface UpdaterHttpExecutor {
    download?: (
        url: unknown,
        destination: string,
        options: {
            readonly headers?: Record<string, string>
            readonly cancellationToken: {
                readonly cancelled: boolean
                onCancel(handler: () => void): void
                createPromise<T>(
                    callback: (
                        resolve: (value: T | PromiseLike<T>) => void,
                        reject: (error: Error) => void,
                        onCancel: (handler: () => void) => void,
                    ) => void,
                ): Promise<T>
            }
            readonly sha512?: string
            readonly sha2?: string
            readonly onProgress?: (progress: {
                readonly total: number
                readonly delta: number
                readonly transferred: number
                readonly percent: number
                readonly bytesPerSecond: number
            }) => void
        },
    ) => Promise<string>
}

/** electron-updater 内部字段的最小访问接口，用于修复 GitHub 预发行跨阶段选择。 */
interface UpdaterInternals {
    currentVersion?: { prerelease?: unknown[] }
    clientPromise?: Promise<PrereleaseProviderLike> | null
    configOnDisk?: { value?: Promise<Record<string, unknown>> }
    httpExecutor?: UpdaterHttpExecutor
}

/** GitHub provider 的最小形状。 */
interface PrereleaseProviderLike {
    __pixivPrereleasePatched?: boolean
    getLatestVersion?: () => Promise<unknown>
}

/** 是否已安装可续传下载器。 */
let resumableDownloaderInstalled = false

/** 更新通道设置值。 */
export type UpdateChannelSetting = 'stable' | 'prerelease'

/** 自动更新策略需要触及的最小接口。 */
export interface UpdatePolicyTarget {
    /** 是否允许安装比当前版本更旧的安装包 */
    allowDowngrade: boolean
    /** 是否允许预发行版（版本号带 -rc/-beta） */
    allowPrerelease?: boolean
}

/**
 * 发布者代码签名是否已可用。
 *
 * 当前应用带真实证书或自签私有证书时，Windows 更新会校验更新包签名；未配置
 * 发布者签名时安装包的信任链只有一层：更新元数据（latest.yml）里的 SHA-512
 * 与体积必须和下载到的文件完全一致。签名缺失不影响自动下载与安装，界面会把
 * 「仅摘要校验」如实标出。
 */
let updateSignatureConfigured = false

const status: UpdateStatus = {
    phase: app.isPackaged ? 'idle' : 'unsupported',
    currentVersion: app.getVersion(),
    channel: statusChannel(),
    supported: app.isPackaged,
    version: null,
    percent: null,
    checkedAt: null,
    error: null,
    releaseUrl: null,
    packageSize: null,
    packageSha512: null,
    signatureVerified: false,
}

const statusListeners = new Set<(status: UpdateStatus) => void>()

let timer: ReturnType<typeof setInterval> | null = null
let checking = false
/** 最近一次下载完成、已通过摘要校验的版本；安装只认这个版本。 */
let verifiedVersion: string | null = null
/** 最近一次摘要校验失败、尚未被下一次下载覆盖的版本。 */
let verificationFailedVersion: string | null = null

/**
 * 计算实际生效的通道。
 *
 * 设置优先；但当前安装的本身就是预发行版时，即使设置还是默认的 stable，
 * 也按预发行版处理——否则 beta 用户永远收不到下一个 beta。
 *
 * @returns 生效通道
 */
export function effectiveChannelOf(
    version: string,
    setting: UpdateChannelSetting,
): UpdateChannelSetting {
    if (setting === 'prerelease') {
        return 'prerelease'
    }
    return version.includes('-') ? 'prerelease' : 'stable'
}

/**
 * 读取当前安装版本实际生效的通道。
 *
 * @returns 生效通道
 */
function effectiveChannel(): UpdateChannelSetting {
    return effectiveChannelOf(app.getVersion(), channelSetting())
}

/**
 * 把生效通道映射成状态里的通道。
 * @returns 预发行版返回 pre，正式版返回 latest
 */
function statusChannel(): 'latest' | 'pre' {
    return effectiveChannel() === 'prerelease' ? 'pre' : 'latest'
}

/**
 * 广播更新状态。
 * @param patch 状态增量
 * @returns 无
 */
function publish(patch: Partial<UpdateStatus>): void {
    Object.assign(status, patch)
    const snapshot = { ...status }

    for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
            window.webContents.send('updates:status', snapshot)
        }
    }

    for (const listener of statusListeners) {
        try {
            listener(snapshot)
        } catch {
            // 单个监听器异常不能影响更新流程
        }
    }
}

/**
 * 从更新元数据里取安装包的 HTTPS 下载地址。
 *
 * @param files 元数据中的文件列表
 * @returns 下载地址；没有合法 https 地址时返回 null
 */
function releaseUrlOf(files: readonly { readonly url?: unknown }[] | undefined): string | null {
    for (const file of files ?? []) {
        const url = typeof file.url === 'string' ? file.url : ''
        if (url.startsWith('https://')) {
            return url
        }
    }
    return null
}

/**
 * 从更新元数据的文件列表中选出当前平台对应的安装包条目。
 *
 * 多文件元数据（多平台/多资产）时不能固定取 `files[0]`，否则下载中展示的体积/摘要
 * 可能对应另一个文件；按当前平台的安装包后缀匹配，无法唯一确定时返回 undefined。
 *
 * @param files 元数据中的文件列表
 * @returns 匹配的条目；无法确定时返回 undefined
 */
function targetPackageOf(
    files: readonly { readonly url?: unknown }[] | undefined,
): { readonly url?: unknown; readonly size?: unknown; readonly sha512?: unknown } | undefined {
    const list = files ?? []
    if (list.length === 0) {
        return undefined
    }
    const suffix =
        process.platform === 'win32' ? '.exe' : process.platform === 'darwin' ? '.dmg' : '.appimage'
    const matched = list.find(
        (entry) =>
            typeof entry.url === 'string' && basename(entry.url).toLowerCase().endsWith(suffix),
    )
    return matched ?? (list.length === 1 ? list[0] : undefined)
}

/**
 * 安装已下载的更新。
 *
 * 安装会关闭并重启应用：用户点「立即安装」时走这里，退出应用时由
 * electron-updater 的 autoInstallOnAppQuit 触发同一条路径。
 *
 * @returns 无
 */
function installReadyUpdate(): void {
    autoUpdater.quitAndInstall()
}

/**
 * 用可断点续传、多线程分片的下载器替换 electron-updater 的整包下载实现。
 *
 * 续传状态保存在更新缓存目录的 `resume/` 下，不会随 pending 临时目录清理丢失；
 * 下载使用与 electron-updater 相同的独立会话，沿用既有代理与 HTTPS 配置。
 *
 * @returns 无
 */
function installResumableDownloader(): void {
    if (resumableDownloaderInstalled) {
        return
    }
    const executor = (autoUpdater as unknown as UpdaterInternals).httpExecutor
    if (executor === undefined || typeof executor.download !== 'function') {
        return
    }
    executor.download = (url, destination, options) => {
        const updaterSession =
            typeof session?.fromPartition === 'function'
                ? session.fromPartition('electron-updater', { cache: false })
                : null
        const fetchImpl = updaterSession
            ? (input: string, init?: RequestInit): Promise<Response> =>
                  Promise.resolve(updaterSession.fetch(input, init as never) as unknown as Response)
            : (input: string, init?: RequestInit): Promise<Response> => fetch(input, init)
        return downloadUpdateResumable(String(url), destination, options, { fetch: fetchImpl })
    }
    resumableDownloaderInstalled = true
}

/**
 * 修复 electron-updater GitHubProvider 的预发行通道选择。
 *
 * electron-updater 在预发行版上会把当前版本号里的阶段（alpha/beta/rc）当作独立频道：
 * beta 版本只看 beta/alpha，rc 被当成自定义频道直接跳过，因此 beta 用户永远发现不了 rc，
 * rc 用户也发现不了新 beta/stable。这里仅在预发行通道下：
 * 1. 临时清空当前版本的 prerelease 标记，让 provider 从 GitHub Atom feed 的第一条（最新）开始；
 * 2. getLatestVersion 返回后立即恢复真实版本，后续语义版本比较仍按真实版本判断升降级。
 *
 * @returns 无
 */
async function preparePrereleaseProvider(): Promise<void> {
    if (statusChannel() !== 'pre') {
        return
    }
    const internals = autoUpdater as unknown as UpdaterInternals
    const configPromise = internals.configOnDisk?.value
    if (configPromise === undefined) {
        return
    }
    let config: Record<string, unknown>
    try {
        config = await configPromise
    } catch (error) {
        mainLogger.warn(
            `[update] failed to read app-update.yml: ${error instanceof Error ? error.message : String(error)}`,
        )
        return
    }
    if (config['provider'] !== 'github') {
        return
    }
    try {
        // 用配置对象重建 provider，确保后续 check 不会复用旧通道选择结果。
        autoUpdater.setFeedURL(config as never)
    } catch (error) {
        mainLogger.warn(
            `[update] failed to configure prerelease provider: ${error instanceof Error ? error.message : String(error)}`,
        )
        return
    }
    const clientPromise = internals.clientPromise
    if (clientPromise === undefined || clientPromise === null) {
        return
    }
    const provider = await clientPromise
    if (
        provider.__pixivPrereleasePatched === true ||
        typeof provider.getLatestVersion !== 'function'
    ) {
        return
    }
    const original = provider.getLatestVersion.bind(provider)
    provider.__pixivPrereleasePatched = true
    provider.getLatestVersion = async () => {
        const currentVersion = internals.currentVersion
        const savedPrerelease = currentVersion?.prerelease
        const hadPrerelease = Array.isArray(savedPrerelease) && savedPrerelease.length > 0
        if (hadPrerelease && currentVersion !== undefined && savedPrerelease !== undefined) {
            currentVersion.prerelease = []
        }
        try {
            return await original()
        } finally {
            if (hadPrerelease && currentVersion !== undefined && savedPrerelease !== undefined) {
                currentVersion.prerelease = savedPrerelease
            }
        }
    }
}

/**
 * 应用运行期更新策略。
 *
 * 更新源同样由构建期的 app-update.yml 承载（GitHub Releases 的 owner/repo），
 * 运行期不再改写地址；发布者名称与安装包签名校验也随包写入。
 * verifyUpdateCodeSignature 在 electron-updater 里是
 * (publishers, file) => Promise<string | null> 函数，写入布尔值会让安装在调用时抛 TypeError。
 *
 * @param updater 自动更新器实例
 * @returns 无
 */
export function applyUpdatePolicy(updater: UpdatePolicyTarget): void {
    updater.allowDowngrade = false
    // 通道由设置决定：预发行版通道同时接受 rc/beta，正式版通道只收正式版。
    updater.allowPrerelease = statusChannel() === 'pre'
}

/**
 * 启动自动更新：安装版启动即检查。
 *
 * 查到新版本即后台自动下载，下载完成后按更新元数据校验摘要与体积；
 * 校验通过的包在用户确认或退出应用时安装。未配置发布者签名只影响信任说明。
 *
 * @returns 无
 */
export function setupAutoUpdates(
    options: {
        /** 读取设置里的更新通道 */
        channel?: () => UpdateChannelSetting
        /** 读取设置里的自动更新开关 */
        autoUpdate?: () => boolean
    } = {},
): void {
    if (options.channel) {
        channelSetting = options.channel
    }
    if (options.autoUpdate) {
        autoUpdateSetting = options.autoUpdate
    }
    publish({ channel: statusChannel() })
    if (!app.isPackaged) {
        publish({ phase: 'unsupported', supported: false })
        return
    }

    // 查到新版本即后台下载；下载完成后先做摘要校验，通过才允许安装。
    autoUpdater.autoDownload = true
    // 已下载并校验通过的更新在退出应用时安装，用户不必停在设置页等待。
    // 校验失败时会在 update-downloaded 里立刻把这一项关掉，避免装上坏包。
    autoUpdater.autoInstallOnAppQuit = true
    // 走整包下载并交给可续传多线程下载器；差量下载无法跨进程续传。
    autoUpdater.disableDifferentialDownload = true
    installResumableDownloader()
    applyUpdatePolicy(autoUpdater)
    // 自签私有签名：把更新包的签名固定到当前应用自身的证书，不要求系统信任根证书。
    // 当前应用未签名或非 Windows 时不会安装，保持既有摘要校验路径。
    const { installed } = installPrivateTrustVerifier(autoUpdater)
    if (installed) {
        void detectCurrentAppSignature()
            .then((configured) => {
                if (!configured) {
                    return
                }
                updateSignatureConfigured = true
                publish({ signatureVerified: true })
            })
            .catch((error: unknown) => {
                mainLogger.warn(
                    `[update] signature trust detection failed: ${error instanceof Error ? error.message : String(error)}`,
                )
            })
    }

    autoUpdater.on('error', (error: Error) => {
        mainLogger.error(`[update] ${error.message}`)
        publish({ phase: 'error', error: error.message, percent: null })
    })

    autoUpdater.on('update-available', (info: UpdateStatusInfo) => {
        mainLogger.info(`[update] available ${info.version}`)
        verificationFailedVersion = null
        const target = targetPackageOf(info.files)
        publish({
            phase: 'downloading',
            version: info.version,
            percent: 0,
            error: null,
            releaseUrl: releaseUrlOf(info.files),
            packageSize: typeof target?.size === 'number' ? target.size : null,
            packageSha512: typeof target?.sha512 === 'string' ? target.sha512.toLowerCase() : null,
            signatureVerified: updateSignatureConfigured,
        })
    })

    autoUpdater.on('download-progress', (progress: { percent: number }) => {
        publish({
            phase: 'downloading',
            percent: Number.isFinite(progress.percent)
                ? Math.min(100, Math.round(progress.percent))
                : null,
        })
    })

    autoUpdater.on('update-not-available', (info: UpdateStatusInfo) => {
        publish({
            phase: 'up-to-date',
            version: info.version,
            percent: null,
            error: null,
            checkedAt: new Date().toISOString(),
        })
    })

    autoUpdater.on('update-downloaded', (info: UpdateStatusInfo) => {
        verifiedVersion = null
        verificationFailedVersion = null
        // 下载完成先进入校验中：校验通过前不能发布 ready，避免界面出现可安装假象。
        publish({
            phase: 'verifying',
            version: info.version,
            percent: 100,
            error: null,
            checkedAt: new Date().toISOString(),
            signatureVerified: updateSignatureConfigured,
        })
        void verifyDownloadedPackage(info).then((ok) => {
            // 校验期间可能已开始新一轮下载/检查：只结算仍是本次版本的状态。
            if (status.phase !== 'verifying' || status.version !== info.version) {
                return
            }
            if (!ok) {
                // 校验不过就不能装：连同「退出时安装」一起关掉，再置为错误态说明原因。
                autoUpdater.autoInstallOnAppQuit = false
                verificationFailedVersion = info.version
                publish({
                    phase: 'error',
                    error: '更新包校验失败，已取消安装，请重新检查更新',
                    signatureVerified: false,
                    packageSha512: null,
                })
                return
            }
            verifiedVersion = info.version
            // 之前失败的下载可能把退出安装关掉了，校验通过后恢复。
            autoUpdater.autoInstallOnAppQuit = true
            publish({ phase: 'ready', error: null })
        })
    })

    if (autoUpdateSetting()) {
        void checkForUpdates(false)
    }
    timer = setInterval(() => {
        if (autoUpdateSetting()) {
            void checkForUpdates(false)
        }
    }, CHECK_INTERVAL_MS)
    timer.unref()
}

/**
 * 设置页切换自动更新或预发行通道后通知更新模块。
 *
 * 自动更新开启时立即重新检查；仅切换通道时也会刷新策略并发布新状态。
 *
 * @returns 无
 */
export function notifyUpdateSettingsChanged(): void {
    publish({ channel: statusChannel() })
    applyUpdatePolicy(autoUpdater)
    if (autoUpdateSetting()) {
        void checkForUpdates(false)
    }
}

/** electron-updater 传给事件回调的更新信息，只取这里用到的字段。 */
type UpdateStatusInfo = {
    readonly version: string
    readonly files?: readonly {
        readonly url?: unknown
        readonly size?: unknown
        readonly sha512?: unknown
    }[]
    readonly downloadedFile?: unknown
}

/**
 * 校验已下载的安装包：摘要与体积必须与更新元数据完全一致。
 *
 * electron-updater 在下载阶段已比对一次，这里在安装前再算一遍，
 * 防止下载完成到用户点安装之间文件被替换。
 *
 * @param info 下载完成的更新信息
 * @returns 是否通过校验
 */
async function verifyDownloadedPackage(info: UpdateStatusInfo): Promise<boolean> {
    const file = typeof info.downloadedFile === 'string' ? info.downloadedFile : ''
    if (file === '') {
        mainLogger.error('[update] downloaded package path missing, install disabled')
        return false
    }
    try {
        const actual = await digestUpdatePackage(file)
        const files = info.files ?? []
        const name = basename(file)
        // 多文件元数据（多平台/多资产）时按下载文件名匹配对应条目，找不到只在单文件时回退。
        const metadata =
            files.find((entry) => typeof entry.url === 'string' && basename(entry.url) === name) ??
            (files.length === 1 ? files[0] : undefined)
        if (metadata === undefined || !packageMatchesMetadata(metadata, actual)) {
            mainLogger.error('[update] package digest mismatch, install disabled')
            return false
        }
        publish({ packageSize: actual.size, packageSha512: actual.sha512 })
        return true
    } catch (error) {
        mainLogger.error(
            `[update] package digest failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return false
    }
}

/**
 * 停止周期性更新检查。
 * @returns 无
 */
export function stopAutoUpdates(): void {
    if (timer) {
        clearInterval(timer)
        timer = null
    }
}

/**
 * 检查更新。
 * @param manual 是否手动触发
 * @returns 无
 */
async function checkForUpdates(manual: boolean): Promise<void> {
    if (!app.isPackaged) {
        publish({ phase: 'unsupported', supported: false })
        return
    }
    // 自动检查受「自动更新」开关控制；手动点击检查始终可用。
    if (!manual && !autoUpdateSetting()) {
        return
    }

    // 定时/手动检查前都重新读取通道设置并应用策略：设置页切换通道后无需再手动点检查。
    publish({ channel: statusChannel() })
    applyUpdatePolicy(autoUpdater)
    if (checking) {
        return
    }
    // 下载中不重复检查：electron-updater 同一时刻只能挂一个下载。
    if (status.phase === 'downloading' || status.phase === 'verifying') {
        return
    }

    checking = true
    publish({ phase: 'checking', error: null, percent: null })

    try {
        await preparePrereleaseProvider()
        const result = await autoUpdater.checkForUpdates()
        mainLogger.info(`[update] checked ${result?.updateInfo.version ?? 'no update'}`)
        publish({ checkedAt: new Date().toISOString() })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        mainLogger.error(`[update] check failed: ${message}`)
        publish({
            phase: 'error',
            error: message,
            percent: null,
            checkedAt: new Date().toISOString(),
        })
    } finally {
        checking = false
    }
}

/**
 * 读取当前更新状态。
 * @returns 更新状态快照
 */
export function getUpdateStatus(): UpdateStatus {
    return { ...status }
}

/**
 * 供设置页调用的检查更新。
 * @returns 检查后的状态
 */
export async function checkForUpdatesForUi(): Promise<UpdateStatus> {
    // 设置页刚切过通道时立即生效，不必等下一轮定时检查。
    publish({ channel: statusChannel() })
    applyUpdatePolicy(autoUpdater)
    // 设置页点击是手动检查：传 true 让失败时的提示分支可达（原先恒 false 成死代码，SEC-14）。
    await checkForUpdates(true)
    return getUpdateStatus()
}

/** 安装被拒绝的原因：校验中、校验失败或其他未就绪状态。 */
type UpdateInstallBlock = 'verifying' | 'failed' | 'not-ready'

/** 尝试安装的结果。 */
export interface UpdateInstallResult {
    /** 是否已触发退出并安装 */
    readonly started: boolean
    /** 未触发时的原因；成功时为 null */
    readonly block: UpdateInstallBlock | null
}

/**
 * 尝试安装已下载的更新并返回未触发原因。
 *
 * 校验仍进行中时返回 `verifying`，校验失败返回 `failed`，供界面给出不同提示。
 *
 * @returns 安装结果
 */
export function tryInstallDownloadedUpdate(): UpdateInstallResult {
    if (status.phase === 'verifying') {
        return { started: false, block: 'verifying' }
    }
    if (verificationFailedVersion !== null && status.phase === 'error') {
        return { started: false, block: 'failed' }
    }
    if (
        status.phase !== 'ready' ||
        verifiedVersion === null ||
        verifiedVersion !== status.version
    ) {
        return { started: false, block: 'not-ready' }
    }
    installReadyUpdate()
    return { started: true, block: null }
}

/**
 * 安装已下载的更新。
 *
 * 安装前必须确认：阶段为 ready，且当前版本正是通过摘要校验的那一个。
 * 发布者签名缺失不阻止安装——它只影响界面上的信任说明。
 *
 * @returns 是否触发安装
 */
export function installDownloadedUpdate(): boolean {
    return tryInstallDownloadedUpdate().started
}
