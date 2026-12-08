import { app, BrowserWindow, dialog, shell } from 'electron'
import { mainLogger } from './lib/logger'
import { autoUpdater } from 'electron-updater'
import type { UpdateStatus } from '@picturex/contracts'
import { menuText } from './lib/menu-labels'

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

/** 发布页地址：未签名安装包的唯一下载入口。 */
const RELEASES_URL = 'https://github.com/XEonSKY/PictureX/releases'

/**
 * 是否已配置 Windows 安装包代码签名证书。
 *
 * 未配置时必须保留 electron-updater 的默认签名校验并关闭自动下载：
 * 自动下载后无法验证发布者，等同于接受任意来源的安装包。
 * 接入证书后改为 true，自动下载与默认校验一起生效。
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
}

const statusListeners = new Set<(status: UpdateStatus) => void>()

let timer: ReturnType<typeof setInterval> | null = null
let checking = false
let manualCheck = false
let promptedVersion: string | null = null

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
 * 询问用户是否立即重启安装。
 * @param version 新版本号
 * @returns 无
 */
async function promptInstall(version: string): Promise<void> {
    const result = await dialog.showMessageBox({
        type: 'info',
        title: menuText('update.available'),
        message: `PictureX ${version} — ${menuText('update.downloaded')}`,
        detail: menuText('update.detail'),
        buttons: [menuText('update.install'), menuText('update.later')],
        defaultId: 0,
        cancelId: 1,
    })

    if (result.response === 0) {
        autoUpdater.quitAndInstall()
    }
}

/**
 * 应用运行期更新策略。
 *
 * 更新源同样由构建期的 app-update.yml 承载（GitHub Releases 的 owner/repo），
 * 运行期不再改写地址；发布者名称与安装包签名校验也随包写入。
 * verifyUpdateCodeSignature 在 electron-updater 里是
 * (publishers, file) => Promise<string | null> 函数，写入布尔值会让安装在调用时抛 TypeError。
 * 这里只关闭降级，不改写签名校验函数：未签名安装包必须被默认校验拒绝。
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
 * 提示用户手动下载未签名的新版本。
 *
 * 未配置证书时不自动下载，也不安装任何未验证的安装包；这里只提供发布页入口。
 *
 * @param version 新版本号
 * @returns 无
 */
async function promptManualDownload(version: string): Promise<void> {
    const result = await dialog.showMessageBox({
        type: 'info',
        title: menuText('update.available'),
        message: `PictureX ${version} — ${menuText('update.available')}`,
        detail: menuText('update.unsigned.detail'),
        buttons: [menuText('update.openReleases'), menuText('update.later')],
        defaultId: 0,
        cancelId: 1,
    })
    if (result.response === 0) {
        await shell.openExternal(RELEASES_URL)
    }
}

/**
 * 启动自动更新：安装版启动即检查；已签名时后台预下载，未签名时只提示手动下载。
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
    autoUpdater.autoInstallOnAppQuit = false
    applyUpdatePolicy(autoUpdater)

    autoUpdater.on('error', (error: Error) => {
        mainLogger.error(`[update] ${error.message}`)
        publish({ phase: 'error', error: error.message, percent: null })
    })

    autoUpdater.on('update-available', (info: { version: string }) => {
        mainLogger.info(`[update] available ${info.version}`)
        if (!UPDATE_SIGNING_CONFIGURED) {
            publish({ phase: 'idle', version: info.version, percent: null, error: null })
            void promptManualDownload(info.version)
            return
        }
        publish({ phase: 'downloading', version: info.version, percent: 0, error: null })
    })

    autoUpdater.on('download-progress', (progress: { percent: number }) => {
        publish({
            phase: 'downloading',
            percent: Number.isFinite(progress.percent)
                ? Math.min(100, Math.round(progress.percent))
                : null,
        })
    })

    autoUpdater.on('update-not-available', (info: { version: string }) => {
        publish({
            phase: 'up-to-date',
            version: info.version,
            percent: null,
            error: null,
            checkedAt: new Date().toISOString(),
        })
    })

    autoUpdater.on('update-downloaded', (info: { version: string }) => {
        const repeated = promptedVersion === info.version
        promptedVersion = info.version
        publish({
            phase: 'ready',
            version: info.version,
            percent: 100,
            error: null,
            checkedAt: new Date().toISOString(),
        })

        if (repeated) {
            return
        }

        void promptInstall(info.version)
    })

    void checkForUpdates(false)
    timer = setInterval(() => {
        void checkForUpdates(false)
    }, CHECK_INTERVAL_MS)
    timer.unref()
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
 * @returns 是否触发安装
 */
export function installDownloadedUpdate(): boolean {
    if (!UPDATE_SIGNING_CONFIGURED || status.phase !== 'ready') {
        return false
    }
    autoUpdater.quitAndInstall()
    return true
}
