import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    AdaptiveDeviceProfile,
    classifyDeviceLatency,
    getActiveDeviceProfile,
    initializeActiveDeviceProfile,
    probeDeviceLatency,
    profileFromEnvironment,
    resetActiveDeviceProfileForTests,
    resolveDeviceProfile,
    setActiveDeviceProfile,
} from '../../../../../src/main/data/io/device-profile.ts'
import { readFileAt, invalidateFdPool } from '../../../../../src/main/data/io/fd-pool.ts'
import { openSqliteDatabase } from '../../../../../src/main/data/database/sqlite.ts'

const dirs: string[] = []

afterEach(async () => {
    resetActiveDeviceProfileForTests()
    await invalidateFdPool()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('设备介质配置', () => {
    it('显式覆盖优先，未知值回退 SSD', () => {
        expect(resolveDeviceProfile('hdd').kind).toBe('hdd')
        expect(resolveDeviceProfile('unknown').kind).toBe('ssd')
        expect(profileFromEnvironment({ PX_DEVICE_PROFILE: 'usb' }).importConcurrency).toBe(1)
    })

    it('按随机读延迟降级并发与预读', () => {
        expect(classifyDeviceLatency(1)).toBe('ssd')
        expect(classifyDeviceLatency(15)).toBe('hdd')
        expect(classifyDeviceLatency(80)).toBe('network')
        expect(resolveDeviceProfile(undefined, 20).analysisConcurrency).toBe(1)
        expect(resolveDeviceProfile(undefined, 20).mmapEnabled).toBe(false)
    })

    it('自适应配置只降不升，并在连续样本后生效', () => {
        const adaptive = new AdaptiveDeviceProfile('ssd')
        for (let index = 0; index < 4; index += 1) {
            expect(adaptive.observeLatency(40).kind).toBe('ssd')
        }
        expect(adaptive.observeLatency(40).kind).toBe('network')
        expect(adaptive.observeLatency(1).kind).toBe('network')
    })

    it('显式环境覆盖跳过探测，未知时用可注入采样器选择配置', async () => {
        let sampled = 0
        const byLatency = await initializeActiveDeviceProfile({
            dataDir: 'ignored',
            env: {},
            sampler: async () => {
                sampled += 1
                return 20
            },
        })
        expect(sampled).toBe(1)
        expect(byLatency.kind).toBe('hdd')
        expect(getActiveDeviceProfile().kind).toBe('hdd')
        const byEnv = await initializeActiveDeviceProfile({
            dataDir: 'ignored',
            env: { PX_DEVICE_PROFILE: 'usb' },
            sampler: async () => {
                throw new Error('不应探测')
            },
        })
        expect(byEnv.kind).toBe('usb')
    })

    it('真实小文件采样返回有限延迟；活动配置驱动 mmap PRAGMA 与预读', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-device-profile-'))
        dirs.push(dir)
        expect(await probeDeviceLatency(dir)).toBeGreaterThanOrEqual(0)

        const dbPath = join(dir, 'readonly.db')
        const writable = openSqliteDatabase(dbPath)
        writable.handle.exec('CREATE TABLE sample (value INTEGER)')
        writable.close()
        setActiveDeviceProfile(resolveDeviceProfile('hdd'))
        const hddDb = openSqliteDatabase(dbPath, { readOnly: true })
        expect(
            Number(
                (hddDb.prepare('PRAGMA mmap_size').get() as { mmap_size?: number }).mmap_size ?? -1,
            ),
        ).toBe(0)
        hddDb.close()
        setActiveDeviceProfile(resolveDeviceProfile('ssd'))
        const ssdDb = openSqliteDatabase(dbPath, { readOnly: true })
        expect(
            Number(
                (ssdDb.prepare('PRAGMA mmap_size').get() as { mmap_size?: number }).mmap_size ?? 0,
            ),
        ).toBe(134217728)
        ssdDb.close()

        const pack = join(dir, 'sample.pack')
        writeFileSync(pack, Buffer.from(Array.from({ length: 8192 }, (_, index) => index % 251)))
        setActiveDeviceProfile(resolveDeviceProfile('hdd'))
        const first = await readFileAt(pack, 3000, 64, 4096)
        const second = await readFileAt(pack, 3100, 32, 4096)
        expect([...first]).toEqual(Array.from({ length: 64 }, (_, index) => (3000 + index) % 251))
        expect([...second]).toEqual(Array.from({ length: 32 }, (_, index) => (3100 + index) % 251))
    })
})
