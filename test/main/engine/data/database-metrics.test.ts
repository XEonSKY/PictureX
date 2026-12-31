import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const dirs: string[] = []

afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('写放大计数器', () => {
    it('开启 PX_PERF_COUNTERS 后统计事务、自动提交、写语句与受影响行数', async () => {
        vi.stubEnv('PX_PERF_COUNTERS', '1')
        vi.resetModules()
        const { openSqliteDatabase } = await import('../../../../src/main/data/database/sqlite.ts')
        const { getWriteMetricsSnapshot, resetWriteMetrics } =
            await import('../../../../src/main/data/database/metrics.ts')
        const dir = mkdtempSync(join(tmpdir(), 'picturex-metrics-'))
        dirs.push(dir)
        const database = openSqliteDatabase(join(dir, 'demo.db'), {
            schema: 'CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, value TEXT)',
            schemaVersion: 1,
        })
        try {
            resetWriteMetrics()
            database.transaction(() => {
                database.prepare('INSERT INTO t (id, value) VALUES (?, ?)').run(1, 'a')
                database.prepare('INSERT INTO t (id, value) VALUES (?, ?)').run(2, 'b')
            })
            const batch = getWriteMetricsSnapshot()
            expect(batch.enabled).toBe(true)
            expect(batch.totals.commits).toBe(1)
            expect(batch.totals.writeStatements).toBe(2)
            expect(batch.totals.rowsChanged).toBe(2)

            database.prepare('UPDATE t SET value = ? WHERE id = ?').run('c', 1)
            const afterUpdate = getWriteMetricsSnapshot()
            expect(afterUpdate.totals.commits).toBe(2)
            expect(afterUpdate.totals.writeStatements).toBe(3)
            expect(afterUpdate.totals.rowsChanged).toBe(3)
        } finally {
            database.close()
        }
    })

    it('写预算监控始终采集最近 60 秒提交量并标记超限', async () => {
        const { getWriteMetricsSnapshot, recordCommit, resetWriteMetrics } =
            await import('../../../../src/main/data/database/metrics.ts')
        resetWriteMetrics()
        for (let index = 0; index < 601; index += 1) {
            recordCommit('thumbs.cache.db')
        }
        const snapshot = getWriteMetricsSnapshot()
        expect(snapshot.budgets['thumbs.cache.db']).toMatchObject({
            commitsLastMinute: 601,
            limitPerMinute: 600,
            exceeded: true,
        })
        resetWriteMetrics()
    })
})
