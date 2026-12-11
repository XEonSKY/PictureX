import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'

// updates 模块在导入时就会读取 app 与 autoUpdater，因此先整体替换这两个依赖。
const mocks = vi.hoisted(() => {
    const autoUpdater = {
        autoDownload: true,
        autoInstallOnAppQuit: true,
        allowDowngrade: true,
        disableDifferentialDownload: true,
        setFeedURL: vi.fn(),
        on: vi.fn(),
        checkForUpdates: vi.fn(async () => null),
        quitAndInstall: vi.fn(),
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

// 更新策略要读 electron/electron-updater；安装包摘要与元数据比对是纯逻辑，单独成模块。
const {
    applyUpdatePolicy,
    effectiveChannelOf,
    getUpdateStatus,
    installDownloadedUpdate,
    setupAutoUpdates,
    stopAutoUpdates,
} = await import('../../src/main/updates.ts')
const { digestUpdatePackage, packageMatchesMetadata } =
    await import('../../src/main/lib/update-package.ts')

const workDir = mkdtempSync(join(tmpdir(), 'picturex-update-'))

afterAll(() => {
    rmSync(workDir, { recursive: true, force: true })
})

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

/**
 * 等到条件成立，避免整机高负载时固定 sleep 不够。
 *
 * @param predicate 条件
 * @param timeoutMs 超时毫秒
 * @returns 条件是否在超时前成立
 */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        if (predicate()) {
            return true
        }
        if (Date.now() >= deadline) {
            return false
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

/**
 * 取主进程注册的更新事件处理器。
 *
 * @param name 事件名
 * @returns 处理器；未注册时为 undefined
 */
function handlerOf(name: string): ((info: unknown) => void) | undefined {
    const call = mocks.autoUpdater.on.mock.calls.find((entry: unknown[]) => entry[0] === name) as
        unknown[] | undefined
    return call?.[1] as ((info: unknown) => void) | undefined
}

describe('setupAutoUpdates', () => {
    it('查到新版本即自动下载，并在退出时自动安装', () => {
        setupAutoUpdates()

        // 未签名发行版也走自动下载：信任链由更新元数据的摘要与体积校验兜底。
        expect(mocks.autoUpdater.autoDownload).toBe(true)
        expect(mocks.autoUpdater.autoInstallOnAppQuit).toBe(true)
        expect(mocks.autoUpdater.allowDowngrade).toBe(false)
        expect(getUpdateStatus().signatureVerified).toBe(false)

        stopAutoUpdates()
    })

    it('下载完成并通过校验后才允许安装', async () => {
        const payload = 'picturex-installer-bytes'
        const file = join(workDir, 'installer-verified.exe')
        writeFileSync(file, payload)
        const sha512 = createHash('sha512').update(payload).digest('base64')

        setupAutoUpdates()
        // 还没下载完成时不能安装。
        expect(installDownloadedUpdate()).toBe(false)

        handlerOf('update-downloaded')?.({
            version: '0.2.0',
            files: [{ url: 'https://example.com/setup.exe', size: payload.length, sha512 }],
            downloadedFile: file,
        })
        await waitFor(() => getUpdateStatus().packageSha512 !== null)

        expect(installDownloadedUpdate()).toBe(true)
        expect(mocks.autoUpdater.quitAndInstall).toHaveBeenCalled()
        stopAutoUpdates()
    })

    it('摘要不一致时关闭退出安装并拒绝安装', async () => {
        const payload = 'tampered-bytes'
        const file = join(workDir, 'installer-tampered.exe')
        writeFileSync(file, payload)
        const wrong = createHash('sha512').update('other-bytes').digest('base64')

        setupAutoUpdates()
        handlerOf('update-downloaded')?.({
            version: '0.2.1',
            files: [{ url: 'https://example.com/setup.exe', size: payload.length, sha512: wrong }],
            downloadedFile: file,
        })
        await waitFor(() => getUpdateStatus().error !== null)

        expect(mocks.autoUpdater.autoInstallOnAppQuit).toBe(false)
        expect(installDownloadedUpdate()).toBe(false)
        expect(getUpdateStatus().error).toContain('校验失败')
        stopAutoUpdates()
    })
})

describe('安装包校验', () => {
    const payload = 'picturex-installer-bytes'
    const file = join(workDir, 'setup.exe')
    writeFileSync(file, payload)
    // 更新元数据（latest.yml）写的是 Base64；十六进制只用于人工核对。
    const sha512Base64 = createHash('sha512').update(payload).digest('base64')
    const sha512 = createHash('sha512').update(payload).digest('hex')

    it('摘要与体积一致时通过', async () => {
        const actual = await digestUpdatePackage(file)
        expect(actual).toEqual({
            sha512: sha512Base64,
            sha512Hex: sha512,
            size: Buffer.byteLength(payload),
        })
        // 与真实 latest.yml 一致：Base64 摘要必须能匹配（此前按十六进制比较会永远失败）。
        expect(
            packageMatchesMetadata(
                { sha512: sha512Base64, size: Buffer.byteLength(payload) },
                actual,
            ),
        ).toBe(true)
        // 手写元数据给十六进制时同样接受；大小写不影响比对。
        expect(packageMatchesMetadata({ sha512, size: actual.size }, actual)).toBe(true)
        expect(
            packageMatchesMetadata(
                { sha512: sha512Base64.toUpperCase(), size: actual.size },
                actual,
            ),
        ).toBe(true)
    })

    it('摘要或体积不符、元数据缺失时一律拒绝', async () => {
        const actual = await digestUpdatePackage(file)
        const wrongDigest = sha512Base64.replace(/^./, sha512Base64[0] === 'a' ? 'b' : 'a')
        expect(packageMatchesMetadata({ sha512: wrongDigest, size: actual.size }, actual)).toBe(
            false,
        )
        // 截断的摘要不能因为前缀相同就算通过。
        expect(
            packageMatchesMetadata(
                { sha512: sha512Base64.slice(0, 20), size: actual.size },
                actual,
            ),
        ).toBe(false)
        expect(
            packageMatchesMetadata({ sha512: sha512Base64, size: actual.size + 1 }, actual),
        ).toBe(false)
        expect(packageMatchesMetadata({}, actual)).toBe(false)
        expect(packageMatchesMetadata({ sha512: sha512Base64, size: 0 }, actual)).toBe(false)
    })
})
