import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Router } from '../../../src/renderer/contracts'
import { openAppDatabase } from '../../../src/main/data/database/index.ts'
import { closeAllThumbsDatabases } from '../../../src/main/data/database/thumbs.ts'
import {
    resetActiveDeviceProfileForTests,
    resolveDeviceProfile,
    setActiveDeviceProfile,
} from '../../../src/main/data/io/device-profile.ts'
import { registerSystemRoutes } from '../../../src/main/domain/system.route.ts'

const tempDirs: string[] = []

afterEach(() => {
    closeAllThumbsDatabases()
    resetActiveDeviceProfileForTests()
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('诊断性能快照', () => {
    it('返回启动分段、I/O 计数与当前设备配置，且不含数据目录等路径', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-perf-diag-'))
        tempDirs.push(dataDir)
        setActiveDeviceProfile(resolveDeviceProfile('hdd'))
        const core = openAppDatabase(join(dataDir, 'app.db'))
        const handlers = new Map<string, (ctx: never) => unknown>()
        const router = {
            on(route: { command?: string }, handler?: (ctx: never) => unknown) {
                if (route.command && handler) {
                    handlers.set(route.command, handler)
                }
                return router
            },
        } as unknown as Router
        try {
            registerSystemRoutes(router, {
                startedAt: Date.now(),
                database: core,
                mediaCacheRoot: join(dataDir, 'cache'),
                dbPath: core.path,
                options: { dataDir },
            })
            const diagnostics = (await handlers.get('getDiagnostics')?.({} as never)) as {
                performance: {
                    startupMarks: Record<string, number>
                    io: {
                        enabled: boolean
                        totals: { statements: number; commits: number }
                        modules: Record<string, unknown>
                        budgets: Record<string, unknown>
                        limitations: string
                    }
                    deviceProfile: { kind: string; readConcurrency: number; mmapEnabled: boolean }
                }
            }
            const perf = diagnostics.performance
            expect(Object.keys(perf.startupMarks)).toEqual(expect.any(Array))
            expect(typeof perf.io.enabled).toBe('boolean')
            expect(typeof perf.io.totals.statements).toBe('number')
            expect(typeof perf.io.limitations).toBe('string')
            expect(perf.deviceProfile).toMatchObject({
                kind: 'hdd',
                readConcurrency: 1,
                mmapEnabled: false,
            })
            const serialized = JSON.stringify(perf)
            // 性能面板只展示耗时/计数/枚举，不携带数据目录或文件路径。
            const dirMarker = dataDir.slice(dataDir.lastIndexOf('picturex-'))
            expect(serialized).not.toContain(dirMarker)
        } finally {
            core.close()
        }
    })
})
