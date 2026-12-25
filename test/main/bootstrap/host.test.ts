import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitUntil } from '../../helpers/async'

const mocks = vi.hoisted(() => {
    const createEngine = vi.fn()
    const resolveCredentialKey = vi.fn(async (): Promise<string | null> => null)
    const flushConfigStores = vi.fn()
    const hostInstances: { close: ReturnType<typeof vi.fn>; pools: string[] }[] = []
    const mainLogger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    }
    return { createEngine, resolveCredentialKey, flushConfigStores, hostInstances, mainLogger }
})

vi.mock('electron', () => ({
    app: { getVersion: (): string => '0.3.0-alpha.3' },
    BrowserWindow: { getAllWindows: (): unknown[] => [] },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    utilityProcess: { fork: vi.fn() },
}))

vi.mock('../../../src/main/kernel', () => ({ createEngine: mocks.createEngine }))

vi.mock('../../../src/main/app-paths', () => ({
    resolveCredentialKey: mocks.resolveCredentialKey,
    resolveEngineDataDir: (): string => '/tmp/picturex-test-data',
}))

vi.mock('../../../src/main/util/logger', () => ({ mainLogger: mocks.mainLogger }))

vi.mock('../../../src/main/service/config/store', () => ({
    flushConfigStores: mocks.flushConfigStores,
}))

vi.mock('../../../src/main/compute/host', () => ({
    MainComputeHost: class {
        readonly pools: string[] = []
        readonly close = vi.fn()
        constructor() {
            mocks.hostInstances.push(this)
        }
        createPool(pool: string) {
            this.pools.push(pool)
            return { concurrency: 1, run: vi.fn(), close: vi.fn() }
        }
    },
}))

const { createKernelHost } = await import('../../../src/main/bootstrap/host')

/** 记录 shutdown 调用的假内核。 */
function fakeEngine() {
    return {
        handle: vi.fn(
            async (
                _envelope: unknown,
                _options?: { signal?: AbortSignal },
            ): Promise<{ ok: boolean; data?: unknown }> => ({ ok: true, data: null }),
        ),
        shutdown: vi.fn(async () => undefined),
        checkpoint: vi.fn(),
        close: vi.fn(),
    }
}

/** 可手动兑现的 Promise。 */
function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

afterEach(() => {
    vi.clearAllMocks()
    delete process.env['PX_CREDENTIAL_KEY']
    mocks.hostInstances.length = 0
    mocks.createEngine.mockReset()
    mocks.resolveCredentialKey.mockReset().mockResolvedValue(null)
})

describe('createKernelHost 生命周期', () => {
    it('启动进行中关闭：等启动落定并释放刚创建的引擎', async () => {
        const gate = deferred<ReturnType<typeof fakeEngine>>()
        mocks.createEngine.mockReturnValueOnce(gate.promise)
        const host = createKernelHost({ mediaSecret: 'secret', isDevMode: false })
        const starting = host.start()
        // 等 createEngine 真正被调用后再触发关闭，覆盖「引擎创建期间关闭」的竞态。
        await waitUntil(() => mocks.createEngine.mock.calls.length === 1)
        const closing = host.shutdown()
        const engine = fakeEngine()
        gate.resolve(engine)
        await expect(Promise.all([starting, closing])).resolves.toBeDefined()
        expect(engine.shutdown).toHaveBeenCalledTimes(1)
        expect(mocks.hostInstances[0]!.close).toHaveBeenCalledTimes(1)
        expect(host.readyAt).toBe(0)
        // 关闭后请求返回不可用，且启动期间不会残留可调用的引擎。
        const response = await host.invoke({
            id: 'r1',
            command: 'listAlbums',
            params: {},
            query: {},
            body: null,
        })
        expect(response).toMatchObject({ ok: false })
    })

    it('启动失败时关闭计算宿主、清理凭据，并可重新启动', async () => {
        mocks.resolveCredentialKey.mockResolvedValueOnce('credential-key')
        mocks.createEngine.mockRejectedValueOnce(new Error('open failed'))
        const host = createKernelHost({ mediaSecret: 'secret', isDevMode: false })
        await expect(host.start()).rejects.toThrow('open failed')
        expect(mocks.hostInstances[0]!.close).toHaveBeenCalledTimes(1)
        expect(process.env['PX_CREDENTIAL_KEY']).toBeUndefined()

        const engine = fakeEngine()
        mocks.createEngine.mockResolvedValueOnce(engine)
        await host.start()
        expect(host.readyAt).toBeGreaterThan(0)
        await host.shutdown()
        expect(engine.shutdown).toHaveBeenCalledTimes(1)
    })

    it('关闭时清理 PX_CREDENTIAL_KEY', async () => {
        mocks.resolveCredentialKey.mockResolvedValueOnce('credential-key')
        mocks.createEngine.mockResolvedValueOnce(fakeEngine())
        const host = createKernelHost({ mediaSecret: 'secret', isDevMode: false })
        await host.start()
        expect(process.env['PX_CREDENTIAL_KEY']).toBe('credential-key')
        await host.shutdown()
        expect(process.env['PX_CREDENTIAL_KEY']).toBeUndefined()
    })

    it('重复请求 ID 会先中止旧请求', async () => {
        const firstGate = deferred<{ ok: boolean }>()
        const signals: AbortSignal[] = []
        const engine = fakeEngine()
        engine.handle.mockImplementation(async (_envelope, options?: { signal?: AbortSignal }) => {
            if (options?.signal) {
                signals.push(options.signal)
            }
            if (signals.length === 1) {
                return firstGate.promise
            }
            return { ok: true, data: null }
        })
        mocks.createEngine.mockResolvedValueOnce(engine)
        const host = createKernelHost({ mediaSecret: 'secret', isDevMode: false })
        await host.start()
        const request = { id: 'dup', command: 'listAlbums', params: {}, query: {}, body: null }
        const first = host.invoke(request)
        await host.invoke(request)
        expect(signals).toHaveLength(2)
        expect(signals[0]!.aborted).toBe(true)
        firstGate.resolve({ ok: true })
        await first
        await host.shutdown()
    })
})
