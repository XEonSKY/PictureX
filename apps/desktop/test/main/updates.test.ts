import { describe, expect, it, vi } from 'vitest'

// updates 模块在导入时就会读取 app 与 autoUpdater，因此先整体替换这两个依赖。
const mocks = vi.hoisted(() => {
    let signature: unknown = async () => null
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

const { applyUpdatePolicy, setupAutoUpdates, stopAutoUpdates } =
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
})

describe('setupAutoUpdates', () => {
    it('装配后签名校验仍是函数且禁止降级', () => {
        setupAutoUpdates()

        expect(typeof mocks.autoUpdater.verifyUpdateCodeSignature).toBe('function')
        expect(mocks.autoUpdater.allowDowngrade).toBe(false)

        stopAutoUpdates()
    })
})
