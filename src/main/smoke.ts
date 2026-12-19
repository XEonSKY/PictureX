/**
 * PX_SMOKE 冒烟：等待引擎就绪后经主窗口请求相册，输出各阶段耗时后退出。
 *
 * 只依赖宿主注入的窗口与引擎状态读取器，便于入口文件保持轻量。
 */
import { app, type BrowserWindow } from 'electron'
import type { EngineConnectionState } from '../renderer/contracts'
import { writeFileSync } from 'node:fs'
import { mainLogger } from './util/logger'

/** 冒烟读取器。 */
export interface SmokeDeps {
    /** 取主窗口。 */
    readonly getWindow: () => BrowserWindow | null
    /** 取引擎连接状态。 */
    readonly getEngineState: () => EngineConnectionState
    /** 取引擎就绪时间戳。 */
    readonly getEngineReadyAt: () => number
    /** 主窗口创建时间戳。 */
    readonly getWindowCreatedAt: () => number
    /** 进程启动时间戳。 */
    readonly startedAt: number
}

/**
 * 冒烟模式：等待引擎就绪后请求相册，输出启动与请求耗时后退出。
 *
 * @param deps 宿主读取器
 * @returns 无
 */
export async function runSmoke(deps: SmokeDeps): Promise<void> {
    const deadline = Date.now() + 10_000
    while (deps.getEngineState() !== 'ready' && Date.now() < deadline) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
    }
    const pageReadyAt = Date.now()
    let request: unknown
    try {
        request = await deps.getWindow()?.webContents.executeJavaScript(`
            (async () => {
                const started = performance.now()
                let response = null
                for (let attempt = 0; attempt < 40; attempt += 1) {
                    response = await Promise.race([
                        window.picturex.engine.invoke({
                            id: 'smoke-' + attempt,
                            method: 'GET',
                            path: '/albums',
                            params: {},
                            query: { limit: '60' },
                            body: undefined,
                        }),
                        new Promise((resolveRace) => {
                            setTimeout(() => {
                                resolveRace({
                                    ok: false,
                                    error: { code: 'TIMEOUT', message: 'timeout' },
                                })
                            }, 400)
                        }),
                    ])
                    if (response.ok || response.error.code !== 'UNAVAILABLE') {
                        break
                    }
                    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
                }
                return {
                    ok: response !== null && response.ok,
                    latencyMs: Number((performance.now() - started).toFixed(2)),
                    items: response !== null && response.ok ? response.data.items.length : -1,
                }
            })()
        `)
    } catch (error) {
        request = { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    const summary = {
        windowMs: deps.getWindowCreatedAt() - deps.startedAt,
        engineReadyMs: deps.getEngineReadyAt() - deps.startedAt,
        pageReadyMs: pageReadyAt - deps.startedAt,
        totalMs: Date.now() - deps.startedAt,
        request,
    }
    const outputPath = process.env['PX_SMOKE_OUT']
    if (outputPath) {
        writeFileSync(outputPath, `${JSON.stringify(summary, null, 4)}\n`)
    }
    mainLogger.info(`[p1] ${JSON.stringify(summary)}`)
    setTimeout(() => {
        app.exit(0)
    }, 100)
}
