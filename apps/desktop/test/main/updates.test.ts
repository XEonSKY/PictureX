import { describe, expect, it, vi } from 'vitest'

// updates 模块在导入时就会读取 app 与 autoUpdater，因此先整体替换这两个依赖。
const mocks = vi.hoisted(() => {
    let signature: unknown = undefined
    const autoUpdater = {
        autoDownload: false,
        autoInstallOnAppQuit: false,
        allowDowngrade: true,
        setFeedURL: vi.fn(),
        on: vi.fn(),
        checkForUpdates: vi.fn(async () => null),
        quitAndInstall: vi.fn(),
        get verifyUpdateCodeSignature(): unknown {
            return signature
        },
        set verifyUpdateCodeSignature(value: unknown) {
            if (typeof value !== 'function') {
                throw new TypeError('verifyUpdateCodeSignature 必须是函数')
            }
            signature = value
        },
    }
    const app = { isPackaged: true, getVersion: (): string => '0.2.0' }
    return { autoUpdater, app }
})

vi.mock('electron', () => ({
    app: mocks.app,
    BrowserWindow: { getAllWindows: () => [] },
    dialog: { showMessageBox: vi.fn(), showMessageBoxSync: vi.fn() },
}))

vi.mock('electron-updater', () => ({ autoUpdater: mocks.autoUpdater }))

const { applyUpdatePolicy, effectiveChannelOf, setupAutoUpdates, stopAutoUpdates } =
    await import('../../src/main/updates.ts')

describe('applyUpdatePolicy', () => {
    it('只关闭降级，不向签名校验写入非函数值', () => {
        const probe: { allowDowngrade: boolean; verifyUpdateCodeSignature?: unknown } = {
            allowDowngrade: true,
            verifyUpdateCodeSignature: async () => null,
        }
        // 模拟 electron-updater 的访问器：赋非函数会立刻抛 TypeError。
        Object.defineProperty(probe, 'verifyUpdateCodeSignature', {
            get: () => async () => null,
            set: (value: unknown) => {
                if (typeof value !== 'function') {
                    throw new TypeError('verifyUpdateCodeSignature 必须是函数')
                }
            },
        })

        expect(() => {
            applyUpdatePolicy(probe)
        }).not.toThrow()
        expect(typeof probe.verifyUpdateCodeSignature).toBe('function')
        expect(probe.allowDowngrade).toBe(false)
    })

    it('预发行通道允许 rc/beta，正式通道不接受', () => {
        const probe = { allowDowngrade: true, allowPrerelease: false }
        setupAutoUpdates({ channel: () => 'prerelease' })
        applyUpdatePolicy(probe)
        expect(probe.allowPrerelease).toBe(true)

        setupAutoUpdates({ channel: () => 'stable' })
        applyUpdatePolicy(probe)
        expect(probe.allowPrerelease).toBe(false)
        stopAutoUpdates()
    })
})

describe('effectiveChannelOf', () => {
    it('预发行版安装默认走预发行通道，正式版安装走正式通道', () => {
        expect(effectiveChannelOf('0.2.0-beta.2', 'stable')).toBe('prerelease')
        expect(effectiveChannelOf('0.2.0', 'stable')).toBe('stable')
        expect(effectiveChannelOf('0.2.0', 'prerelease')).toBe('prerelease')
    })
})

describe('setupAutoUpdates', () => {
    it('未配置签名证书时仍自动下载，但跳过发布者签名校验', () => {
        setupAutoUpdates()

        // 未签名发行版允许直接更新：写入 no-op 校验，自动下载与差量下载保持开启。
        expect(typeof mocks.autoUpdater.verifyUpdateCodeSignature).toBe('function')
        expect(mocks.autoUpdater.autoDownload).toBe(true)
        expect(mocks.autoUpdater.autoInstallOnAppQuit).toBe(true)
        expect(mocks.autoUpdater.allowDowngrade).toBe(false)

        stopAutoUpdates()
    })

    it('没有已下载的更新时不允许触发安装', async () => {
        const { installDownloadedUpdate } = await import('../../src/main/updates.ts')
        expect(installDownloadedUpdate()).toBe(false)
    })
})
