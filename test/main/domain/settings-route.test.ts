import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Router } from '../../../src/renderer/contracts'
import { defaultSettings } from '../../../src/renderer/contracts'
import {
    getActiveDeviceProfile,
    resetActiveDeviceProfileForTests,
    resolveDeviceProfile,
    setActiveDeviceProfile,
} from '../../../src/main/data/io/device-profile.ts'
import { invalidateSettingsCache, saveSettings } from '../../../src/main/data/settings/index.ts'
import { registerSettingsRoutes } from '../../../src/main/domain/settings.route.ts'
import { clearConfigStoreCache } from '../../../src/main/service/index.ts'

const tempDirs: string[] = []

afterEach(() => {
    clearConfigStoreCache()
    resetActiveDeviceProfileForTests()
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

const noopLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
}

/**
 * 创建测试数据目录。
 *
 * @returns 临时目录路径
 */
function createWorkDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-settings-route-'))
    tempDirs.push(dir)
    return dir
}

describe('设置路由与设备配置生效', () => {
    it('注册时应用持久化的设备覆盖，更新后按最新设置重算', async () => {
        const dataDir = createWorkDir()
        // 启动探测结果作为 auto 基线。
        setActiveDeviceProfile(resolveDeviceProfile('ssd'))
        saveSettings(dataDir, { ...defaultSettings, deviceProfile: 'hdd' })

        const handlers = new Map<string, (ctx: { body: unknown }) => unknown>()
        const router = {
            on(route: { command?: string }, handler?: (ctx: { body: unknown }) => unknown) {
                if (route.command && handler) {
                    handlers.set(route.command, handler)
                }
                return router
            },
        } as unknown as Router

        registerSettingsRoutes(router, {
            options: { dataDir },
            logger: noopLogger,
        })

        // 注册即读取并覆盖：不用等用户再保存一次。
        expect(getActiveDeviceProfile().kind).toBe('hdd')

        const update = handlers.get('updateSettings')
        expect(update).toBeDefined()
        await update?.({
            body: { ...defaultSettings, deviceProfile: 'auto', lowResourceMode: true },
        })
        const applied = getActiveDeviceProfile()
        // 切回 auto 使用启动基线（ssd）；低资源模式压到单并发并关闭 mmap。
        expect(applied.kind).toBe('ssd')
        expect(applied.analysisConcurrency).toBe(1)
        expect(applied.importConcurrency).toBe(1)
        expect(applied.readConcurrency).toBe(1)
        expect(applied.mmapEnabled).toBe(false)

        await update?.({
            body: {
                ...defaultSettings,
                deviceProfile: 'usb',
                lowResourceMode: false,
                concurrencyLimit: 0,
            },
        })
        expect(getActiveDeviceProfile().kind).toBe('usb')
        expect(getActiveDeviceProfile().mmapEnabled).toBe(false)

        invalidateSettingsCache(dataDir)
    })
})
