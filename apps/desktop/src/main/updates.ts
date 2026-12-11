import { app, BrowserWindow, dialog } from 'electron'
import { mainLogger } from './lib/logger'
import { autoUpdater } from 'electron-updater'
import { digestUpdatePackage, packageMatchesMetadata } from './lib/update-package'
import type { UpdateStatus } from '@picturex/contracts'

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 当前更新通道来源；由主进程注入设置读取器。 */
let channelSetting: () => UpdateChannelSetting = () => 'stable'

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
 * 目前既没有 Windows 代码签名证书，也没有 macOS 公证，安装包只能靠
 * 更新元数据（latest.yml）里的 SHA-512 与体积校验；两者都不满足时
 * 绝不进入安装流程，只把下载地址交给用户手动确认。
 */
const UPDATE_SIGNING_CONFIGURED = false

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
let manualCheck = false
/** 最近一次下载完成、已通过摘要校验的版本；安装只认这个版本。 */
let verifiedVersion: string | null = null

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
 * 安装已下载的更新。
 *
 * 安装会关闭并重启应用，因此只由渲染层自绘对话框在用户显式确认后调用；
 * 主进程不弹系统对话框，也不在退出时自动安装，且只允许安装通过摘要校验的版本。
 *
 * @returns 无
 */
function installReadyUpdate(): void {
    autoUpdater.quitAndInstall()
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
 * 已配置发布者签名时后台自动下载；未配置时只检查并给出下载入口，
 * 由用户在浏览器里确认下载与安装，避免未签名产物被静默执行。
 *
 * @returns 无
 */
export function setupAutoUpdates(
    options: {
        /** 读取设置里的更新通道 */
        channel?: () => UpdateChannelSetting
    } = {},
): void {
    if (options.channel) {
        channelSetting = options.channel
    }
    publish({ channel: statusChannel() })
    if (!app.isPackaged) {
        publish({ phase: 'unsupported', supported: false })
        return
    }

    autoUpdater.autoDownload = UPDATE_SIGNING_CONFIGURED
    // 安装会重启应用，必须由渲染层的自绘对话框在用户显式确认后触发；
    // 退出时自动安装会让「稍后」失效，因此固定关闭。
    autoUpdater.autoInstallOnAppQuit = false
    // blockmap 随发行包一起上传：允许 electron-updater 优先走差量下载。
    autoUpdater.disableDifferentialDownload = false
    applyUpdatePolicy(autoUpdater)

    autoUpdater.on('error', (error: Error) => {
        mainLogger.error(`[update] ${error.message}`)
        publish({ phase: 'error', error: error.message, percent: null })
    })

    autoUpdater.on('update-available', (info: UpdateStatusInfo) => {
        mainLogger.info(`[update] available ${info.version}`)
        publish({
            phase: UPDATE_SIGNING_CONFIGURED ? 'downloading' : 'ready',
            version: info.version,
            percent: UPDATE_SIGNING_CONFIGURED ? 0 : null,
            error: null,
            releaseUrl: releaseUrlOf(info.files),
            packageSize: typeof info.files?.[0]?.size === 'number' ? info.files[0].size : null,
            packageSha512:
                typeof info.files?.[0]?.sha512 === 'string'
                    ? info.files[0].sha512.toLowerCase()
                    : null,
            signatureVerified: UPDATE_SIGNING_CONFIGURED,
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
        publish({
            phase: 'ready',
            version: info.version,
            percent: 100,
            error: null,
            checkedAt: new Date().toISOString(),
            signatureVerified: UPDATE_SIGNING_CONFIGURED,
        })
        void verifyDownloadedPackage(info).then((ok) => {
            if (!ok) {
                // 保持 ready 阶段：界面据此把同一个对话框切到「手动下载」，
                // 同时用 error 字段说明为什么不能安装。
                publish({
                    error: '更新包校验失败，已取消安装，请手动下载最新版本',
                    signatureVerified: false,
                })
                return
            }
            verifiedVersion = info.version
        })
    })

    void checkForUpdates(false)
    timer = setInterval(() => {
        void checkForUpdates(false)
    }, CHECK_INTERVAL_MS)
    timer.unref()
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
        const metadata = info.files?.[0]
        if (!packageMatchesMetadata(metadata ?? {}, actual)) {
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

    if (checking) {
        return
    }

    checking = true
    manualCheck = manual
    publish({ phase: 'checking', error: null, percent: null })

    try {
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

        if (manualCheck) {
            dialog.showMessageBoxSync({
                type: 'warning',
                title: '检查更新',
                message: `检查更新失败：${message}`,
                buttons: ['OK'],
            })
        }
    } finally {
        checking = false
        manualCheck = false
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
    await checkForUpdates(false)
    return getUpdateStatus()
}

/**
 * 安装已下载的更新。
 *
 * 未配置发布者签名时没有可安装的产物（不自动下载），直接返回 false；
 * 已配置时还必须先通过安装前摘要校验。
 *
 * @returns 是否触发安装
 */
export function installDownloadedUpdate(): boolean {
    if (!UPDATE_SIGNING_CONFIGURED) {
        return false
    }
    if (
        status.phase !== 'ready' ||
        verifiedVersion === null ||
        verifiedVersion !== status.version
    ) {
        return false
    }
    installReadyUpdate()
    return true
}
