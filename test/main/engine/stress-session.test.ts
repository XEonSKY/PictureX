/**
 * 长会话压测（6-6 缩规模版）。
 *
 * 30 分钟 10 万级的完整走查需要真机 UI 会话；这里是脚本化缩规模验证：
 * seed 样例数据 → 反复「列相册 → 图库首屏 → 任务」，每 100 轮采样 RSS，
 * 断言内存不发散、响应无慢化。完整时长用 PX_STRESS_MS 覆盖（毫秒）。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createEngine, type Engine } from '../../../src/main/bootstrap/index.ts'
import { commandRequest } from '../../helpers/command-request'

/** 默认 30s 缩规模；完整口径用 PX_STRESS_MS=1800000 跑。 */
const durationMs = Number(process.env['PX_STRESS_MS'] ?? 30_000)

/**
 * 请求信封构造。
 *
 * @param command 命令名
 * @param query 查询参数
 * @returns 信封
 */
function request(command: string, query: Record<string, string> = {}) {
    return commandRequest(command, { id: 'req-1', query })
}

test('长会话轮转内存平稳（6-6）', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'picturex-stress-'))
    const engine: Engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })

    /** 内存采样与响应延迟记录。 */
    const samples: { rssMb: number; albumsMs: number; libraryMs: number }[] = []
    const started = Date.now()
    let rounds = 0
    try {
        while (Date.now() - started < durationMs) {
            const t0 = performance.now()
            await engine.handle(request('listAlbums', { limit: '50' }))
            const albumsMs = performance.now() - t0

            const t1 = performance.now()
            await engine.handle(request('listLibraryAssets', { limit: '48' }))
            const libraryMs = performance.now() - t1

            await engine.handle(request('listTasks', { limit: '20' }))
            rounds += 1
            if (rounds % 100 === 0) {
                samples.push({
                    rssMb: process.memoryUsage.rss() / 1024 / 1024,
                    albumsMs,
                    libraryMs,
                })
                console.log(
                    `[stress] round=${String(rounds)} rss=${(samples.at(-1)?.rssMb ?? 0).toFixed(1)}MB albums=${albumsMs.toFixed(0)}ms library=${libraryMs.toFixed(0)}ms`,
                )
            }
        }

        const first = samples[0]?.rssMb ?? process.memoryUsage.rss() / 1024 / 1024
        const last = samples.at(-1)?.rssMb ?? first
        const growth = last - first
        const worstAlbums = Math.max(...samples.map((sample) => sample.albumsMs), 0)
        const worstLibrary = Math.max(...samples.map((sample) => sample.libraryMs), 0)
        console.log(
            `[stress] rounds=${String(rounds)} rss ${first.toFixed(1)}MB → ${last.toFixed(1)}MB (growth ${growth.toFixed(1)}MB)`,
        )
        expect(growth, `内存增长 ${growth.toFixed(1)}MB 超阈值`).toBeLessThanOrEqual(200)
        expect(worstAlbums, '相册列表响应慢化').toBeLessThanOrEqual(500)
        expect(worstLibrary, '图库首屏响应慢化').toBeLessThanOrEqual(500)
    } finally {
        engine.close()
        if (existsSync(dataDir)) {
            for (let attempt = 0; attempt < 5; attempt += 1) {
                try {
                    rmSync(dataDir, { recursive: true, force: true })
                    break
                } catch {
                    await new Promise((resolve) => setTimeout(resolve, 50))
                }
            }
        }
    }
})
