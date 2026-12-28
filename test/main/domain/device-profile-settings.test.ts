import { describe, expect, it } from 'vitest'
import {
    resolveDeviceProfile,
    resetActiveDeviceProfileForTests,
    type DeviceProfile,
} from '../../../src/main/data/io/device-profile.ts'
import {
    applyDeviceProfileSettings,
    isSameDeviceProfile,
    resolveBaseDeviceProfile,
    resolveEffectiveDeviceProfile,
} from '../../../src/main/domain/device-profile-settings.ts'

const ssd = resolveDeviceProfile('ssd')
const hdd = resolveDeviceProfile('hdd')

describe('设备配置设置解析', () => {
    it('auto 沿用启动探测结果，显式值覆盖介质类型', () => {
        expect(resolveBaseDeviceProfile(hdd, { deviceProfile: 'auto' })).toBe(hdd)
        expect(resolveBaseDeviceProfile(hdd, { deviceProfile: 'ssd' }).kind).toBe('ssd')
        expect(resolveBaseDeviceProfile(ssd, { deviceProfile: 'network' }).kind).toBe('network')
    })

    it('并发上限按字段收敛，不改变未涉及字段', () => {
        const effective = resolveEffectiveDeviceProfile(ssd, {
            deviceProfile: 'auto',
            concurrencyLimit: 3,
            lowResourceMode: false,
        })
        expect(effective.analysisConcurrency).toBe(2)
        expect(effective.importConcurrency).toBe(3)
        expect(effective.readConcurrency).toBe(3)
        expect(effective.writeBatchRows).toBe(ssd.writeBatchRows)
        expect(effective.mmapEnabled).toBe(true)
        // 原对象不被修改，避免污染缓存的基础配置。
        expect(ssd.importConcurrency).toBe(4)
    })

    it('并发上限为 1 时全部并发降到 1', () => {
        const effective = resolveEffectiveDeviceProfile(ssd, {
            deviceProfile: 'auto',
            concurrencyLimit: 1,
            lowResourceMode: false,
        })
        expect(effective.analysisConcurrency).toBe(1)
        expect(effective.importConcurrency).toBe(1)
        expect(effective.readConcurrency).toBe(1)
    })

    it('低资源模式优先于宽松的设备配置：单并发、关闭 mmap、缩短预读', () => {
        const effective = resolveEffectiveDeviceProfile(ssd, {
            deviceProfile: 'auto',
            concurrencyLimit: 8,
            lowResourceMode: true,
        })
        expect(effective.kind).toBe('ssd')
        expect(effective.analysisConcurrency).toBe(1)
        expect(effective.importConcurrency).toBe(1)
        expect(effective.readConcurrency).toBe(1)
        expect(effective.mmapEnabled).toBe(false)
        expect(effective.readAheadBytes).toBeLessThanOrEqual(64 * 1024)
        expect(effective.readAheadBytes).toBeLessThan(ssd.readAheadBytes)
    })

    it('auto 且无限制时配置保持等价（不触发运行期重置）', () => {
        const effective = resolveEffectiveDeviceProfile(hdd, {
            deviceProfile: 'auto',
            concurrencyLimit: 0,
            lowResourceMode: false,
        })
        expect(isSameDeviceProfile(effective, hdd)).toBe(true)
        expect(isSameDeviceProfile(effective, ssd)).toBe(false)
    })
})

describe('设备配置生效', () => {
    it('与当前活动配置不同时才安装', () => {
        const installed: DeviceProfile[] = []
        const current: DeviceProfile = ssd
        const result = applyDeviceProfileSettings(
            ssd,
            { deviceProfile: 'auto', concurrencyLimit: 0, lowResourceMode: false },
            {
                read: () => current,
                install: (profile) => installed.push(profile),
            },
        )
        expect(result).toEqual(ssd)
        expect(installed).toHaveLength(0)

        const switched = applyDeviceProfileSettings(
            ssd,
            { deviceProfile: 'hdd', concurrencyLimit: 0, lowResourceMode: false },
            {
                read: () => current,
                install: (profile) => installed.push(profile),
            },
        )
        expect(switched.kind).toBe('hdd')
        expect(installed).toHaveLength(1)
        expect(installed[0]?.kind).toBe('hdd')
    })

    it('走真实活动配置时能切换并在低资源模式下收紧', () => {
        try {
            resetActiveDeviceProfileForTests('ssd')
            const applied = applyDeviceProfileSettings(ssd, {
                deviceProfile: 'hdd',
                concurrencyLimit: 0,
                lowResourceMode: false,
            })
            expect(applied.kind).toBe('hdd')
            const reduced = applyDeviceProfileSettings(ssd, {
                deviceProfile: 'hdd',
                concurrencyLimit: 0,
                lowResourceMode: true,
            })
            expect(reduced.analysisConcurrency).toBe(1)
            expect(reduced.mmapEnabled).toBe(false)
        } finally {
            resetActiveDeviceProfileForTests()
        }
    })
})
