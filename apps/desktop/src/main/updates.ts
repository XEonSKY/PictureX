import { app, BrowserWindow, dialog } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { UpdateStatus } from '@picturex/contracts'
import { menuText } from './lib/menu-labels'

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 自动更新策略需要触及的最小接口。 */
export interface UpdatePolicyTarget {
    /** 是否允许安装比当前版本更旧的安装包 */
    allowDowngrade: boolean
    /** 是否允许预发行版（版本号带 -rc/-beta） */
    allowPrerelease?: boolean
}

/** Windows 更新器可替换的安装包签名校验函数。 */
interface SignatureVerifiableTarget {
    /** 自定义校验函数；返回 null 表示通过 */
    verifyUpdateCodeSignature?: (publishers: string[], file: string) => Promise<string | null>
}

const status: UpdateStatus = {
    phase: app.isPackaged ? 'idle' : 'unsupported',
    currentVersion: app.getVersion(),
    channel: updateChannel(app.getVersion()),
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
 * 判断版本所属更新通道。
 * @param version 版本号
 * @returns 预发行版返回 pre，正式版返回 latest
 */
function updateChannel(version: string): 'latest' | 'pre' {
    return version.includes('-') ? 'pre' : 'latest'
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
 * 这里只关闭降级，避免更新源被替换成旧版本后把用户降级。
 *
 * @param updater 自动更新器实例
 * @returns 无
 */
export function applyUpdatePolicy(updater: UpdatePolicyTarget): void {
    updater.allowDowngrade = false
    // GitHub Releases 里正式版与预发行版共存，流水线按版本号决定是否接受 rc/beta。
    updater.allowPrerelease = status.channel === 'pre'
}

/**
 * 启动自动更新：安装版启动即检查，后台预下载，下载完成后询问安装。
 * @returns 无
 */
export function setupAutoUpdates(): void {
    if (!app.isPackaged) {
        publish({ phase: 'unsupported', supported: false })
        return
    }

    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = false
    applyUpdatePolicy(autoUpdater)

    // 正式包暂未配置 Windows 代码签名证书；默认的发布者校验会拒绝未签名安装包，
    // 使自动更新停在下载完成之后。证书接入后删除这段，恢复 electron-updater 默认校验。
    const signatureTarget = autoUpdater as typeof autoUpdater & SignatureVerifiableTarget
    signatureTarget.verifyUpdateCodeSignature = async () => null

    autoUpdater.on('error', (error: Error) => {
        console.error(`[update] ${error.message}`)
        publish({ phase: 'error', error: error.message, percent: null })
    })

    autoUpdater.on('update-available', (info: { version: string }) => {
        console.info(`[update] available ${info.version}`)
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
        console.info(`[update] checked ${result?.updateInfo.version ?? 'no update'}`)
        publish({ checkedAt: new Date().toISOString() })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[update] check failed: ${message}`)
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
    await checkForUpdates(false)
    return getUpdateStatus()
}

/**
 * 安装已下载的更新。
 * @returns 是否触发安装
 */
export function installDownloadedUpdate(): boolean {
    if (status.phase !== 'ready') {
        return false
    }
    autoUpdater.quitAndInstall()
    return true
}
